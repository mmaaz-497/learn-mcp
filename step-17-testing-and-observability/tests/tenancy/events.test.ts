import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, sqlFor } from "../../src/db";
import { type EventMessage, fanOut, processEventMessage } from "../../src/events";
import { type Tenant, envelopeFor, tenantObjectName } from "../../src/tenant";
import { callMethod, callTool, testTenant, textOf } from "./mcp-call";

/*
 * Step 15. The two tests the checklist asks for, on the consumer itself.
 *
 * Like step 12's import tests, they call processEventMessage directly with a
 * message of the kind create_order puts on the queue, so each test decides
 * exactly when an event is delivered, and can deliver it twice. Every id is
 * fresh, so a run never meets an earlier run's rows.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();
const run = crypto.randomUUID().slice(0, 8);

const A = testTenant({ userId: `evt-user-a-${run}`, orgId: `evt-org-a-${run}` });
const B = testTenant({ userId: `evt-user-b-${run}`, orgId: `evt-org-b-${run}` });

async function addMember(tenant: Tenant) {
  await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(tenant.orgId, tenant.orgId, tenant.orgId, now).run();
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(tenant.userId, tenant.userId, `${tenant.userId}@example.test`, now, now)
    .run();
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(`${tenant.orgId}-${tenant.userId}`, tenant.orgId, tenant.userId, now)
    .run();
}

/** An order.created message for company A, exactly as emitOrderEvents builds it. */
function orderEvent(tenant: Tenant): EventMessage {
  return {
    kind: "event",
    tenant: envelopeFor(tenant),
    event: {
      eventId: `evt_${crypto.randomUUID()}`,
      name: "order.created",
      timestamp: new Date().toISOString(),
      data: { orderRef: `ORD-TEST-${run}`, orderDate: now.slice(0, 10), customerName: "Event Test Traders", total: 1234.5, currency: "PKR" },
    },
  };
}

/** A webhook subscription put straight into a member's UserState, as events/subscribe would. */
async function subscribe(tenant: Tenant) {
  await env.USER_STATE.getByName(tenantObjectName(tenant)).putSubscription({
    id: `sub_test_${tenant.userId}`,
    name: "order.created",
    url: "https://hooks.example.test/stockroom",
    secret: `whsec_${btoa("x".repeat(32))}`,
    createdAt: now,
    refreshBefore: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    status: { active: true, lastDeliveryAt: null, lastError: null, failedSince: null },
  });
}

beforeAll(async () => {
  await addMember(A);
  await addMember(B);
});

describe("step 15: events", () => {
  it("company B never receives company A's events: not by poll, not in the fallback tool, not by webhook", async () => {
    // Both companies have a member subscribed to order.created by webhook.
    await subscribe(A);
    await subscribe(B);

    const msg = orderEvent(A);
    const stored = await processEventMessage(msg);
    expect(stored.outcome).toBe("stored");

    // The owner sees it first, so the test cannot pass for the wrong reason.
    const own = await callTool(A, "list_recent_events", {});
    expect(textOf(own)).toContain(msg.event.eventId);

    // B's fallback tool and B's poll (replaying the last hour) see nothing of it.
    const other = await callTool(B, "list_recent_events", {});
    expect(textOf(other)).not.toContain(msg.event.eventId);
    const poll = await callMethod(B, "events/poll", { name: "order.created", arguments: {}, cursor: null, maxAgeMs: 3_600_000 });
    expect(poll.events).toEqual([]);

    // A's cursor is refused on B's connection instead of being read.
    const replay = await callMethod(B, "events/poll", { name: "order.created", arguments: {}, cursor: stored.cursor });
    expect(replay.error?.code).toBe(-32602);

    // Webhook fan-out reaches A's subscriber and nobody in B.
    const deliveries = await fanOut(msg, stored.cursor, false);
    expect(deliveries.map((d) => d.tenant.userId)).toEqual([A.userId]);
    expect(deliveries.every((d) => d.tenant.orgId === A.orgId)).toBe(true);
  });

  it("a duplicate delivery of the same event is ignored: one row, and nothing sent again", async () => {
    const msg = orderEvent(A);
    expect((await processEventMessage(msg)).outcome).toBe("stored");
    // The queue delivers the very same message again (at-least-once delivery).
    const second = await processEventMessage(msg);
    expect(second).toEqual({ outcome: "duplicate", cursor: null });

    const sql = sqlFor(A);
    try {
      const rows = await forTenant(sql, A.orgId, (tx) => tx`SELECT 1 FROM sales.events WHERE org_id = ${A.orgId} AND event_id = ${msg.event.eventId}`);
      expect(rows.length).toBe(1);
    } finally {
      await sql.end();
    }
  });
});
