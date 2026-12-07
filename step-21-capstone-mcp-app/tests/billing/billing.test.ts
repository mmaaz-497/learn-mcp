import { describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { type StripeEvent, applyStripeEvent, billingSql, signPayload, verifySignature } from "../../src/stripe";
import type { Tenant } from "../../src/tenant";
import { meterFor } from "../../src/usage-meter";
import { callTool, testTenant, textOf } from "../tenancy/mcp-call";

/*
 * Billing (the self-serve billing extra), the two attacks that matter most.
 * Stripe itself is never called: the tests hand applyStripeEvent the events
 * Stripe would send, against the Neon dev branch and the real usage meter.
 */

const run = crypto.randomUUID().slice(0, 8);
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


describe("billing can't be tricked", () => {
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

  it("never lets twenty calls at once go past the limit", async () => {
    // A member, so a refused call does not try to create a Checkout link.
    const c = company("race", "member");
    const meter = meterFor(c);
    expect((await meter.spend(90)).ok).toBe(true); // Free: 100 units, 10 left

    // view_po_draft costs 1 unit and reads only the user's Durable Object.
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(c, "view_po_draft")));
    const refused = results.filter((r) => textOf(r).includes("Usage limit reached"));
    expect(refused).toHaveLength(10);
    expect(await meter.snapshot()).toMatchObject({ used: 100, remaining: 0 });
  });
});
