import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { CLIENT_CAPABILITIES_META_KEY, type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type Sql, forTenant } from "./db";
import {
  CONFIRM_ABOVE_MONTHS,
  type ConfirmPayload,
  MAX_MONTHS,
  REPORT_CONFIRM_EVENT,
  type ReportRow,
  cancelReport,
  findReport,
  monthsIn,
  periodText,
  reportResult,
  reportStatus,
  startReport,
} from "./reports";
import type { Tenant } from "./tenant";
import { toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { spendUnits } from "./billing";
import { type ConfirmContext, confirmationTokenField } from "./confirm";
import { reportUnits } from "./plans";
import { WIDGET_URIS } from "./widgets";

/*
 * Step 14: the sales report as an MCP TASK (the io.modelcontextprotocol/tasks
 * extension).
 *
 * In step 13 the model had to know our own status tool. With Tasks, the HOST
 * does the tracking, the same way for every server:
 *
 *   tools/call generate_sales_report  -> answers at once with a task handle
 *                                        (resultType "task", status "working")
 *   tasks/get    { taskId }           -> the task's status now; when it is
 *                                        "completed", the report is inside it
 *   tasks/update { taskId, inputResponses } -> the answer to an input_required
 *                                        question (here: "build this large report?")
 *   tasks/cancel { taskId }           -> stops it
 *
 * THE HANDLE IS THE WORKFLOW INSTANCE. taskId = report_id = Workflow instance
 * id. Nothing about a task is kept in this Worker's memory: every tasks/get is
 * answered from the report's row in Neon, so any copy of this stateless Worker
 * can answer for any task, minutes or days after it started.
 *
 * OWNERSHIP. A task id is a bearer of nothing. Every tasks/* request looks the
 * id up with findReport, inside the caller's company transaction, so row-level
 * security decides. Another company's id, a member asking about someone else's
 * report, and an id that never existed all get the SAME "Task not found"
 * error, so a guessed id reveals nothing.
 *
 * THE FALLBACK. A client that does not declare the Tasks extension on its
 * request never gets a task back (the spec forbids it). generate_sales_report
 * then answers like start_sales_report, and the model follows the report with
 * get_report_status. step 13's tools stay for exactly these clients.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How often the host should poll tasks/get. A report takes seconds, so not more often than this. */
const POLL_INTERVAL_MS = 3000;
/** The key of the one input request a report task can make. Never reused for another question. */
export const CONFIRM_INPUT_KEY = "confirm-large-report";

/** What a context needs for us to read the client's declared capabilities from it. */
type RequestContext = { mcpReq: { _meta?: unknown; envelope?: unknown } };
type Capabilities = { extensions?: Record<string, unknown> } | undefined;

/**
 * Did the client declare the Tasks extension on THIS request? The 2026-07-28
 * revision has no handshake: a client says what it supports on every request,
 * in params._meta under "io.modelcontextprotocol/clientCapabilities".
 *
 * The SDK LIFTS that key out of _meta into ctx.mcpReq.envelope, under the same
 * full key name, before our handler runs. The first version of this read
 * `envelope.clientCapabilities`, found nothing, and every call took the
 * fallback path: the step 14 tests caught it. _meta is still read as a backup.
 */
export function declaresTasks(ctx: RequestContext): boolean {
  const fromEnvelope = (ctx.mcpReq.envelope as Record<string, Capabilities> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const fromMeta = (ctx.mcpReq._meta as Record<string, Capabilities> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  const extensions = (fromEnvelope ?? fromMeta)?.extensions;
  return typeof extensions === "object" && extensions !== null && TASKS_EXTENSION in extensions;
}

/** The tasks/* methods are only for clients that declared the extension: the spec's -32021. */
function requireTasks(ctx: RequestContext): void {
  if (declaresTasks(ctx)) return;
  throw new ProtocolError(
    ProtocolErrorCode.MissingRequiredClientCapability,
    "This method needs the Tasks extension. Declare io.modelcontextprotocol/tasks in this request's client capabilities.",
    { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } },
  );
}

/** The one error for "no such task that you can see", whatever the real reason. */
const taskNotFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

/** Finds the caller's report for a task id, or throws "Task not found". */
async function ownReport(sql: Sql, tenant: Tenant, taskId: string): Promise<ReportRow> {
  // Not a UUID: it cannot be one of ours, and Postgres would refuse the cast.
  if (!z.uuid().safeParse(taskId).success) throw taskNotFound();
  const row = await forTenant(sql, tenant.orgId, (tx) => findReport(tx, tenant, taskId));
  if (!row) throw taskNotFound();
  return row;
}

/** The elicitation form the task shows while it waits for the starter's yes. */
function confirmRequest(row: ReportRow) {
  const months = monthsIn(row.from_month, row.to_month).length;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${periodText(row.from_month, row.to_month)}) ` +
        `and ${row.order_count ?? "an unknown number of"} orders, more than the usual ${CONFIRM_ABOVE_MONTHS}-month report. ` +
        "Build it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Build this report",
            description: "Yes to read every order in this range and build the report; no to cancel it.",
            default: false,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/**
 * The report's row as a Task. The mapping, one way:
 *
 *   running                    -> working          (progress in statusMessage)
 *   awaiting_confirmation      -> input_required   (with the confirmation form)
 *   awaiting_approval, published,
 *   refused, expired           -> completed        (the saved report is the result;
 *                                                   a refusal is a tool error inside it)
 *   failed                     -> failed           (the database kept failing)
 *   cancelled                  -> cancelled
 *
 * The task completes when the report is BUILT. Approving and publishing it is
 * a separate business decision, made later with approve_report.
 */
export async function taskFor(row: ReportRow, tenant: Tenant): Promise<Record<string, unknown>> {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    // The report is a business record kept in Neon, so the task does not expire.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (row.status) {
    case "running":
      return {
        ...base,
        status: "working",
        statusMessage:
          row.order_count === null
            ? `Building the report: ${row.current_step}.`
            : `Reading orders: ${row.orders_read} of ${row.order_count}.`,
      };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm this large report.",
        inputRequests: { [CONFIRM_INPUT_KEY]: confirmRequest(row) },
      };
    case "failed":
      return {
        ...base,
        status: "failed",
        statusMessage: row.error ?? "The report could not be built.",
        error: { code: ProtocolErrorCode.InternalError, message: row.error ?? "The report could not be built." },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: `Cancelled: ${row.cancel_reason ?? "no reason recorded."}` };
    default: {
      const result = reportResult(await reportStatus(row, tenant));
      const stopped = row.status === "refused" || row.status === "expired";
      return {
        ...base,
        status: "completed",
        statusMessage: stopped ? `The report was ${row.status}.` : "The report is built.",
        result: stopped ? { ...result, isError: true } : result,
      };
    }
  }
}

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use the format YYYY-MM.");

/** The answer to the confirmation form, as the client sends it in tasks/update. */
const confirmResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean().optional() }).optional(),
});

export function registerTaskTools(server: McpServer, tenant: Tenant, sql: Sql): void {
  // Advertise the extension, so a client knows tasks/get and friends are here.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  // ---- generate_sales_report: the task-based tool ----
  registerAppTool(
    server,
    "generate_sales_report",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
      title: "Generate a sales report",
      description:
        "Build the company's sales report for a range of months, in the background: total orders and revenue, revenue " +
        `by month, and the top products and customers. Covers 1 to ${MAX_MONTHS} months, e.g. from 2026-01 to 2026-12 ` +
        `for a year-end report. Prefer this over start_sales_report. A range of more than ${CONFIRM_ABOVE_MONTHS} months ` +
        "must be confirmed by the user before it is built. In a client with task support the report is tracked as a " +
        "task, and the user is asked to confirm a large report there. Otherwise the result gives a report ID to " +
        "follow with get_report_status, and for a large report it asks you to get the user's yes and call again with " +
        "confirmed: true. Never set confirmed without the user's explicit yes. A built report still needs an admin's " +
        "approve_report before it is published.",
      inputSchema: z.object({
        from: month.describe("The first month in the report, YYYY-MM."),
        to: month.describe("The last month in the report, YYYY-MM (included). Not after this month."),
        confirmed: z
          .boolean()
          .optional()
          .describe(`Only for a range over ${CONFIRM_ABOVE_MONTHS} months in a client without task support: true once the user has said yes.`),
        // Step 20: a report that uses a large share of the month's units is confirmed first.
        confirmationToken: confirmationTokenField,
      }),
      // Adds a report and removes nothing. Not idempotent: each call starts a new one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ from, to, confirmed, confirmationToken }, ctx) => {
      if (from > to) return toolError(`The range ends (${to}) before it starts (${from}). Swap the two months.`);
      const thisMonth = new Date().toISOString().slice(0, 7);
      if (to > thisMonth) return toolError(`${to} has not ended yet. End the range at ${thisMonth} or earlier.`);
      const months = monthsIn(from, to).length;
      if (months > MAX_MONTHS) return toolError(`That is ${months} months; a report covers at most ${MAX_MONTHS}. Split it into two reports.`);

      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      const large = months > CONFIRM_ABOVE_MONTHS;
      const period = periodText(from, to);

      // Step 20: the plan's units. Spent once, right before a report starts.
      const spend = () =>
        spendUnits(ctx as ConfirmContext, tenant, {
          tool: "generate_sales_report",
          args: { from, to, confirmed, confirmationToken },
          units: reportUnits(months),
          what: `A sales report for ${period}`,
        });

      if (declaresTasks(ctx)) {
        // THE TASK PATH. A large report always asks the user through the
        // task's own form (input_required); `confirmed` from the model is
        // ignored here, so the model can never confirm on the user's behalf.
        const stop = await spend();
        // A limit message, or the confirmation round trip (see confirm.ts): sent back as is.
      if (stop) return stop as never;
        const reportId = await startReport(sql, tenant, from, to, large);
        if (!reportId) return toolError("The report could not be started, so nothing was created. Try again in a minute.");
        const now = new Date().toISOString();
        // The row and the instance exist, so tasks/get already resolves this
        // id: only now may the task handle go back (a spec MUST).
        return {
          resultType: "task",
          taskId: reportId,
          status: "working",
          statusMessage: `Building the sales report for ${period}.`,
          createdAt: now,
          lastUpdatedAt: now,
          ttlMs: null,
          pollIntervalMs: POLL_INTERVAL_MS,
          // For a host that shows the first result before it polls, and for the widget.
          content: [{ type: "text" as const, text: `Sales report ${reportId} for ${period} started as a task.` }],
          structuredContent: { reportId, from, to, status: "running" },
        };
      }

      // THE FALLBACK PATH: no Tasks in this client. A plain two-call
      // confirmation stands in for the task's form.
      if (large && confirmed !== true) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Nothing started yet. This report covers ${months} months (${period}), more than ${CONFIRM_ABOVE_MONTHS}. ` +
                "Ask the user to confirm they want a report this large. If they say yes, call generate_sales_report again " +
                "with the same months and confirmed: true.",
            },
          ],
          structuredContent: { needsConfirmation: true, from, to, months },
        };
      }
      const stop = await spend();
      // A limit message, or the confirmation round trip (see confirm.ts): sent back as is.
      if (stop) return stop as never;
      const reportId = await startReport(sql, tenant, from, to, false);
      if (!reportId) return toolError("The report could not be started, so nothing was created. Try again in a minute.");
      return {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${period} started in the background. Call get_report_status with this report ID to follow it.`,
          },
        ],
        structuredContent: { reportId, from, to, status: "running" },
      };
    },
  );

  // ---- tasks/get: where is the task now? ----
  server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: z.string().max(100) }) }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const row = await ownReport(sql, tenant, taskId);
    return { resultType: "complete", ...(await taskFor(row, tenant)) };
  });

  // ---- tasks/update: the answer to the confirmation form ----
  server.server.setRequestHandler(
    "tasks/update",
    { params: z.object({ taskId: z.string().max(100), inputResponses: z.record(z.string(), z.unknown()).optional() }) },
    async (params, ctx) => {
      requireTasks(ctx);
      const taskId = params.taskId;
      // `inputResponses` is a reserved request field in the 2026-07-28
      // revision, so the SDK lifts it out of params into ctx.mcpReq (the same
      // way as the capabilities above) before this handler sees the params.
      const inputResponses: Record<string, unknown> = params.inputResponses ?? ctx.mcpReq.inputResponses ?? {};
      const row = await ownReport(sql, tenant, taskId);
      // Same company (row-level security found it) AND the same user who
      // started it: an admin may see the report, but only its starter answers.
      if (row.started_by !== tenant.userId) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this report can answer its confirmation.");
      }
      const response = inputResponses[CONFIRM_INPUT_KEY];
      // An unknown key, or an answer to a question no longer asked: ignored,
      // as the spec says (tasks/update is eventually consistent).
      if (response === undefined || row.status !== "awaiting_confirmation") return { resultType: "complete" };

      const parsed = confirmResponse.safeParse(response);
      if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${CONFIRM_INPUT_KEY} is not a form response.`);
      const payload: ConfirmPayload = {
        // From the verified token, never from the answer.
        userId: tenant.userId,
        requestId: tenant.requestId,
        confirmed: parsed.data.action === "accept" && parsed.data.content?.confirm === true,
      };
      try {
        const instance = await env.SALES_REPORT.get(row.report_id);
        await instance.sendEvent({ type: REPORT_CONFIRM_EVENT, payload });
      } catch (error) {
        console.error(JSON.stringify({ orgId: tenant.orgId, requestId: tenant.requestId, reportId: row.report_id, event: "report.confirm_failed", error: String(error) }));
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer could not be delivered to the report. Try again in a minute.");
      }
      return { resultType: "complete" };
    },
  );

  // ---- tasks/cancel: stop the Workflow run ----
  server.server.setRequestHandler("tasks/cancel", { params: z.object({ taskId: z.string().max(100) }) }, async ({ taskId }, ctx) => {
    requireTasks(ctx);
    const row = await ownReport(sql, tenant, taskId);
    // Only a report not yet built can be cancelled; a built one has completed.
    if (row.status === "running" || row.status === "awaiting_confirmation") {
      const reportId = row.report_id;
      const who = row.started_by === tenant.userId ? "the user who started it" : "an admin of this company";
      // The row FIRST: every later Workflow write names the status it moves
      // from, so once this says "cancelled" nothing can move it again, even a
      // step that is still finishing while the instance is terminated.
      await forTenant(sql, tenant.orgId, (tx) => cancelReport(tx, tenant.orgId, reportId, `cancelled by ${who}.`));
      await terminateRun(reportId, tenant);
    }
    return { resultType: "complete" };
  });
}

/** Terminates the Workflow instance. Exported for the tests. */
export async function terminateRun(reportId: string, tenant: Pick<Tenant, "orgId" | "requestId">): Promise<void> {
  try {
    const instance = await env.SALES_REPORT.get(reportId);
    await instance.terminate();
  } catch (error) {
    // Already finished or terminated: the row says cancelled either way.
    console.error(JSON.stringify({ orgId: tenant.orgId, requestId: tenant.requestId, reportId, event: "report.terminate_failed", error: String(error) }));
  }
}
