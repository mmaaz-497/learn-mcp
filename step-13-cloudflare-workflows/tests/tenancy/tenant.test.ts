import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { TenantRoutingError, chooseBinding } from "../../src/db";
import { decodeCursor, encodeCursor } from "../../src/orders";
import { resolveTenant, tenantKey, tenantObjectName } from "../../src/tenant";

/**
 * The tenant context and the tenant-scoped names. These run in the Workers
 * runtime against the test D1 database (built from ./migrations by
 * test/worker/setup.ts), so they need no Neon connection.
 *
 * Two companies: Alpha (shared tier) and Beacon (enterprise tier).
 * Each test tries to cross a line, and passes only if it cannot.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();

async function addUser(id: string) {
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(id, id, `${id}@example.test`, now, now)
    .run();
}
async function addCompany(id: string) {
  await db
    .prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind(id, id, id, now)
    .run();
}
async function addMember(orgId: string, userId: string, role: string) {
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(`${orgId}-${userId}`, orgId, userId, role, now)
    .run();
}
/** What a verified token for this user and company would carry. */
const token = (userId: string, orgId: string) => ({ sub: userId, org_id: orgId });

beforeAll(async () => {
  await addCompany("alpha");
  await addCompany("beacon");
  await db.prepare(`INSERT INTO tenant (org_id, tier, db_binding) VALUES ('beacon', 'enterprise', 'HYPERDRIVE_ENTERPRISE')`).run();
  for (const user of ["ayesha", "bilal", "sana"]) await addUser(user);
  await addMember("alpha", "ayesha", "admin");
  await addMember("alpha", "bilal", "member");
  await addMember("beacon", "sana", "admin");
});

describe("tenant context", () => {
  it("refuses a token for a company the user is not in, and a member removed after the token was issued", async () => {
    // Ayesha is not in Beacon: a token naming Beacon gets nothing.
    expect(await resolveTenant(db, token("ayesha", "beacon"), "r1")).toBeNull();

    // Bilal is in Alpha, then removed. His token is still valid, but the
    // membership check on the next request refuses it.
    expect(await resolveTenant(db, token("bilal", "alpha"), "r2")).not.toBeNull();
    await db.prepare(`DELETE FROM member WHERE organizationId = 'alpha' AND userId = 'bilal'`).run();
    expect(await resolveTenant(db, token("bilal", "alpha"), "r3")).toBeNull();
  });

  it("reads the role fresh, so a demoted admin is a member on the next call", async () => {
    expect((await resolveTenant(db, token("ayesha", "alpha"), "r4"))?.role).toBe("admin");
    await db.prepare(`UPDATE member SET role = 'member' WHERE organizationId = 'alpha' AND userId = 'ayesha'`).run();
    expect((await resolveTenant(db, token("ayesha", "alpha"), "r5"))?.role).toBe("member");
  });

  it("reads the tier from the catalog, and defaults to shared", async () => {
    const beacon = await resolveTenant(db, token("sana", "beacon"), "r6");
    expect(beacon).toMatchObject({ tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE", requestId: "r6" });
    const alpha = await resolveTenant(db, token("ayesha", "alpha"), "r7");
    expect(alpha).toMatchObject({ tier: "shared", dbBinding: "HYPERDRIVE" });
  });
});

describe("tenant router", () => {
  it("sends shared companies to the shared database, enterprise ones to their own, and refuses anything else", () => {
    expect(chooseBinding({ tier: "shared", dbBinding: "HYPERDRIVE" })).toBe("HYPERDRIVE");
    // A shared company stays shared even if its catalog row names another database.
    expect(chooseBinding({ tier: "shared", dbBinding: "HYPERDRIVE_ENTERPRISE" })).toBe("HYPERDRIVE");
    expect(chooseBinding({ tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" })).toBe("HYPERDRIVE_ENTERPRISE");

    // Fails closed: an enterprise company is never quietly sent to the shared
    // database, and a binding the Worker doesn't have is refused.
    expect(() => chooseBinding({ tier: "enterprise", dbBinding: "HYPERDRIVE" })).toThrow(TenantRoutingError);
    expect(() => chooseBinding({ tier: "enterprise", dbBinding: "HYPERDRIVE_OTHER" })).toThrow(TenantRoutingError);
    expect(() => chooseBinding({ tier: "enterprise", dbBinding: "toString" })).toThrow(TenantRoutingError);
  });
});

describe("tenant-scoped names", () => {
  const alpha = { orgId: "alpha", userId: "ayesha" };
  const beacon = { orgId: "beacon", userId: "sana" };

  it("always start with the company, and refuse a part that could forge another company's name", () => {
    expect(tenantKey(alpha, "settings")).toBe("org:alpha:settings");
    expect(tenantKey(alpha, "settings")).not.toBe(tenantKey(beacon, "settings"));
    expect(tenantObjectName(alpha)).toBe("org:alpha:user:ayesha");
    expect(tenantObjectName(alpha, "company")).toBe("org:alpha");

    // "x:org:beacon" would make Alpha's key end like Beacon's; it is refused.
    expect(() => tenantKey(alpha, "x:org:beacon")).toThrow();
    expect(() => tenantKey(alpha, "")).toThrow();
    expect(() => tenantKey(alpha)).toThrow();
  });

  it("refuses a list_orders cursor issued to another company or person", () => {
    const cursor = encodeCursor(alpha, { date: "2026-06-26", id: "235" });
    expect(decodeCursor(alpha, cursor)).toEqual({ date: "2026-06-26", id: "235" });
    expect(decodeCursor(beacon, cursor)).toBeNull();
    expect(decodeCursor({ orgId: "alpha", userId: "bilal" }, cursor)).toBeNull();
    // A step 06 cursor (no version, no owner) is not accepted either.
    expect(decodeCursor(alpha, "2026-06-26|235")).toBeNull();
  });
});
