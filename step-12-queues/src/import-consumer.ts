import { env } from "cloudflare:workers";
import { type Tx, forTenant, sqlFor } from "./db";
import { type ImportMessage, type ImportRow, importMessage, mayImport } from "./imports";
import { OrderError, createOrder } from "./orders";
import { type Role, type Tenant, toRole } from "./tenant";

/*
 * Step 12: bulk order imports, the CONSUMER half.
 *
 * Cloudflare calls the Worker's queue() handler (src/index.ts) with a batch of
 * messages, and it lands here. Each message is one batch of CSV rows from
 * bulk_import_orders. Three rules shape this file:
 *
 * 1. AT-LEAST-ONCE DELIVERY. A message can arrive twice (a retry after a
 *    timeout, for example). Each batch claims its row in sales.import_batches
 *    in the SAME transaction as its orders, so a second delivery finds the
 *    claim and writes nothing.
 *
 * 2. AUTHORITY AT RUN TIME. The import may run minutes after it was started,
 *    and the user may have been removed or demoted since. So every batch
 *    re-checks the user's membership and role in D1 right before writing. If
 *    the right is gone, the import is marked refused and nothing more is
 *    written.
 *
 * 3. RETRY ONLY WHAT A RETRY CAN FIX. A bad row (unknown product, wrong date)
 *    will be just as bad next time, so it is recorded as failed, with its
 *    reason, and the message is acknowledged. Only a real fault (Neon asleep,
 *    a dropped connection) throws, and then the message is retried; after
 *    max_retries it goes to the dead-letter queue.
 */

export const IMPORT_QUEUE = "order-imports";
export const IMPORT_DLQ = "order-imports-dlq";

const MAX_ORDER_LINES = 50;
const MAX_QUANTITY = 10_000;

export type ImportOutcome = "written" | "duplicate" | "refused" | "skipped" | "unknown-import";

/** The queue() entry point: every message is acknowledged or retried on its own. */
export async function handleImportQueue(batch: MessageBatch<unknown>): Promise<void> {
  const fromDlq = batch.queue === IMPORT_DLQ;
  for (const message of batch.messages) {
    const parsed = importMessage.safeParse(message.body);
    if (!parsed.success) {
      // A message we cannot read will not get better by retrying.
      console.error(JSON.stringify({ event: "import.bad_message", queue: batch.queue, id: message.id }));
      message.ack();
      continue;
    }
    const msg = parsed.data;
    try {
      const outcome = fromDlq ? await giveUpOnBatch(msg) : await processImportMessage(msg);
      log(msg, fromDlq ? `dlq.${outcome}` : outcome, { attempts: message.attempts });
      message.ack();
    } catch (error) {
      log(msg, "error", { attempts: message.attempts, error: String(error) });
      // Only this message is tried again; the others in the batch are done.
      message.retry({ delaySeconds: 10 });
    }
  }
}

/** Log fields start with the company, like every name in this server. */
function log(msg: ImportMessage, outcome: string, extra: Record<string, unknown> = {}) {
  const { orgId, userId, requestId } = msg.tenant;
  console.log(JSON.stringify({ orgId, userId, requestId, importId: msg.importId, batchNo: msg.batchNo, event: `import.${outcome}`, ...extra }));
}

// ---------------------------------------------------------------------------
// Who is this, now?
// ---------------------------------------------------------------------------

/** The user's CURRENT role in the company, read from D1 now, or null if they are no longer a member. */
async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

/**
 * Which database the company lives in, from the tenant catalog. Read
 * separately from membership: even when the user has been removed, the
 * consumer still needs the company's database to mark the import refused.
 */
