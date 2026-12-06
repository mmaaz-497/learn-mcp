import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  APPROVAL_TIMEOUT,
  CONFIRM_TIMEOUT,
  MAX_PAGES,
  type PagePart,
  REPORT_APPROVAL_EVENT,
  REPORT_CONFIRM_EVENT,
  type ReportParams,
  type ApprovalPayload,
  type ConfirmPayload,
  approvalPayload,
  askToConfirm,
  checkStarter,
  confirmPayload,
  countOrders,
  expireReport,
  failReport,
  mergeParts,
  publishReport,
  readOrdersPage,
  reportParams,
  resolveConfirmation,
  saveReport,
} from "./reports";

/*
 * Step 13: the sales report as a DURABLE job.
 *
 * HOW A WORKFLOW RUNS. Cloudflare calls run() for one instance. Every
 * step.do("name", ...) saves its result once it succeeds. If the Worker
 * crashes, is redeployed, or the instance wakes up after a wait, run() is
 * called AGAIN FROM THE TOP, and every step that already finished returns its
 * saved result instantly instead of running again. So:
 *
 *   - Code OUTSIDE a step runs on every replay. It must be deterministic: no
 *     database calls, no Date.now(), no random ids out there.
 *   - Code INSIDE a step runs until it succeeds once. A failed step is retried,
 *     so it must be safe to run twice (each write in src/reports.ts names the
 *     status it moves from).
 *   - Step names must be the same on every replay, because the name is how a
 *     saved result is found again.
 *
 * WAITING COSTS NOTHING. step.waitForEvent() puts the instance to sleep. It
 * uses no CPU while it waits, for minutes or days, and wakes up when the event
 * arrives (or when the timeout passes).
 *
 * STEP 14. The same instance is now also an MCP TASK: its id is the task
 * handle, and tasks/get reads the row these steps write. Two things are new:
 *   - the orders are counted first, so progress can say "200 of 244";
 *   - a report over more than a year waits for its starter to confirm it.
 *     That wait is the task's `input_required` status; tasks/update sends the
 *     answer as REPORT_CONFIRM_EVENT.
 * tasks/cancel TERMINATES the instance: the run simply stops, after the row
 * has been marked cancelled, so no later step can move it again.
 */

/** Reading Neon can fail for a moment (Neon waking up, a dropped connection), which a retry fixes. */
const DB_RETRY = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep) {
    // Params that do not parse will never parse: stop without retrying.
    const parsed = reportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's params are not valid.");
    const p = parsed.data;

    try {
      // 1. Authority at run time: the run may start a moment after the tool
      //    call, and the starter may already have been removed.
      const allowed = await step.do("check the starter is still a member", DB_RETRY, () => checkStarter(p));
      if (!allowed) return { outcome: "refused" };

      // 2. Count the orders in the range (step 14).
      const orderCount = await step.do("count orders", DB_RETRY, () => countOrders(p));

      // 3. A report over more than a year waits for its starter's yes (step 14).
      if (p.askToConfirm) {
        const asked = await step.do("ask the starter to confirm", DB_RETRY, () => askToConfirm(p, orderCount));
        if (asked !== "awaiting_confirmation") return { outcome: asked ?? "missing" };

        let answer: ConfirmPayload | null;
        try {
          const received = await step.waitForEvent<ConfirmPayload>("wait for the starter's confirmation", {
            type: REPORT_CONFIRM_EVENT,
            timeout: CONFIRM_TIMEOUT,
          });
          answer = confirmPayload.parse(received.payload);
        } catch {
          // The only way out of the wait without an event is the timeout.
          answer = null;
        }
        // Re-checks who answered and that they are still a member, NOW.
        const resolved = await step.do("re-check the answer", DB_RETRY, () => resolveConfirmation(p, answer));
        if (resolved !== "running") return { outcome: resolved ?? "missing" };
      }

      // 4. Read the range's orders, one page per step. Each page's totals are
      //    saved, so a crash on page 7 resumes at page 7, not page 1. The loop
      //    is deterministic: the cursor and the count come from the saved
      //    results of the pages before.
      const parts: PagePart[] = [];
      let cursor = "0";
      let read = 0;
      for (let page = 1; ; page++) {
        if (page > MAX_PAGES) throw new NonRetryableError(`More than ${MAX_PAGES} pages of orders in one report.`);
        const result = await step.do(`read orders page ${page}`, DB_RETRY, () => readOrdersPage(p, cursor, read));
        parts.push(result.part);
        read += result.part.orders;
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }

      // 5. Add the pages up. Pure, but a step all the same, so its result is
      //    saved and the dashboard shows it.
      const summary = await step.do("compute totals", async () => mergeParts(p.from, p.to, parts));

      // 6. Save the totals and move to "awaiting_approval". For the task, this
      //    is "completed": the report is built, and its result is the saved report.
      const saved = await step.do("save the report", DB_RETRY, () => saveReport(p, summary));
      if (saved !== "awaiting_approval") return { outcome: saved ?? "missing" };

      // 7. Wait for an admin. approve_report sends this event; nothing else can.
      let approval: ApprovalPayload;
      try {
        const received = await step.waitForEvent<ApprovalPayload>("wait for an admin's approval", {
          type: REPORT_APPROVAL_EVENT,
          timeout: APPROVAL_TIMEOUT,
        });
        approval = approvalPayload.parse(received.payload);
      } catch {
        await step.do("mark the report expired", DB_RETRY, () => expireReport(p));
        return { outcome: "expired" };
      }

      // 8. Re-check both people in the database, then publish (or refuse).
      const outcome = await step.do("re-check rights and publish", DB_RETRY, () => publishReport(p, approval.approverId));
      return { outcome: outcome ?? "missing" };
    } catch (error) {
      // A step ran out of retries. Record it, so the status says "failed"
      // with what to do, instead of "running" for ever. Then rethrow, so the
      // instance itself shows as errored in the dashboard too.
      await step.do("mark the report failed", DB_RETRY, () => failReport(p, String(error)));
      throw error;
    }
  }
}
