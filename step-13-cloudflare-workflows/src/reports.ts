import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { currentRole, inCompany } from "./background";
import { type Sql, type Tx, forTenant } from "./db";
import { type Tenant, envelopeFor } from "./tenant";
import { asText, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";

/*
 * Step 13: year-end sales reports, built by a Cloudflare Workflow.
 *
 * Building a year's report reads thousands of order lines and then waits,
 * possibly for days, for an admin to approve it. That does not fit in one tool
 * call. So:
 *
 *   start_sales_report   records the report in Neon and starts ONE instance of
 *                        SalesReportWorkflow (src/report-workflow.ts) with the
 *                        same id, then answers straight away with that id.
 *   get_report_status    reads the report's row, plus the instance's own status
 *                        from Cloudflare, and shows where it is.
 *   approve_report       (admins only) sends the approval event that the
 *                        Workflow's last step is waiting for.
 *
 * This file holds the database work each Workflow step does, as plain
 * functions, so the tests can call them directly, and the three tools.
 */

/** The event type the Workflow waits for and approve_report sends. */
export const REPORT_APPROVAL_EVENT = "report-approval";
/** How long a report waits for approval before it expires. */
export const APPROVAL_TIMEOUT = "7 days";
/** Orders read per Workflow step. Each page is one saved step result. */
export const ORDERS_PER_PAGE = 200;
/** A guard against a runaway loop: 500 pages is 100,000 orders. */
export const MAX_PAGES = 500;
/** How many products and customers the summary ranks. */
const TOP = 5;

// ---------------------------------------------------------------------------
// What a Workflow run carries
// ---------------------------------------------------------------------------

/**
 * The Workflow's params: step 07's tenant envelope plus the report. No role,
 * no tier: those are read again from the database when they are needed,
 * because the run can outlive both.
 */
export const reportParams = z.object({
  tenant: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  reportId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof reportParams>;

/** What approve_report sends. The approver comes from the verified token, never from tool input. */
export const approvalPayload = z.object({ approverId: z.string().min(1), requestId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof approvalPayload>;

export type ReportState = "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

/** One page's totals. Money is kept in cents, so adding pages never drifts. */
export type PagePart = {
  orders: number;
  revenueCents: number;
  byMonth: Record<string, { orders: number; revenueCents: number }>;
  byProduct: Record<string, { quantity: number; revenueCents: number }>;
  byCustomer: Record<string, number>;
};

export type ReportSummary = {
  year: number;
  orders: number;
  revenue: number;
  byMonth: { month: string; orders: number; revenue: number }[];
  topProducts: { product: string; quantity: number; revenue: number }[];
  topCustomers: { customer: string; revenue: number }[];
};

const log = (p: ReportParams, event: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ orgId: p.tenant.orgId, userId: p.tenant.userId, requestId: p.tenant.requestId, reportId: p.reportId, event: `report.${event}`, ...extra }));

// ---------------------------------------------------------------------------
// The database work of each step. Every function is safe to run twice: each
// write names the status it moves FROM, so a retried step finds nothing to do.
// ---------------------------------------------------------------------------

/** Records a new report. Separate from the tool so the tests can create one without a Workflow. */
export async function recordReport(sql: Sql, tenant: Tenant, year: number): Promise<string> {
  const reportId = crypto.randomUUID();
  await forTenant(sql, tenant.orgId, (tx) => tx`
    INSERT INTO sales.reports (org_id, report_id, started_by, year)
    VALUES (${tenant.orgId}, ${reportId}, ${tenant.userId}, ${year})`);
  return reportId;
}

/** Ends the run as refused, with a reason the user can read. */
async function refuse(tx: Tx, p: ReportParams, reason: string) {
  await tx`
    UPDATE sales.reports
       SET status = 'refused', refused_reason = ${reason}, current_step = 'stopped', updated_at = now()
     WHERE org_id = ${p.tenant.orgId} AND report_id = ${p.reportId}
       AND status IN ('running', 'awaiting_approval')`;
}

/** Step 1. Is the person who started the report still in the company? Read from D1 now. */
export async function checkStarter(p: ReportParams): Promise<boolean> {
  const role = await currentRole(p.tenant.orgId, p.tenant.userId);
  if (role !== null) return true;
  await inCompany(p.tenant.orgId, (tx) => refuse(tx, p, "the user who started it is no longer a member of this company."));
  log(p, "refused", { at: "start" });
  return false;
}

/**
 * Step 2, once per page. Reads up to ORDERS_PER_PAGE of the year's orders after
 * `cursor` (an order_id), and returns only that page's TOTALS, not its rows:
 * a step's saved result must stay small. Read-only apart from the progress
 * line, which is the same text however often it is written.
 */
export async function readOrdersPage(p: ReportParams, cursor: string, page: number): Promise<{ part: PagePart; nextCursor: string | null }> {
  const { orgId } = p.tenant;
  const from = `${p.year}-01-01`;
  const to = `${p.year + 1}-01-01`;
  return inCompany(orgId, async (tx) => {
    await tx`
      UPDATE sales.reports SET current_step = ${`reading orders, page ${page}`}, updated_at = now()
       WHERE org_id = ${orgId} AND report_id = ${p.reportId} AND status = 'running'`;

    // Keyset pagination: "after this order_id", never OFFSET, so a page is
    // the same every time it is read and an order is never counted twice.
    const orders = (await tx`
      SELECT order_id::text AS id, to_char(order_date, 'YYYY-MM') AS month
        FROM sales.orders
       WHERE org_id = ${orgId} AND order_date >= ${from}::date AND order_date < ${to}::date
         AND order_id > ${cursor}::bigint
       ORDER BY order_id
       LIMIT ${ORDERS_PER_PAGE}`) as unknown as { id: string; month: string }[];

    const part: PagePart = { orders: orders.length, revenueCents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
    if (orders.length === 0) return { part, nextCursor: null };
    const last = orders[orders.length - 1]!.id;

    for (const o of orders) {
      const m = (part.byMonth[o.month] ??= { orders: 0, revenueCents: 0 });
      m.orders += 1;
    }

    const lines = (await tx`
      SELECT to_char(o.order_date, 'YYYY-MM') AS month, c.name AS customer, pr.name AS product,
             i.quantity, i.unit_price::text AS unit_price
        FROM sales.orders o
        JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        JOIN sales.customers  c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        JOIN sales.products  pr ON pr.org_id = i.org_id AND pr.product_id = i.product_id
       WHERE o.org_id = ${orgId} AND o.order_date >= ${from}::date AND o.order_date < ${to}::date
         AND o.order_id > ${cursor}::bigint AND o.order_id <= ${last}::bigint`) as unknown as {
      month: string;
      customer: string;
      product: string;
      quantity: number;
      unit_price: string;
    }[];

    for (const line of lines) {
      const cents = Math.round(Number(line.unit_price) * 100) * line.quantity;
      part.revenueCents += cents;
      part.byMonth[line.month]!.revenueCents += cents;
      const prod = (part.byProduct[line.product] ??= { quantity: 0, revenueCents: 0 });
      prod.quantity += line.quantity;
      prod.revenueCents += cents;
      part.byCustomer[line.customer] = (part.byCustomer[line.customer] ?? 0) + cents;
    }

    // A full page may have more after it; a short page is the last one.
    return { part, nextCursor: orders.length === ORDERS_PER_PAGE ? last : null };
  });
}

/** Step 3. Adds the pages up. Pure: the same pages always give the same summary. */
export function mergeParts(year: number, parts: PagePart[]): ReportSummary {
  const months: Record<string, { orders: number; revenueCents: number }> = {};
  const products: Record<string, { quantity: number; revenueCents: number }> = {};
  const customers: Record<string, number> = {};
  let orders = 0;
  let cents = 0;
  for (const part of parts) {
    orders += part.orders;
    cents += part.revenueCents;
    for (const [k, v] of Object.entries(part.byMonth)) {
      const m = (months[k] ??= { orders: 0, revenueCents: 0 });
      m.orders += v.orders;
      m.revenueCents += v.revenueCents;
    }
    for (const [k, v] of Object.entries(part.byProduct)) {
      const pr = (products[k] ??= { quantity: 0, revenueCents: 0 });
      pr.quantity += v.quantity;
      pr.revenueCents += v.revenueCents;
    }
    for (const [k, v] of Object.entries(part.byCustomer)) customers[k] = (customers[k] ?? 0) + v;
  }
  const money = (c: number) => c / 100;
  // Ties are broken by name, so the order never depends on how pages arrived.
  const byRevenue = <T extends { name: string; c: number }>(a: T, b: T) => b.c - a.c || a.name.localeCompare(b.name);
  return {
    year,
    orders,
    revenue: money(cents),
    byMonth: Array.from({ length: 12 }, (_, i) => {
      const month = `${year}-${String(i + 1).padStart(2, "0")}`;
      return { month, orders: months[month]?.orders ?? 0, revenue: money(months[month]?.revenueCents ?? 0) };
    }),
    topProducts: Object.entries(products)
      .map(([name, v]) => ({ name, c: v.revenueCents, q: v.quantity }))
      .sort(byRevenue)
      .slice(0, TOP)
      .map((x) => ({ product: x.name, quantity: x.q, revenue: money(x.c) })),
    topCustomers: Object.entries(customers)
      .map(([name, c]) => ({ name, c }))
      .sort(byRevenue)
      .slice(0, TOP)
      .map((x) => ({ customer: x.name, revenue: money(x.c) })),
  };
}

/** Reads the report's status as it is now (used after a write that may have found nothing to change). */
async function stateOf(tx: Tx, p: ReportParams): Promise<ReportState | null> {
  const [row] = (await tx`
    SELECT status FROM sales.reports WHERE org_id = ${p.tenant.orgId} AND report_id = ${p.reportId}`) as unknown as { status: ReportState }[];
  return row?.status ?? null;
}

/**
 * Step 4. Saves the totals and moves the report to "awaiting_approval". Only a
 * report still "running" moves, so a second run of this step changes nothing.
 * Returns the report's status afterwards.
 */
export async function saveReport(p: ReportParams, summary: ReportSummary): Promise<ReportState | null> {
  return inCompany(p.tenant.orgId, async (tx) => {
    await tx`
      UPDATE sales.reports
         SET summary = ${tx.json(summary)}, status = 'awaiting_approval',
             current_step = 'waiting for an admin to approve', updated_at = now()
       WHERE org_id = ${p.tenant.orgId} AND report_id = ${p.reportId} AND status = 'running'`;
    return stateOf(tx, p);
  });
}

/**
 * Step 6, the last one: re-check, then publish. Runs AFTER the approval event
 * arrived, and possibly long after: the approver may have been demoted and the
 * starter removed since. So both are read from D1 right now, and the role the
 * approver had when they pressed approve is never trusted (book lesson 20.14).
 *
 * Exported for the tests, which call it directly between a demotion and the
 * publish.
 */
export async function publishReport(p: ReportParams, approverId: string): Promise<ReportState | null> {
  const { orgId } = p.tenant;
  const approverRole = await currentRole(orgId, approverId);
  const starterRole = await currentRole(orgId, p.tenant.userId);
  const refusal =
    approverRole !== "admin"
      ? "the approver is no longer an admin of this company, so the report was not published."
      : starterRole === null
        ? "the user who started it is no longer a member of this company, so the report was not published."
        : null;

  return inCompany(orgId, async (tx) => {
    if (refusal) {
      await refuse(tx, p, refusal);
    } else {
      await tx`
        UPDATE sales.reports
           SET status = 'published', approved_by = ${approverId}, published_at = now(),
               current_step = 'published', updated_at = now()
         WHERE org_id = ${orgId} AND report_id = ${p.reportId} AND status = 'awaiting_approval'`;
    }
    // If this step is retried after it already committed, the UPDATE above
    // matched nothing; the stored status is the true answer either way.
    const state = await stateOf(tx, p);
    log(p, state ?? "missing", { approverId });
    return state;
  });
}

/** Nobody approved in time. */
export async function expireReport(p: ReportParams): Promise<void> {
  await inCompany(p.tenant.orgId, (tx) => tx`
    UPDATE sales.reports
       SET status = 'expired', current_step = 'nobody approved it in time', updated_at = now()
     WHERE org_id = ${p.tenant.orgId} AND report_id = ${p.reportId} AND status = 'awaiting_approval'`);
  log(p, "expired");
}

/** A step kept failing after all its retries. The detail goes to the logs; the user gets what to do. */
export async function failReport(p: ReportParams, detail: string): Promise<void> {
  log(p, "failed", { error: detail.slice(0, 500) });
  await inCompany(p.tenant.orgId, (tx) => tx`
    UPDATE sales.reports
       SET status = 'failed', current_step = 'stopped',
           error = 'The report could not be built because the database kept failing. Start it again in a few minutes.',
           updated_at = now()
     WHERE org_id = ${p.tenant.orgId} AND report_id = ${p.reportId} AND status IN ('running', 'awaiting_approval')`);
}

// ---------------------------------------------------------------------------
// Reading a report for get_report_status
// ---------------------------------------------------------------------------

const statusOutput = z.object({
  reportId: z.string(),
  year: z.number(),
  status: z.enum(["running", "awaiting_approval", "published", "refused", "expired", "failed"]),
  currentStep: z.string(),
  startedByYou: z.boolean(),
  /** What Cloudflare says about the Workflow instance itself, e.g. running, waiting, errored. */
  workflowStatus: z.string(),
  refusedReason: z.string().nullable(),
  error: z.string().nullable(),
  publishedAt: z.string().nullable(),
  summary: z.unknown().nullable(),
});
type ReportStatus = z.infer<typeof statusOutput>;

/**
 * One report, or null when the caller may not see it. Row-level security keeps
 * other companies out; inside the company, a member sees only their own
 * reports and an admin sees all of them (admins are the ones who approve).
 */
export async function findReport(tx: Tx, tenant: Tenant, reportId?: string) {
  const [row] = (await tx`
    SELECT report_id::text AS report_id, year, status, current_step, started_by, summary,
           refused_reason, error, published_at::text AS published_at
      FROM sales.reports
     WHERE org_id = ${tenant.orgId}
       ${tenant.role === "admin" ? tx`` : tx`AND started_by = ${tenant.userId}`}
       ${reportId ? tx`AND report_id = ${reportId}` : tx``}
     ORDER BY created_at DESC
     LIMIT 1`) as unknown as {
    report_id: string;
    year: number;
    status: ReportState;
    current_step: string;
    started_by: string;
    summary: ReportSummary | null;
    refused_reason: string | null;
    error: string | null;
    published_at: string | null;
  }[];
  return row ?? null;
}

/** Cloudflare's view of the instance. Only ever called for an id this company's row proved it owns. */
async function workflowStatus(reportId: string): Promise<string> {
  try {
    const instance = await env.SALES_REPORT.get(reportId);
    return (await instance.status()).status;
  } catch {
    return "unknown";
  }
}

function statusText(s: ReportStatus): string {
  const head = `Report ${s.reportId} for ${s.year}: ${s.status.replace("_", " ")} (${s.currentStep}).`;
  switch (s.status) {
    case "running":
      return `${head} Still being built in the background: check again in a few seconds.`;
    case "awaiting_approval":
      return `${head} The totals are ready below. An admin of the company must approve it with approve_report before it is published.`;
    case "published":
      return `${head} Approved and published at ${s.publishedAt}.`;
    case "refused":
      return `${head} It was stopped: ${s.refusedReason}`;
    case "expired":
      return `${head} Nobody approved it within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.`;
    case "failed":
      return `${head} ${s.error}`;
  }
}

/** Short, readable totals for the text content; the full summary is in structuredContent. */
function summaryText(summary: ReportSummary): string {
  return asText({
    orders: summary.orders,
    revenue: summary.revenue,
    topProducts: summary.topProducts,
    topCustomers: summary.topCustomers,
  });
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const reportIdInput = z.uuid().describe("The report ID that start_sales_report returned.");

export function registerReportTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the company's sales report for one calendar year, in the background: total orders and revenue, " +
        "revenue by month, and the top products and customers. Use it when the user asks for a year-end, annual or " +
        "yearly sales report. For a quick look at recent sales, use get_sales_summary instead. Returns a report ID " +
        "straight away, before the report is ready: then call get_report_status with it until the status is " +
        "awaiting_approval. An admin must then approve it with approve_report before it is published.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, e.g. 2026."),
      }),
      outputSchema: z.object({ reportId: z.string(), year: z.number(), status: z.literal("running") }),
      // It adds a report and removes nothing. Not idempotent: each call starts a new report.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (year > new Date().getUTCFullYear()) return toolError(`${year} has not happened yet. Choose this year or an earlier one.`);

      const reportId = await recordReport(sql, tenant, year);
      try {
        // The instance gets the report's id, so the row and the run are one
        // thing. Only the tenant envelope travels: no role, no tier.
        const params: ReportParams = { tenant: envelopeFor(tenant), reportId, year };
        await env.SALES_REPORT.create({ id: reportId, params });
      } catch (error) {
        // No instance means nothing will ever build this report: remove the
        // row rather than leave one that says "running" for ever.
        console.error(JSON.stringify({ orgId: tenant.orgId, requestId: tenant.requestId, reportId, event: "report.start_failed", error: String(error) }));
        await forTenant(sql, tenant.orgId, (tx) => tx`DELETE FROM sales.reports WHERE org_id = ${tenant.orgId} AND report_id = ${reportId}`);
        return toolError("The report could not be started, so nothing was created. Try again in a minute.");
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${year} started. It is being built in the background; call get_report_status with this report ID to follow it.`,
          },
        ],
        structuredContent: { reportId, year, status: "running" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show where a year-end sales report is: running (with the current step), awaiting approval (with the totals), " +
        "published, refused (with the reason), expired or failed. Use it after start_sales_report and again until the " +
        "status is no longer running. Without reportId it shows the latest report the user can see. Members see their " +
        "own reports; admins see every report in the company.",
      inputSchema: z.object({ reportId: reportIdInput.optional() }),
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ reportId }) => {
      const row = await forTenant(sql, tenant.orgId, (tx) => findReport(tx, tenant, reportId));
      if (!row) {
        // The same words whether the report does not exist or is someone
        // else's, so the reply never confirms another company's report ID.
        return toolError(
          reportId
            ? `No report ${reportId} that you can see in this company. Use the ID that start_sales_report returned.`
            : "There is no sales report you can see in this company yet. Start one with start_sales_report.",
        );
      }
      const status: ReportStatus = {
        reportId: row.report_id,
        year: row.year,
        status: row.status,
        currentStep: row.current_step,
        startedByYou: row.started_by === tenant.userId,
        // Only now, with the row proving the id belongs to this company, is
        // the Workflow instance itself looked up.
        workflowStatus: await workflowStatus(row.report_id),
        refusedReason: row.refused_reason,
        error: row.error,
        publishedAt: row.published_at,
        summary: row.summary,
      };
      const text = statusText(status) + (row.summary ? `\n${summaryText(row.summary)}` : "");
      return { content: [{ type: "text" as const, text }], structuredContent: status };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a year-end sales report that is awaiting approval, so it is published. Only an admin of the company may " +
        "approve. Use it only when the user, an admin, clearly says to approve or publish a report they have seen; " +
        "show them the totals with get_report_status first. Publishing happens a moment later in the background, " +
        "after the approver's and the starter's rights are checked again: call get_report_status to confirm.",
      inputSchema: z.object({ reportId: reportIdInput }),
      outputSchema: z.object({ reportId: z.string(), approved: z.literal(true) }),
      // It changes the report's state for good, and a second approval of the
      // same report changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ reportId }) => {
      if (tenant.role !== "admin") return toolError("Only an admin of this company can approve a sales report. Ask an admin to approve it.");

      const row = await forTenant(sql, tenant.orgId, (tx) => findReport(tx, tenant, reportId));
      if (!row) return toolError(`No report ${reportId} that you can see in this company. Use the ID that start_sales_report returned.`);
      if (row.status !== "awaiting_approval") {
        return toolError(`Report ${reportId} is ${row.status.replace("_", " ")}, not awaiting approval, so there is nothing to approve. Check it with get_report_status.`);
      }

      // The row exists in THIS company, so this instance is this company's.
      // The approver is the verified caller; the Workflow re-checks their role
      // in the database right before it publishes.
      const payload: ApprovalPayload = { approverId: tenant.userId, requestId: tenant.requestId };
      try {
        const instance = await env.SALES_REPORT.get(reportId);
        await instance.sendEvent({ type: REPORT_APPROVAL_EVENT, payload });
      } catch (error) {
        console.error(JSON.stringify({ orgId: tenant.orgId, requestId: tenant.requestId, reportId, event: "report.approve_failed", error: String(error) }));
        return toolError("The approval could not be delivered to the report. Try again in a minute.");
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Approval sent for report ${reportId}. It is published in the background after your rights are checked again; call get_report_status to confirm.`,
          },
        ],
        structuredContent: { reportId, approved: true as const },
      };
    },
  );
}
