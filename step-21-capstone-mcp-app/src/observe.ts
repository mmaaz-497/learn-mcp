import * as workers from "cloudflare:workers";
import type { Tenant } from "./tenant";

/*
 * Step 17: OBSERVABILITY. Two small helpers, used everywhere.
 *
 * 1. toolLogLine(): ONE structured log line per tool call. Workers Logs turns
 *    each JSON field into a searchable column, so "every failed create_order
 *    for this company in the last hour" is a filter, not a grep. The line holds
 *    ids, the outcome and the duration. Never the arguments, the result, a
 *    token or an email: those can hold personal data or secrets, and a log is
 *    read by more people than the database is (book lesson 18.16).
 *
 * 2. inSpan(): a custom span around a call that leaves the Worker (a Neon
 *    transaction, a queue send, a Workflow start). Cloudflare already traces
 *    the fetch, D1 and KV calls on its own; these spans name OUR steps, so one
 *    tool call reads as tool -> db.transaction -> queue.send in the trace view.
 */

export type ToolOutcome = "ok" | "error" | "denied" | "confirm_asked" | "failed";

export interface ToolLogLine {
  event: "tool.call";
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  role: string;
  outcome: ToolOutcome;
  durationMs: number;
  /** The KIND of failure (e.g. "PostgresError"), never its message, which can name hosts. */
  errorType?: string;
}

/** Builds the log line. Pure, so a test can check exactly what it holds. */
export function toolLogLine(tenant: Tenant, tool: string, outcome: ToolOutcome, durationMs: number, error?: unknown): ToolLogLine {
  const line: ToolLogLine = {
    event: "tool.call",
    tool,
    orgId: tenant.orgId,
    userId: tenant.userId,
    requestId: tenant.requestId,
    role: tenant.role,
    outcome,
    durationMs,
  };
  if (error !== undefined) line.errorType = errorType(error);
  return line;
}

/** Writes the line: console.warn for refusals and errors, console.log otherwise, so the level is searchable too. */
export function logToolCall(line: ToolLogLine): void {
  const text = JSON.stringify(line);
  if (line.outcome === "failed") console.error(text);
  else if (line.outcome === "ok" || line.outcome === "confirm_asked") console.log(text);
  else console.warn(text);
}

/** The error's class name only. */
export function errorType(error: unknown): string {
  if (error instanceof Error) return error.name || error.constructor.name;
  return typeof error;
}

type Attributes = Record<string, string | number | boolean>;

/**
 * Runs `work` inside a custom span. Where tracing is not available (the test
 * runner, an older runtime) it simply runs `work`, so tracing can never break
 * a tool. A failure is recorded by its type only, for the same reason as the
 * log line: a driver message can carry an internal host name.
 */
export async function inSpan<T>(name: string, attributes: Attributes, work: () => Promise<T>): Promise<T> {
  // Read through the module namespace: older runtimes and the test runner may
  // not export `tracing` at all.
  const tracing = (workers as { tracing?: Tracing }).tracing;
  if (!tracing?.startActiveSpan) return work();
  return tracing.startActiveSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await work();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      span.setStatus({ code: "error", message: errorType(error) });
      span.recordException({ name: errorType(error) });
      throw error;
    } finally {
      span.end();
    }
  });
}
