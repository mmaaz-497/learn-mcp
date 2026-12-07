import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { type ReportParams, checkStarter, recordReport } from "../../src/reports";
import { type StripeEvent, applyStripeEvent, billingSql, signPayload, verifySignature } from "../../src/stripe";
import { type Tenant, envelopeFor } from "../../src/tenant";
import { meterFor } from "../../src/usage-meter";
import { callTool, testTenant, textOf } from "../tenancy/mcp-call";

/*
 * Step 20: the six billing attacks the step's checklist names. Stripe itself
 * is never called: the tests hand applyStripeEvent the events Stripe would
 * send (the signature check is a separate, pure function, checked in test 2),
 * against the real Neon dev branch and the real usage-meter Durable Object.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const run = crypto.randomUUID().slice(0, 8);
const now = new Date().toISOString();
const company = (name: string, role: "admin" | "member" = "admin") =>
  testTenant({ userId: `bill-${name}-user-${run}`, orgId: `bill-${name}-${run}`, role });

/** A Stripe event as the webhook receives it, already verified. */
function event(type: string, created: number, object: Record<string, unknown>, id = `evt_${run}_${crypto.randomUUID().slice(0, 8)}`): StripeEvent {
  return { id, type, created, data: { object } };
}

/** What the server does inside createCheckout: record the session against the company that asked. */
async function recordSession(tenant: Tenant, sessionId: string, plan: "pro" | "team") {
  const sql = billingSql();
  try {
    await forTenant(sql, tenant.orgId, (tx) => tx`
      INSERT INTO billing.checkout_sessions (session_id, org_id, plan, created_by) VALUES (${sessionId}, ${tenant.orgId}, ${plan}, ${tenant.userId})`);
  } finally {
    await sql.end();
  }
}

async function apply(e: StripeEvent) {
  const sql = billingSql();
  try {
    return await applyStripeEvent(sql, e);
  } finally {
    await sql.end();
  }
}

async function planRow(tenant: Tenant) {
  const sql = billingSql();
  try {
    const [row] = await forTenant(sql, tenant.orgId, (tx) => tx`SELECT plan, status FROM billing.company_plans WHERE org_id = ${tenant.orgId}`);
    return row ?? null;
  } finally {
    await sql.end();
  }
}

const REPORTER = company("reporter", "member");

beforeAll(async () => {
  // checkStarter reads the member table, so the report's starter must exist in D1.
  await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(REPORTER.orgId, REPORTER.orgId, REPORTER.orgId, now).run();
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(REPORTER.userId, REPORTER.userId, `${REPORTER.userId}@example.test`, now, now)
    .run();
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(`${REPORTER.orgId}-m`, REPORTER.orgId, REPORTER.userId, "member", now)
    .run();
});

afterAll(async () => {
  const sql = billingSql();
  try {
    await forTenant(sql, REPORTER.orgId, (tx) => tx`DELETE FROM sales.reports WHERE org_id = ${REPORTER.orgId}`);
  } finally {
    await sql.end();
  }
});

