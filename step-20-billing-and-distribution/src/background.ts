import { env } from "cloudflare:workers";
import { type Tx, forTenant, sqlFor } from "./db";
import { PLANS, type PlanId, planRank } from "./plans";
import { type Role, type Tenant, toRole } from "./tenant";
import { meterFor } from "./usage-meter";

/*
 * Helpers for work that runs with NO request behind it: the queue consumer
 * (step 12) and the Workflow (step 13). There is no verified token here, only
 * the tenant envelope the work was started with, so two things must be read
 * again from the database right before acting:
 *
 * - who the person is NOW (still a member? which role?), because they may have
 *   been removed or demoted since the work began (book lesson 20.14);
 * - which database the company lives in, from the tenant catalog, so an
 *   enterprise company's work still lands in its own database.
 *
 * Step 12 kept these inside src/import-consumer.ts. Step 13 moved them here
 * unchanged, because the Workflow needs exactly the same checks.
 */

/** The user's CURRENT role in the company, read from D1 now, or null if they are no longer a member. */
export async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

/**
 * Step 20: the PLAN at run time. Work is started on the plan the company had
 * then (it travels in the message or params). If the company has since moved
 * to a smaller plan, most often because the subscription was cancelled, the
 * work stops at its next check rather than finish on a plan the company no
 * longer pays for. Returns the reason to record, or null when it may go on.
 * Work queued before step 20 carries no plan, and is allowed to finish.
 */
export async function planDropped(orgId: string, startedOn: PlanId | undefined): Promise<string | null> {
  if (!startedOn) return null;
  const now = (await meterFor({ orgId }).snapshot()).plan;
  return planRank(now) < planRank(startedOn)
    ? `the company's plan changed from ${PLANS[startedOn].name} to ${PLANS[now].name} after this was started.`
    : null;
}

/**
 * Which database the company lives in, from the tenant catalog. Read
 * separately from membership: even when the user has been removed, the
 * background work still needs the company's database to record that it was
 * refused.
 */
export async function companyDatabase(orgId: string): Promise<Pick<Tenant, "tier" | "dbBinding">> {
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
export async function inCompany<T>(orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = sqlFor(await companyDatabase(orgId));
  try {
    return await forTenant(sql, orgId, work);
  } finally {
    await sql.end();
  }
}
