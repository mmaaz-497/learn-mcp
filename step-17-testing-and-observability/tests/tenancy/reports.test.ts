import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, sqlFor } from "../../src/db";
import { type ReportParams, mergeParts, publishReport, recordReport, saveReport } from "../../src/reports";
import { type Tenant, envelopeFor } from "../../src/tenant";
import { callTool, testTenant, textOf } from "./mcp-call";

/*
 * Step 13. Two tests for the year-end report.
 *
 * Like step 12's tests, these call the Workflow's step functions directly
 * instead of running a real Workflow, so each test decides exactly what
 * happens between two steps (here: a demotion between approval and publish).
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();
const run = crypto.randomUUID().slice(0, 8);

// One company with a member who starts reports and an admin who approves them.
const STARTER = testTenant({ userId: `rep-starter-${run}`, orgId: `rep-org-${run}`, role: "member" });
const APPROVER = testTenant({ userId: `rep-admin-${run}`, orgId: STARTER.orgId, role: "admin" });
// An admin of another company.
const OTHER = testTenant({ userId: `rep-other-${run}`, orgId: `rep-other-org-${run}`, role: "admin" });

async function addMember(tenant: Tenant, withOrg: boolean) {
  if (withOrg) {
    await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(tenant.orgId, tenant.orgId, tenant.orgId, now).run();
  }
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(tenant.userId, tenant.userId, `${tenant.userId}@example.test`, now, now)
    .run();
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(`${tenant.orgId}-${tenant.userId}`, tenant.orgId, tenant.userId, tenant.role, now)
    .run();
}

/** A report that has been built and is waiting for approval, as the Workflow leaves it after step 4. */
async function reportAwaitingApproval(): Promise<ReportParams> {
  const sql = sqlFor(STARTER);
  try {
    const reportId = await recordReport(sql, STARTER, "2026-01", "2026-12");
    const p: ReportParams = { tenant: envelopeFor(STARTER), reportId, from: "2026-01", to: "2026-12", askToConfirm: false };
    expect(await saveReport(p, mergeParts("2026-01", "2026-12", []))).toBe("awaiting_approval");
    return p;
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  await addMember(STARTER, true);
  await addMember(APPROVER, false);
  await addMember(OTHER, true);
});

afterAll(async () => {
  const sql = sqlFor(STARTER);
  try {
    await forTenant(sql, STARTER.orgId, (tx) => tx`DELETE FROM sales.reports WHERE org_id = ${STARTER.orgId}`);
  } finally {
    await sql.end();
  }
});

describe("year-end sales report Workflow (step 13)", () => {
  it("does not publish when the approver is demoted between approval and publish", async () => {
    const p = await reportAwaitingApproval();

    // The admin pressed approve (the event carries their id), and then, before
    // the publish step ran, they were demoted to member.
    await db.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(APPROVER.orgId, APPROVER.userId).run();

    expect(await publishReport(p, APPROVER.userId)).toBe("refused");
    const status = await callTool(APPROVER, "get_report_status", { reportId: p.reportId });
    expect(status.structuredContent).toMatchObject({ status: "refused", publishedAt: null });
    expect(textOf(status)).toContain("no longer an admin");
  });

  it("hides one company's report from another company's admin", async () => {
    const p = await reportAwaitingApproval();

    // The owner's side first, so the test cannot pass for the wrong reason.
    const own = await callTool(STARTER, "get_report_status", { reportId: p.reportId });
    expect(own.isError).toBeFalsy();
    expect(own.structuredContent).toMatchObject({ status: "awaiting_approval", startedByYou: true });

    // Another company, holding the same ID, learns nothing and approves nothing.
    const status = await callTool(OTHER, "get_report_status", { reportId: p.reportId });
    expect(status.isError).toBe(true);
    expect(textOf(status)).toContain(`No report ${p.reportId}`);
    const approve = await callTool(OTHER, "approve_report", { reportId: p.reportId });
    expect(approve.isError).toBe(true);
    expect(textOf(approve)).toContain(`No report ${p.reportId}`);
  });
});
