import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  APPROVAL_TIMEOUT,
  MAX_PAGES,
  type PagePart,
  REPORT_APPROVAL_EVENT,
  type ReportParams,
  type ApprovalPayload,
  approvalPayload,
  checkStarter,
  expireReport,
  failReport,
  mergeParts,
  publishReport,
  readOrdersPage,
  reportParams,
  saveReport,
} from "./reports";

/*
 * Step 13: the year-end sales report as a DURABLE job.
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
 * uses no CPU while it waits, for minutes or days, and wakes up when
 * approve_report sends the event (or when the timeout passes).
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

      // 2. Read the year's orders, one page per step. Each page's totals are
      //    saved, so a crash on page 7 resumes at page 7, not page 1. The loop
      //    is deterministic: the cursor comes from the saved result of the
      //    page before.
      const parts: PagePart[] = [];
      let cursor = "0";
      for (let page = 1; ; page++) {
        if (page > MAX_PAGES) throw new NonRetryableError(`More than ${MAX_PAGES} pages of orders in one year.`);
        const result = await step.do(`read orders page ${page}`, DB_RETRY, () => readOrdersPage(p, cursor, page));
        parts.push(result.part);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }

      // 3. Add the pages up. Pure, but a step all the same, so its result is
      //    saved and the dashboard shows it.
      const summary = await step.do("compute totals", async () => mergeParts(p.year, parts));

      // 4. Save the totals and move to "awaiting_approval".
      const saved = await step.do("save the report", DB_RETRY, () => saveReport(p, summary));
      if (saved !== "awaiting_approval") return { outcome: saved ?? "missing" };

      // 5. Wait for an admin. approve_report sends this event; nothing else can.
      let approval: ApprovalPayload;
      try {
        const received = await step.waitForEvent<ApprovalPayload>("wait for an admin's approval", {
          type: REPORT_APPROVAL_EVENT,
          timeout: APPROVAL_TIMEOUT,
        });
        approval = approvalPayload.parse(received.payload);
      } catch {
        // The only way out of the wait without an event is the timeout.
        await step.do("mark the report expired", DB_RETRY, () => expireReport(p));
        return { outcome: "expired" };
      }

      // 6. Re-check both people in the database, then publish (or refuse).
      const outcome = await step.do("re-check rights and publish", DB_RETRY, () => publishReport(p, approval.approverId));
      return { outcome: outcome ?? "missing" };
    } catch (error) {
      // A step ran out of retries. Record it, so get_report_status says
      // "failed" with what to do, instead of "running" for ever. Then rethrow,
      // so the instance itself shows as errored in the dashboard too.
      await step.do("mark the report failed", DB_RETRY, () => failReport(p, String(error)));
      throw error;
    }
  }
}
