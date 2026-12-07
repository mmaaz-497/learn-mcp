import { type McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { waitUntil } from "cloudflare:workers";
import { type Sql, forTenant } from "./db";
import { inSpan, logToolCall, toolLogLine } from "./observe";
import type { Role, Tenant } from "./tenant";
import { toolError } from "./tool-result";
import { limitReached } from "./billing";
import { toolUnits } from "./plans";
import { meterFor } from "./usage-meter";

/*
 * Step 16: ONE GATE IN FRONT OF EVERY TOOL.
 *
 * Until now each tool checked its own role ("only admins can..."). That works
 * until someone adds a tool and forgets the check. This file wraps
 * server.registerTool once, before any tool is registered, so every tool call
 * passes through the same two things:
 *
 * 1. PERMISSION (least privilege). Each tool names the one permission it needs:
 *      read   look at the company's data
 *      write  change it (orders, drafts, imports, reports)
 *      admin  manage the company (members, settings, policies, playbook)
 *    A role grants permissions (member: read + write, admin: all three). A token
 *    may carry Stockroom scopes (stockroom:read, stockroom:write,
 *    stockroom:admin); when it does, it can only NARROW what the role allows,
 *    never widen it. A tool missing from TOOL_PERMISSIONS is refused: a new
 *    tool is closed until someone decides what it needs.
 *    The tools keep their own role checks too: two independent guards for the
 *    rules that matter (book lesson 18.4).
 *
 * 2. AUDIT. Every call is recorded in sales.audit_log, in the company's own
 *    database under row-level security: who, which tool, when, the outcome and
 *    how long it took. Never the arguments or the result, because those can
 *    hold personal data. Written with waitUntil, so the reply is not delayed.
 *
 * 3. Step 20: THE PLAN. After the permission check, every call spends its
 *    units (src/plans.ts) from the company's usage meter, a Durable Object
 *    named org:<orgId>. The server decides, never the model or a widget. When
 *    the month's units are used up, the tool does not run and the reply says
 *    how to upgrade. get_my_plan and upgrade_plan cost nothing, so a company
 *    that has hit its limit can always see why and fix it.
 */

export type Permission = "read" | "write" | "admin";

/** What each tool needs. Every registered tool must appear here. */
export const TOOL_PERMISSIONS: Record<string, Permission> = {
  // Reading the company's data
  list_orders: "read",
  get_sales_summary: "read",
  list_customers: "read",
  describe_schema: "read",
  answer_business_question: "read",
  open_order_form: "read",
  list_my_companies: "read",
  get_company_settings: "read",
  search_sales_policy: "read",
  find_products: "read",
  get_company_playbook: "read",
  view_draft: "read",
  get_import_status: "read",
  get_report_status: "read",
  list_recent_events: "read",
  // Step 19: the dashboard only reads.
  show_sales_dashboard: "read",
  // Step 20: anyone may see the plan; only owners and admins may pay for one.
  get_my_plan: "read",
  // Changing it
  create_order: "write",
  add_to_draft: "write",
  clear_draft: "write",
  submit_draft: "write",
  bulk_import_orders: "write",
  start_sales_report: "write",
  generate_sales_report: "write",
  // Managing the company
  list_company_members: "admin",
  invite_member: "admin",
  remove_member: "admin",
  update_company_settings: "admin",
  update_company_playbook: "admin",
  add_policy_document: "admin",
  approve_report: "admin",
  upgrade_plan: "admin",
};

const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  member: ["read", "write"],
  admin: ["read", "write", "admin"],
};

const SCOPE_PREFIX = "stockroom:";

/**
 * The permissions this call really has: the role's, narrowed by the token's
 * Stockroom scopes if it carries any. Pure, so it is tested directly.
 */
export function effectivePermissions(role: Role, scopes: string[]): Permission[] {
  const byRole = ROLE_PERMISSIONS[role];
  const scoped = scopes.filter((s) => s.startsWith(SCOPE_PREFIX)).map((s) => s.slice(SCOPE_PREFIX.length));
  return scoped.length === 0 ? byRole : byRole.filter((p) => scoped.includes(p));
}

/** Why a tool call is refused, or null when it may run. */
export function permissionError(tool: string, role: Role, scopes: string[]): string | null {
  const needed = TOOL_PERMISSIONS[tool];
  if (!needed) return `Forbidden (403): ${tool} is not enabled on this server.`;
  if (effectivePermissions(role, scopes).includes(needed)) return null;
  if (ROLE_PERMISSIONS[role].includes(needed)) {
    return `Forbidden (403): this connection was granted without the "${needed}" permission that ${tool} needs. Reconnect the server to grant it.`;
  }
  return needed === "admin"
    ? `Forbidden (403): only company admins can use ${tool}. Your role is ${role}. Ask a company admin to do it.`
    : `Forbidden (403): ${tool} needs the "${needed}" permission, which your role (${role}) does not have. Ask a company admin.`;
}

