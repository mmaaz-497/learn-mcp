import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { readSettings } from "../../src/company";
import { forTenant, sqlFor } from "../../src/db";
import { callTool, textOf } from "./mcp-call";
import { type Tenant, tenantKey } from "../../src/tenant";

/**
 * The company tools, called through the real MCP handler.
 *
 * The handler is given an authInfo built exactly as src/index.ts builds it
 * after verifying a token, so the tools run with a real tenant context and
 * their own role checks. Only the token verification is skipped: these tests
 * are about what a signed-in member or admin may do, not about tokens.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const kv = (env as unknown as { SETTINGS: KVNamespace }).SETTINGS;
const ORG = "c7-alpha";
const now = new Date().toISOString();

const tenantFor = (userId: string, role: "admin" | "member"): Tenant => ({
  userId,
  orgId: ORG,
  role,
  tier: "shared",
  dbBinding: "HYPERDRIVE",
  requestId: `test-${userId}`,
});

beforeAll(async () => {
  await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(ORG, "Alpha", ORG, now).run();
  for (const [id, role] of [
    ["boss", "admin"],
    ["worker", "member"],
  ] as const) {
    await db
      .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
      .bind(id, id, `${id}@example.test`, now, now)
      .run();
    await db
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(`${ORG}-${id}`, ORG, id, role, now)
      .run();
  }
  // Start from no settings row, so the first read is the "defaults" case.
  // The delete goes through forTenant: without a company set, row-level
  // security matches no rows at all and the row from a previous run would
  // survive. Failing closed applies to our own fixtures too.
  const sql = sqlFor(tenantFor("boss", "admin"));
  try {
    await forTenant(sql, ORG, (tx) => tx`DELETE FROM sales.company_settings`);
  } finally {
    await sql.end();
  }
  await kv.delete(tenantKey({ orgId: ORG }, "settings"));
});

describe("company settings", () => {
  it("lets an admin change them and refuses a member", async () => {
    const refused = await callTool(tenantFor("worker", "member"), "update_company_settings", { currency: "USD" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("403");
    // The refusal changed nothing: the company still has no settings of its own.
    expect((await callTool(tenantFor("worker", "member"), "get_company_settings")).structuredContent).toMatchObject({
      setByCompany: false,
      currency: "PKR",
    });

    const updated = await callTool(tenantFor("boss", "admin"), "update_company_settings", {
      currency: "USD",
      salesThreshold: 250,
    });
    expect(updated.isError).toBeFalsy();
    expect(updated.structuredContent).toMatchObject({
      currency: "USD",
      salesThreshold: 250,
      setByCompany: true,
      updatedBy: "boss",
      // Not given, so it kept the default rather than being reset.
      fiscalYearStartMonth: 7,
    });
  });

  it("caches them under the company's own key, and drops the cache when they change", async () => {
    const key = tenantKey({ orgId: ORG }, "settings");
    await kv.delete(key);

    const first = await readSettings(sqlFor(tenantFor("boss", "admin")), tenantFor("boss", "admin"));
    expect(first.cached).toBe(false);
    expect(await kv.get(key)).not.toBeNull();

    // A second read is served from KV, without touching Neon.
    expect((await readSettings(sqlFor(tenantFor("worker", "member")), tenantFor("worker", "member"))).cached).toBe(true);

    // An update must invalidate it, or every reader would keep the old values
    // until the entry expired.
    await callTool(tenantFor("boss", "admin"), "update_company_settings", { currency: "PKR" });
    expect(await kv.get(key)).toBeNull();
    expect((await readSettings(sqlFor(tenantFor("boss", "admin")), tenantFor("boss", "admin"))).settings.currency).toBe("PKR");
  });
});

describe("remove_member", () => {
  it("refuses yourself, refuses the only admin, and refuses a member of another company", async () => {
    const admin = tenantFor("boss", "admin");

    const self = await callTool(admin, "remove_member", { email: "boss@example.test" });
    expect(self.isError).toBe(true);
    expect(textOf(self)).toContain("cannot remove yourself");

    // Make the member an admin, then try to remove the other admin: allowed,
    // because one admin would remain. Removing the last one is not.
    await db.prepare(`UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = 'worker'`).bind(ORG).run();
    // Step 16: allowed, but only after a confirmation (the two-call fallback here).
    const asked = await callTool(admin, "remove_member", { email: "worker@example.test" });
    expect(asked.structuredContent).toMatchObject({ needsConfirmation: true });
    const removed = await callTool(admin, "remove_member", {
      email: "worker@example.test",
      confirmationToken: asked.structuredContent.confirmationToken,
    });
    expect(removed.isError).toBeFalsy();

    const lastAdmin = await callTool(admin, "remove_member", { email: "boss@example.test" });
    expect(lastAdmin.isError).toBe(true);

    // Someone who exists but is not in this company gets the same answer as
    // someone who does not exist at all.
    await db
      .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
      .bind("outsider", "Outsider", "outsider@other.test", now, now)
      .run();
    const outsider = await callTool(admin, "remove_member", { email: "outsider@other.test" });
    const nobody = await callTool(admin, "remove_member", { email: "nobody@other.test" });
    expect(outsider.isError).toBe(true);
    expect(nobody.isError).toBe(true);
    // Apart from the email the caller already typed, the two messages are
    // identical, so the reply never answers "does this person exist
    // somewhere else?" (the same rule as create_order in step 06).
    const withoutEmail = (result: Parameters<typeof textOf>[0], email: string) => textOf(result).replace(email, "<email>");
    expect(withoutEmail(outsider, "outsider@other.test")).toBe(withoutEmail(nobody, "nobody@other.test"));
  });
});
