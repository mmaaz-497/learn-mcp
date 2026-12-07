import type { McpServer } from "@modelcontextprotocol/server";
import { inSpan } from "./observe";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type Sql, type Tx, forTenant } from "./db";
import { type Role, type Tenant, type TenantEnvelope, envelopeFor } from "./tenant";
import { asText, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { PLAN_IDS } from "./plans";
import { meterFor } from "./usage-meter";

/*
 * Step 12: bulk order imports, the PRODUCER half.
 *
 * A tool call must answer in seconds, but writing hundreds of orders does not
 * fit in one call. So bulk_import_orders only checks the CSV, records the
 * import in Neon, cuts the rows into batches and puts each batch on the
 * order-imports queue. Then it answers with an import ID. The writing happens
 * later, in the Worker's queue() handler (src/import-consumer.ts), and
 * get_import_status reports how far it got.
 */

/** The CSV travels inside the tool call, through the model's context, so it stays small. */
export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 500;
/** Rows per queue message. One message is one Neon transaction in the consumer. */
export const BATCH_ROWS = 50;

/** The columns a file must have, in any order. */
export const CSV_COLUMNS = ["order_ref", "order_date", "customer", "product", "quantity"] as const;

/**
 * Who may import orders: the same people who may create one with create_order.
 * The consumer checks it AGAIN for every batch, against the database, because
 * the user may have been removed or demoted after the import started. To make
 * imports admin-only, change this one line.
 */
export function mayImport(role: Role): boolean {
  return role === "admin" || role === "member";
}

// ---------------------------------------------------------------------------
// The queue message
// ---------------------------------------------------------------------------

/**
 * One CSV row, still as text. The consumer validates it, so a bad row is
 * reported with its reason instead of failing the whole file up front.
 */
const importRow = z.object({
  /** The line number in the file (the header is line 1), so a person can find it. */
  rowNo: z.number().int().min(2),
  orderRef: z.string(),
  orderDate: z.string(),
  customer: z.string(),
  product: z.string(),
  quantity: z.string(),
  /** Set when the line could not even be split into the five columns. */
  problem: z.string().optional(),
});
export type ImportRow = z.infer<typeof importRow>;

/**
 * Everything one batch needs, and nothing it could use to pick another
 * company: the company and user are the step 07 tenant envelope, taken from
 * the verified token when the import started. The consumer re-checks both
 * against the database before it writes anything.
 */
export const importMessage = z.object({
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  importId: z.uuid(),
  batchNo: z.number().int().min(0),
  rows: z.array(importRow).min(1).max(MAX_IMPORT_ROWS),
  // Step 20: the plan the import was started on, re-checked for every batch.
  plan: z.enum(PLAN_IDS).optional(),
});
export type ImportMessage = z.infer<typeof importMessage>;

// ---------------------------------------------------------------------------
// Reading the CSV
// ---------------------------------------------------------------------------

/** Splits one CSV line, honouring "quoted, values" and "" as an escaped quote. */
function splitCsvLine(line: string): string[] {
  const values: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      values.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  values.push(current.trim());
  return values;
}

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; error: string };

/** Checks the header and the size, and turns the lines into rows. Rows themselves are checked later. */
export function parseCsv(text: string): ParsedCsv {
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "").map((name) => name.toLowerCase());
  const expected = `Expected the header: ${CSV_COLUMNS.join(",")}`;

  const missing = CSV_COLUMNS.filter((column) => !header.includes(column));
  const unknown = header.filter((name) => !(CSV_COLUMNS as readonly string[]).includes(name));
  if (missing.length > 0 || unknown.length > 0) {
    const parts = [
      missing.length > 0 ? `missing column(s): ${missing.join(", ")}` : "",
      unknown.length > 0 ? `unknown column(s): ${unknown.join(", ")}` : "",
    ].filter(Boolean);
    return { ok: false, error: `The CSV header is not right: ${parts.join("; ")}. ${expected}. Nothing was imported.` };
  }
  const at = Object.fromEntries(CSV_COLUMNS.map((column) => [column, header.indexOf(column)])) as Record<
    (typeof CSV_COLUMNS)[number],
    number
  >;

  const rows: ImportRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue; // blank lines, such as a trailing newline
    const values = splitCsvLine(line);
    const get = (column: (typeof CSV_COLUMNS)[number]) => values[at[column]] ?? "";
    rows.push({
      rowNo: i + 1,
      orderRef: get("order_ref"),
      orderDate: get("order_date"),
      customer: get("customer"),
      product: get("product"),
      quantity: get("quantity"),
      ...(values.length !== header.length
        ? { problem: `This line has ${values.length} values but the header has ${header.length}.` }
        : {}),
    });
  }

  if (rows.length === 0) return { ok: false, error: "The CSV has a header but no rows. Nothing was imported." };
  if (rows.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      error: `The CSV has ${rows.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split the file and import each part. Nothing was imported.`,
    };
  }
  return { ok: true, rows };
}