describe("billing can't be tricked (step 20)", () => {
  it("refuses an upgrade from a member who is not an owner or admin", async () => {
    const member = company("member", "member");
    const result = await callTool(member, "upgrade_plan", { plan: "pro" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Forbidden (403)");
    expect((await meterFor(member).snapshot()).plan).toBe("free");
  });

  it("finds the company from our session record, so a session for A can't change B's plan, whatever its metadata says", async () => {
    const a = company("a");
    const b = company("b");
    const session = `cs_test_${run}_a`;
    await recordSession(a, session, "pro");

    // Signed by Stripe: the webhook would accept it. Its metadata names B.
    const e = event("checkout.session.completed", 1_900_000_000, {
      id: session,
      subscription: `sub_${run}_a`,
      customer: `cus_${run}_a`,
      client_reference_id: b.orgId,
      metadata: { org_id: b.orgId },
    });
    const payload = JSON.stringify(e);
    const t = Math.floor(Date.now() / 1000);
    const header = `t=${t},v1=${await signPayload(payload, t, "whsec_test_only_for_vitest")}`;
    expect(await verifySignature(payload, header, "whsec_test_only_for_vitest")).toBe(true);
    expect(await verifySignature(payload.replace(b.orgId, a.orgId), header, "whsec_test_only_for_vitest")).toBe(false);

    const result = await apply(e);
    expect(result).toMatchObject({ outcome: "applied", orgId: a.orgId });
    expect((await meterFor(a).snapshot()).plan).toBe("pro");
    expect((await meterFor(b).snapshot()).plan).toBe("free");
    expect(await planRow(b)).toBeNull();
  });

  it("applies the same event once, however often Stripe delivers it", async () => {
    const c = company("dup");
    await recordSession(c, `cs_test_${run}_dup`, "team");
    const e = event("checkout.session.completed", 1_900_000_100, { id: `cs_test_${run}_dup`, subscription: `sub_${run}_dup` });

    expect((await apply(e)).outcome).toBe("applied");
    expect((await apply(e)).outcome).toBe("duplicate");
    const sql = billingSql();
    try {
      const rows = await forTenant(sql, c.orgId, (tx) => tx`SELECT count(*)::int AS n FROM billing.stripe_events WHERE event_id = ${e.id}`);
      expect(rows[0]?.n).toBe(1);
    } finally {
      await sql.end();
    }
    expect(await planRow(c)).toMatchObject({ plan: "team", status: "active" });
  });

  it("ignores an older event that arrives after a newer one", async () => {
    const c = company("order");
    const sub = `sub_${run}_order`;
    await recordSession(c, `cs_test_${run}_order`, "pro");
    await apply(event("checkout.session.completed", 1_900_001_000, { id: `cs_test_${run}_order`, subscription: sub }));

    // Cancelled at 3000; an "active" update from 2000 is delivered late.
    expect((await apply(event("customer.subscription.deleted", 1_900_003_000, { id: sub, status: "canceled" }))).outcome).toBe("applied");
    expect((await apply(event("customer.subscription.updated", 1_900_002_000, { id: sub, status: "active" }))).outcome).toBe("stale");

    expect(await planRow(c)).toMatchObject({ plan: "free", status: "canceled" });
    expect((await meterFor(c).snapshot()).plan).toBe("free");
  });

  it("never lets twenty calls at once go past the limit", async () => {
    // A member, so a refused call does not try to create a Checkout link.
    const c = company("race", "member");
    const meter = meterFor(c);
    expect((await meter.spend(40)).ok).toBe(true); // Free: 50 units, 10 left

    // view_draft costs 1 unit and reads only the user's Durable Object.
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(c, "view_draft")));
    const refused = results.filter((r) => textOf(r).includes("Usage limit reached"));
    expect(refused).toHaveLength(10);
    expect(await meter.snapshot()).toMatchObject({ used: 50, remaining: 0 });
  });

  it("stops a queued report at its run-time check when the subscription is cancelled", async () => {
    const sub = `sub_${run}_cancel`;
    await recordSession(REPORTER, `cs_test_${run}_cancel`, "pro");
    await apply(event("checkout.session.completed", 1_900_004_000, { id: `cs_test_${run}_cancel`, subscription: sub }));

    // The report is recorded and queued on Pro, as startReport would.
    const sql = billingSql();
    let p: ReportParams;
    try {
      const reportId = await recordReport(sql, REPORTER, "2026-01", "2026-06");
      p = { tenant: envelopeFor(REPORTER), reportId, from: "2026-01", to: "2026-06", askToConfirm: false, plan: "pro" };
    } finally {
      await sql.end();
    }

    // Before the Workflow's first step runs, the company cancels.
    await apply(event("customer.subscription.deleted", 1_900_005_000, { id: sub, status: "canceled" }));

    expect(await checkStarter(p)).toBe(false);
    const status = await callTool(REPORTER, "get_report_status", { reportId: p.reportId });
    expect(status.structuredContent).toMatchObject({ status: "refused" });
    expect(textOf(status)).toContain("plan changed from Pro to Free");
  });
});