export type AuditOutcome = "ok" | "error" | "denied" | "confirm_asked" | "failed";

/** One line of the audit log. No arguments, no results, no secrets. */
export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
}

/** Writes one audit row in the company's own database. Never throws: a failed audit write is logged, not fatal. */
export async function recordAudit(sql: Sql, tenant: Tenant, entry: AuditEntry): Promise<void> {
  try {
    await forTenant(sql, tenant.orgId, (tx) => tx`
      INSERT INTO sales.audit_log (org_id, user_id, request_id, tool, outcome, duration_ms)
      VALUES (${tenant.orgId}, ${tenant.userId}, ${tenant.requestId}, ${entry.tool}, ${entry.outcome}, ${entry.durationMs})`);
  } catch (error) {
    // The log line carries ids only. String(error) from the driver names the
    // failing statement, never the connection string.
    console.error(JSON.stringify({ event: "audit.write_failed", orgId: tenant.orgId, requestId: tenant.requestId, tool: entry.tool, error: String(error) }));
  }
}

function outcomeOf(result: unknown): AuditOutcome {
  const r = result as { isError?: boolean; resultType?: string; structuredContent?: { needsConfirmation?: boolean } } | undefined;
  if (r?.resultType === "input_required" || r?.structuredContent?.needsConfirmation) return "confirm_asked";
  return r?.isError ? "error" : "ok";
}

/**
 * Wraps server.registerTool so every tool registered AFTER this call is
 * permission-checked and audited. registerAppTool (MCP Apps) calls
 * server.registerTool underneath, so widget tools are covered too.
 */
export function guardTools(server: McpServer, tenant: Tenant, scopes: string[], sql: Sql): void {
  const register = server.registerTool.bind(server);
  // registerTool has several overloads; the wrapper passes every argument
  // through untouched, so a loose signature here is safe.
  (server as unknown as { registerTool: (name: string, config: unknown, handler: (...a: unknown[]) => unknown) => unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...a: unknown[]) => unknown,
  ) =>
    register(name, config as never, (async (...callArgs: unknown[]) => {
      const started = Date.now();
      // Step 17: the same outcome goes to two places. The audit row is the
      // company's own record (who did what, kept in Neon); the log line is
      // ours, for operating the server (searchable in Workers Logs, never
      // shown to the company). Neither holds arguments or results.
      const audit = (outcome: AuditOutcome, error?: unknown) => {
        const durationMs = Date.now() - started;
        logToolCall(toolLogLine(tenant, name, outcome, durationMs, error));
        waitUntil(recordAudit(sql, tenant, { tool: name, outcome, durationMs }));
      };

      const denied = permissionError(name, tenant.role, scopes);
      if (denied) {
        audit("denied");
        return toolError(denied);
      }
      try {
        // Step 20: the plan check. All or nothing, inside the company's meter,
        // so twenty calls at once cannot pass the limit together. Inside the
        // try: if the meter cannot be reached, the call fails closed below.
        const units = toolUnits(name);
        const spent = await meterFor(tenant).spend(units);
        if (!spent.ok) {
          audit("denied");
          return await limitReached(tenant, spent, units, `${name}`);
        }
        // Step 17: one span per tool call, so a trace starts with the tool's
        // name and every database, queue and workflow span sits under it.
        const result = await inSpan(`tool ${name}`, { tool: name, orgId: tenant.orgId, requestId: tenant.requestId }, async () =>
          handler(...callArgs),
        );
        audit(outcomeOf(result));
        return result;
      } catch (error) {
        audit("failed", error);
        // A protocol error is ours, deliberate and safe to show: pass it on.
        if (error instanceof ProtocolError) throw error;
        // Anything else is a fault (a dropped database connection, a bug). Left
        // to throw, the SDK would hand its raw message to the model, and the
        // test run that found this showed "write CONNECTION_CLOSED
        // <id>.hyperdrive.local:5432": an internal host name in a tool result.
        // The detail goes to the log, with ids only; the model gets a message
        // we wrote, with the request id to quote to support.
        // The tool.call line above has the error's type; this one keeps the
        // driver's message for debugging (ids only, never the connection string).
        console.error(
          JSON.stringify({ event: "tool.failed", orgId: tenant.orgId, requestId: tenant.requestId, tool: name, error: String(error) }),
        );
        return toolError(
          `${name} hit a temporary problem on Stockroom's side and may not have finished. ` +
            `Check before trying again, and quote reference ${tenant.requestId} if it keeps happening.`,
        );
      }
    }) as never);
}