/**
 * Cuts the rows into batches of about BATCH_ROWS, never splitting one order:
 * all the lines of an order travel in one message, so the consumer can save
 * the order and its lines in one transaction.
 */
export function planBatches(rows: ImportRow[], batchRows = BATCH_ROWS): ImportRow[][] {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    // A row with no reference is its own "order"; the consumer will fail it.
    const key = row.orderRef || `#row-${row.rowNo}`;
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const order of orders.values()) {
    if (current.length > 0 && current.length + order.length > batchRows) {
      batches.push(current);
      current = [];
    }
    current.push(...order);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Records a new import for this company and builds its queue messages.
 * Separate from the tool so the tests can run the consumer on the messages
 * directly, without a real queue in between. (The tests also pass a smaller
 * batch size, to get several batches out of a few rows.)
 */
export async function createImport(sql: Sql, tenant: Tenant, rows: ImportRow[], batchRows = BATCH_ROWS) {
  const importId = crypto.randomUUID();
  const batches = planBatches(rows, batchRows);
  await forTenant(sql, tenant.orgId, async (tx) => {
    await tx`
      INSERT INTO sales.imports (org_id, import_id, started_by, total_rows, total_batches)
      VALUES (${tenant.orgId}, ${importId}, ${tenant.userId}, ${rows.length}, ${batches.length})`;
  });
  const envelope: TenantEnvelope = envelopeFor(tenant);
  const plan = (await meterFor(tenant).snapshot()).plan;
  const messages: ImportMessage[] = batches.map((batch, batchNo) => ({ tenant: envelope, importId, batchNo, rows: batch, plan }));
  return { importId, messages };
}

// ---------------------------------------------------------------------------
// Reporting progress
// ---------------------------------------------------------------------------

/** How many failures get_import_status lists one by one. The rest are counted. */
const FAILURES_SHOWN = 10;

const statusOutput = z.object({
  importId: z.string(),
  status: z.enum(["queued", "running", "done", "refused"]),
  finished: z.boolean(),
  totalRows: z.number(),
  rowsSaved: z.number(),
  rowsFailed: z.number(),
  rowsWaiting: z.number(),
  refusedReason: z.string().nullable(),
  failures: z.array(z.object({ row: z.number(), error: z.string() })),
  moreFailures: z.number(),
});
export type ImportStatus = z.infer<typeof statusOutput>;

/** One import's progress, or null if this user in this company has no such import. */
export async function importStatus(tx: Tx, orgId: string, userId: string, importId?: string): Promise<ImportStatus | null> {
  // Only the caller's own imports: the company filter (and row-level
  // security) keeps other companies out, the started_by filter keeps
  // colleagues' imports out.
  const [found] = (await tx`
    SELECT import_id::text AS import_id, total_rows, total_batches, refused_reason
      FROM sales.imports
     WHERE org_id = ${orgId} AND started_by = ${userId}
       ${importId ? tx`AND import_id = ${importId}` : tx``}
     ORDER BY created_at DESC
     LIMIT 1`) as unknown as { import_id: string; total_rows: number; total_batches: number; refused_reason: string | null }[];
  if (!found) return null;

  const [counts] = (await tx`
    SELECT count(*) FILTER (WHERE ok)::int     AS saved,
           count(*) FILTER (WHERE NOT ok)::int AS failed,
           (SELECT count(*)::int FROM sales.import_batches
             WHERE org_id = ${orgId} AND import_id = ${found.import_id}) AS batches
      FROM sales.import_rows
     WHERE org_id = ${orgId} AND import_id = ${found.import_id}`) as unknown as { saved: number; failed: number; batches: number }[];
  const failures = (await tx`
    SELECT row_no AS row, error FROM sales.import_rows
     WHERE org_id = ${orgId} AND import_id = ${found.import_id} AND NOT ok
     ORDER BY row_no
     LIMIT ${FAILURES_SHOWN}`) as unknown as { row: number; error: string }[];

  const saved = counts?.saved ?? 0;
  const failed = counts?.failed ?? 0;
  const batchesDone = counts?.batches ?? 0;
  const status: ImportStatus["status"] = found.refused_reason
    ? "refused"
    : batchesDone >= found.total_batches
      ? "done"
      : batchesDone > 0
        ? "running"
        : "queued";
  return {
    importId: found.import_id,
    status,
    finished: status === "done" || status === "refused",
    totalRows: found.total_rows,
    rowsSaved: saved,
    rowsFailed: failed,
    rowsWaiting: found.total_rows - saved - failed,
    refusedReason: found.refused_reason,
    failures,
    moreFailures: Math.max(0, failed - failures.length),
  };
}

function statusText(s: ImportStatus): string {
  const head = `Import ${s.importId}: ${s.status}. ${s.rowsSaved} of ${s.totalRows} rows saved, ${s.rowsFailed} failed, ${s.rowsWaiting} waiting.`;
  if (s.status === "refused") {
    return `${head} It was stopped: ${s.refusedReason} Rows not yet saved will not be imported.`;
  }
  if (!s.finished) return `${head} Still running in the background: check again in a few seconds.`;
  return s.rowsFailed > 0
    ? `${head} Finished. Show the user the failed rows and their reasons; they can fix those rows and import just them again.`
    : `${head} Finished, every row saved.`;
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

export function registerImportTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Import many past orders at once from CSV text, in the background. Use this when the user pastes or attaches a CSV of " +
        "orders to load (\"import these orders\", \"load last year's orders\"). For one order, use add_to_draft or create_order. " +
        `The first line must be the header ${CSV_COLUMNS.join(",")} (any order). One row is one order line: rows with the ` +
        "same order_ref become one order with several lines. order_date is YYYY-MM-DD, customer is a customer name or email " +
        "already in the company, product is an exact product name, quantity is 1 to 10000. " +
        `At most ${MAX_IMPORT_ROWS} rows. Returns an import ID straight away, before anything is saved: ` +
        "then call get_import_status with it to see progress and which rows failed and why.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .max(MAX_CSV_CHARS)
          .describe(`The CSV text, header first, at most ${MAX_CSV_CHARS} characters.`),
      }),
      outputSchema: z.object({
        importId: z.string(),
        rows: z.number(),
        batches: z.number(),
        status: z.literal("queued"),
      }),
      // It adds orders and removes nothing. Not idempotent: each call starts a
      // new import (though an order_ref already in the company is skipped).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!mayImport(tenant.role)) return toolError("Your role in this company cannot import orders. Ask an admin.");

      const parsed = parseCsv(csv);
      if (!parsed.ok) return toolError(parsed.error);

      const { importId, messages } = await createImport(sql, tenant, parsed.rows);
      try {
        // One call for all batches. A file of at most 500 rows makes far fewer
        // than the 100 messages (and 256 KB) one sendBatch allows.
        await inSpan("queue.send", { queue: "ORDER_IMPORTS", messages: messages.length, orgId: tenant.orgId, importId }, () =>
          env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body }))),
        );
      } catch (error) {
        // Nothing reached the queue, so nothing will ever be written: remove
        // the import again rather than leave one that waits forever.
        console.error(JSON.stringify({ orgId: tenant.orgId, requestId: tenant.requestId, importId, event: "import.send_failed", error: String(error) }));
        await forTenant(sql, tenant.orgId, (tx) => tx`DELETE FROM sales.imports WHERE org_id = ${tenant.orgId} AND import_id = ${importId}`);
        return toolError("The import could not be queued, so nothing was imported. Try again in a minute.");
      }

      const result = { importId, rows: parsed.rows.length, batches: messages.length, status: "queued" as const };
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Import ${importId} queued: ${result.rows} rows in ${result.batches} batch(es). Nothing is saved yet; ` +
              "the orders are written in the background. Call get_import_status with this import ID to follow it.",
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Show how far one of the user's own order imports has got: rows saved, rows failed with the reason for each, rows " +
        "still waiting, and whether it has finished or was stopped. Use it after bulk_import_orders, and again until " +
        "finished is true. Without importId it reports the user's most recent import.",
      inputSchema: z.object({
        importId: z.uuid().optional().describe("The import ID that bulk_import_orders returned. Leave out for the latest import."),
      }),
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ importId }) => {
      const status = await forTenant(sql, tenant.orgId, (tx) => importStatus(tx, tenant.orgId, tenant.userId, importId));
      if (!status) {
        // The same words whether the import does not exist or is someone
        // else's, so the reply never confirms another company's import ID.
        return toolError(
          importId
            ? `No import ${importId} started by you in this company. Use the ID that bulk_import_orders returned.`
            : "You have not started any order import in this company yet.",
        );
      }
      const text = statusText(status) + (status.failures.length > 0 ? `\n${asText(status.failures)}` : "");
      return {
        content: [{ type: "text" as const, text: status.moreFailures > 0 ? `${text}\n…and ${status.moreFailures} more failed row(s).` : text }],
        structuredContent: status,
      };
    },
  );
}