async function companyDatabase(orgId: string): Promise<Pick<Tenant, "tier" | "dbBinding">> {
  const row = await env.DB.prepare("SELECT tier, db_binding AS dbBinding FROM tenant WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: string; dbBinding: string | null }>();
  return row?.tier === "enterprise"
    ? { tier: "enterprise", dbBinding: row.dbBinding ?? "HYPERDRIVE" }
    : { tier: "shared", dbBinding: "HYPERDRIVE" };
}

/**
 * Opens the company's database, runs one transaction bound to the company
 * from the envelope (so row-level security applies), and closes it again.
 */
async function inCompany<T>(orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = sqlFor(await companyDatabase(orgId));
  try {
    return await forTenant(sql, orgId, work);
  } finally {
    await sql.end();
  }
}

// ---------------------------------------------------------------------------
// One batch
// ---------------------------------------------------------------------------

/** Writes one batch of an import. Exported for the tests, which call it directly. */
export async function processImportMessage(msg: ImportMessage): Promise<ImportOutcome> {
  const { orgId, userId } = msg.tenant;

  // Rule 2: checked now, against the database, never trusted from the message.
  const role = await currentRole(orgId, userId);
  const refusal =
    role === null
      ? "the user who started it is no longer a member of this company."
      : !mayImport(role)
        ? "the user who started it no longer has a role that may import orders."
        : null;

  return inCompany(orgId, async (tx) => {
    // The import must belong to this company (row-level security makes any
    // other company's import invisible here) and to this user.
    const [found] = (await tx`
      SELECT started_by, refused_reason FROM sales.imports
       WHERE org_id = ${orgId} AND import_id = ${msg.importId}`) as unknown as {
      started_by: string;
      refused_reason: string | null;
    }[];
    if (!found || found.started_by !== userId) return "unknown-import";
    if (found.refused_reason) return "skipped";

    if (refusal) {
      await tx`
        UPDATE sales.imports SET refused_reason = ${refusal}
         WHERE org_id = ${orgId} AND import_id = ${msg.importId} AND refused_reason IS NULL`;
      return "refused";
    }

    // Rule 1: claim the batch. If it is already claimed, an earlier delivery
    // wrote it (that transaction committed), so there is nothing to do.
    const claimed = await tx`
      INSERT INTO sales.import_batches (org_id, import_id, batch_no)
      VALUES (${orgId}, ${msg.importId}, ${msg.batchNo})
      ON CONFLICT DO NOTHING
      RETURNING batch_no`;
    if (claimed.length === 0) return "duplicate";

    const results = await writeOrders(tx, orgId, msg.rows);
    const records = results.map((r) => ({ org_id: orgId, import_id: msg.importId, ...r }));
    await tx`INSERT INTO sales.import_rows ${tx(records, "org_id", "import_id", "row_no", "ok", "order_ref", "error")}`;
    return "written";
  });
}

/**
 * The dead-letter queue: this batch failed every retry. Its rows are marked
 * failed, so the import can still finish and get_import_status tells the
 * truth. It writes only status rows, never orders, so it needs no membership
 * check, but it still goes through row-level security for the company.
 */
export async function giveUpOnBatch(msg: ImportMessage): Promise<ImportOutcome> {
  const { orgId } = msg.tenant;
  return inCompany(orgId, async (tx) => {
    const [found] = await tx`SELECT 1 FROM sales.imports WHERE org_id = ${orgId} AND import_id = ${msg.importId}`;
    if (!found) return "unknown-import";
    const claimed = await tx`
      INSERT INTO sales.import_batches (org_id, import_id, batch_no)
      VALUES (${orgId}, ${msg.importId}, ${msg.batchNo})
      ON CONFLICT DO NOTHING
      RETURNING batch_no`;
    if (claimed.length === 0) return "duplicate";
    const error = "Not saved: the database kept failing for this part of the file after several tries. Import these rows again.";
    const records = msg.rows.map((row) => ({
      org_id: orgId,
      import_id: msg.importId,
      row_no: row.rowNo,
      ok: false,
      order_ref: null,
      error,
    }));
    await tx`INSERT INTO sales.import_rows ${tx(records, "org_id", "import_id", "row_no", "ok", "order_ref", "error")} ON CONFLICT DO NOTHING`;
    return "written";
  });
}

// ---------------------------------------------------------------------------
// Turning rows into orders
// ---------------------------------------------------------------------------

interface RowResult {
  row_no: number;
  ok: boolean;
  order_ref: string | null;
  error: string | null;
}

/** True for a real calendar date written as YYYY-MM-DD (so 2026-02-30 is refused). */
function isDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** What is wrong with one row on its own, or null if nothing is. */
function rowProblem(row: ImportRow): string | null {
  if (row.problem) return row.problem;
  if (!row.orderRef) return "order_ref is empty.";
  if (row.orderRef.length > 64) return "order_ref is longer than 64 characters.";
  if (!isDate(row.orderDate)) return `order_date "${row.orderDate}" is not a date written as YYYY-MM-DD.`;
  if (!row.customer || row.customer.length > 254) return "customer is empty or too long.";
  if (!row.product || row.product.length > 200) return "product is empty or too long.";
  if (!/^\d+$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > MAX_QUANTITY) {
    return `quantity "${row.quantity}" must be a whole number from 1 to ${MAX_QUANTITY}.`;
  }
  return null;
}

/** What is wrong with one order's rows taken together, or null. */
function orderProblem(rows: ImportRow[]): string | null {
  const first = rows[0]!;
  if (rows.length > MAX_ORDER_LINES) return `Order ${first.orderRef} has ${rows.length} lines; an order takes at most ${MAX_ORDER_LINES}.`;
  if (rows.some((r) => r.orderDate !== first.orderDate)) return `The rows of order ${first.orderRef} have different dates.`;
  if (rows.some((r) => r.customer.toLowerCase() !== first.customer.toLowerCase())) {
    return `The rows of order ${first.orderRef} name different customers.`;
  }
  const products = rows.map((r) => r.product);
  const repeated = products.filter((p, i) => products.indexOf(p) !== i);
  if (repeated.length > 0) return `Order ${first.orderRef} lists ${repeated[0]} more than once; put the quantities in one row.`;
  return null;
}

/**
 * Saves each order in the batch. An order is all or nothing: if any of its
 * rows is wrong, none of its lines are saved, and every one of its rows says
 * why. One bad order never stops the others, because each is saved inside
 * its own savepoint.
 */
async function writeOrders(tx: Tx, orgId: string, rows: ImportRow[]): Promise<RowResult[]> {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    const key = row.orderRef || `#row-${row.rowNo}`;
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }

  const results: RowResult[] = [];
  const failAll = (group: ImportRow[], error: string) => {
    for (const row of group) results.push({ row_no: row.rowNo, ok: false, order_ref: null, error });
  };

  for (const group of orders.values()) {
    const bad = group.map((row) => ({ row, problem: rowProblem(row) })).find((r) => r.problem);
    if (bad) {
      for (const row of group) {
        const error = row === bad.row ? bad.problem! : `Not imported: row ${bad.row.rowNo} of the same order has a problem.`;
        results.push({ row_no: row.rowNo, ok: false, order_ref: null, error });
      }
      continue;
    }
    const problem = orderProblem(group);
    if (problem) {
      failAll(group, problem);
      continue;
    }

    const first = group[0]!;
    const lines = group.map((row) => ({ product: row.product, quantity: Number(row.quantity) }));
    try {
      // A savepoint: if this order fails, only its own statements are undone.
      const order = await tx.savepoint((sp) => createOrder(sp as unknown as Tx, orgId, first.customer, first.orderDate, lines, first.orderRef));
      for (const row of group) results.push({ row_no: row.rowNo, ok: true, order_ref: order.orderRef, error: null });
    } catch (error) {
      // A problem with the data (unknown customer or product, a reference
      // already used) is the row's fault: record it. Anything else is a real
      // fault: throw, so the whole message is retried.
      if (!(error instanceof OrderError)) throw error;
      failAll(group, error.message);
    }
  }
  return results;
}
