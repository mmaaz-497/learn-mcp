import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { mcpHandler } from "../src/mcp";
import { resolveTenant, toAuthInfo } from "../src/tenant";

const PROTOCOL_VERSION = "2026-07-28";
const db = (env as unknown as { DB: D1Database }).DB;

// ---------- test data: companies, users and memberships in D1 ----------

async function seedMember(orgId: string, userId: string, role: "admin" | "member") {
  const now = new Date().toISOString();
  await db
    .prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(userId, `User ${userId}`, `${userId}@example.com`, now, now)
    .run();
  await db
    .prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind(orgId, `Company ${orgId}`, `slug-${orgId}`, now)
    .run();
  // Tests share one D1 database, so only add the membership once.
  await db
    .prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM member WHERE organizationId = ? AND userId = ?)`,
    )
    .bind(crypto.randomUUID(), orgId, userId, role, now, orgId, userId)
    .run();
}

// ---------- calling the MCP server as a signed-in user ----------

let nextId = 1;

/**
 * Calls the MCP handler the way index.ts does after a token is verified: the
 * tenant is resolved from the token's claims (sub, org_id) and the member
 * table, then passed in authInfo. Token signing itself is Better Auth's job and
 * is covered by the 401 and discovery tests below.
 */
async function rpcAs(user: { sub: string; org_id: string }, method: string, params: Record<string, unknown> = {}, name?: string) {
  const tenant = await resolveTenant(db, user);
  if (!tenant) throw new Error(`${user.sub} is not a member of ${user.org_id}`);
  const response = await mcpHandler.fetch(
    new Request("http://localhost:8787/mcp", {
      method: "POST",
      headers: {
        // Real requests always carry Host; the handler checks it against its
        // allowed hostnames to block DNS-rebinding attacks.
        Host: "localhost:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    { authInfo: toAuthInfo(tenant, user, "test-token") },
  );
  expect(response.status).toBe(200);
  // `any` because this one helper reads many result shapes (tool results,
  // resource contents, lists); each test checks the fields it needs.
  return (await response.json()) as { result?: any; error?: { code: number; message: string } };
}

const callToolAs = (user: { sub: string; org_id: string }, tool: string, args: Record<string, unknown>) =>
  rpcAs(user, "tools/call", { name: tool, arguments: args }, tool);

// Two companies: Acme has an admin and a member, Globex has one admin.
const acmeAdmin = { sub: "acme-admin", org_id: "org-acme" };
const acmeMember = { sub: "acme-member", org_id: "org-acme" };
const globexAdmin = { sub: "globex-admin", org_id: "org-globex" };

async function seedCompanies() {
  await seedMember("org-acme", "acme-admin", "admin");
  await seedMember("org-acme", "acme-member", "member");
  await seedMember("org-globex", "globex-admin", "admin");
}

// ---------- tenant isolation ----------

describe("tenant isolation", () => {
  it("one user cannot read, list or delete another user's note", async () => {
    await seedCompanies();
    const created = await callToolAs(acmeAdmin, "create_note", { account: "Karachi Foods", text: "Secret price list." });
    const id = created.result.structuredContent.id as string;

    // The owner can read it.
    const own = await callToolAs(acmeAdmin, "get_note", { id });
    expect(own.result.structuredContent.text).toBe("Secret price list.");

    // Another user in the SAME company cannot, even with the exact id.
    const sameCompany = await callToolAs(acmeMember, "get_note", { id });
    expect(sameCompany.result.isError).toBe(true);

    // A user in ANOTHER company cannot either.
    const otherCompany = await callToolAs(globexAdmin, "get_note", { id });
    expect(otherCompany.result.isError).toBe(true);

    // Neither sees it in their list or resources.
    const list = await callToolAs(acmeMember, "list_notes", {});
    expect(list.result.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(id);
    const resources = await rpcAs(globexAdmin, "resources/list");
    expect(resources.result.resources.map((r: { uri: string }) => r.uri)).not.toContain(`note://${id}`);
    const read = await rpcAs(globexAdmin, "resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(read.error?.code).toBe(-32602);

    // And cannot delete it; the owner still has it afterwards.
    const del = await callToolAs(acmeMember, "delete_note", { id });
    expect(del.result.isError).toBe(true);
    expect((await callToolAs(acmeAdmin, "get_note", { id })).result.isError).toBeFalsy();

    // The KV key carries the company and the user.
    const keys = await (env as unknown as { NOTES: KVNamespace }).NOTES.list({ prefix: "org:org-acme:user:acme-admin:note:" });
    expect(keys.keys.map((k) => k.name)).toContain(`org:org-acme:user:acme-admin:note:${id}`);
  });

  it("a removed member is refused on the next request", async () => {
    await seedCompanies();
    expect(await resolveTenant(db, acmeMember)).not.toBeNull();
    await db.prepare("DELETE FROM member WHERE userId = ?").bind("acme-member").run();
    expect(await resolveTenant(db, acmeMember)).toBeNull();
  });

  it("a token for a company the user does not belong to is refused", async () => {
    await seedCompanies();
    expect(await resolveTenant(db, { sub: "acme-member", org_id: "org-globex" })).toBeNull();
  });
});

// ---------- roles ----------

describe("roles", () => {
  it("a member cannot call the admin-only tool", async () => {
    await seedCompanies();
    const result = await callToolAs(acmeMember, "list_company_members", {});
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Forbidden (403)");
  });

  it("an admin sees only their own company's members", async () => {
    await seedCompanies();
    const result = await callToolAs(acmeAdmin, "list_company_members", {});
    const emails = result.result.structuredContent.members.map((m: { email: string }) => m.email).sort();
    expect(emails).toEqual(["acme-admin@example.com", "acme-member@example.com"]);
  });
});

// ---------- the notes tools still work ----------

describe("notes tools", () => {
  it("creates, lists by account, paginates and deletes", async () => {
    await seedCompanies();
    const a = await callToolAs(acmeAdmin, "create_note", { account: "Lahore Traders", text: "Demo next week." });
    await callToolAs(acmeAdmin, "create_note", { account: "Lahore Traders", text: "Sent the deck." });
    await callToolAs(acmeAdmin, "create_note", { account: "Multan Mills", text: "Wants 20 cartons." });

    const page = await callToolAs(acmeAdmin, "list_notes", { account: "lahore traders", limit: 1 });
    expect(page.result.structuredContent).toMatchObject({ total: 2, nextOffset: 1 });

    const id = a.result.structuredContent.id;
    const deleted = await callToolAs(acmeAdmin, "delete_note", { id });
    expect(deleted.result.structuredContent).toEqual({ id, deleted: true });
  });

  it("rejects invalid input instead of saving it", async () => {
    await seedCompanies();
    const result = await callToolAs(acmeAdmin, "create_note", { account: "", text: "x" });
    expect(result.result.isError).toBe(true);
  });

  it("still offers the summarize_notes prompt", async () => {
    await seedCompanies();
    const prompt = await rpcAs(acmeAdmin, "prompts/get", { name: "summarize_notes", arguments: { account: "Karachi Foods" } }, "summarize_notes");
    expect(prompt.result.messages[0].content.text).toContain('list_notes with account "Karachi Foods"');
  });
});

// ---------- OAuth: the 401 and discovery documents ----------

describe("OAuth protection and discovery", () => {
  it("/mcp without a token answers 401 with a WWW-Authenticate challenge", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost:8787/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("/mcp with a made-up token is refused", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost:8787/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer not-a-real-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it("publishes protected-resource metadata pointing to the auth server", async () => {
    const response = await exports.default.fetch(new Request("http://localhost:8787/.well-known/oauth-protected-resource/mcp"));
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe("http://localhost:8787/mcp");
    expect(metadata.authorization_servers[0]).toBe("http://localhost:8787/api/auth");
  });

  it("publishes auth-server metadata with dynamic client registration", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost:8787/.well-known/oauth-authorization-server/api/auth"),
    );
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.registration_endpoint).toBe("http://localhost:8787/api/auth/oauth2/register");
    expect(metadata.code_challenge_methods_supported).toContain("S256");
  });

  it("gives every new user a personal company in which they are admin", async () => {
    const email = `new-${crypto.randomUUID()}@example.com`;
    const { user } = await auth.api.signUpEmail({ body: { name: "New Rep", email, password: "a-long-password-1" } });
    const row = await db.prepare("SELECT role FROM member WHERE userId = ?").bind(user.id).first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });
});

describe("stateless server", () => {
  it("answers 20 concurrent create_note calls, each with its own account", async () => {
    await seedCompanies();
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);
    const responses = await Promise.all(
      accounts.map((account) => callToolAs(acmeAdmin, "create_note", { account, text: `Note for ${account}` })),
    );
    for (const [i, response] of responses.entries()) {
      expect(response.result.structuredContent.account).toBe(accounts[i]);
    }
  });

  it("returns 404 for unknown paths", async () => {
    const response = await exports.default.fetch(new Request("http://localhost:8787/nope"));
    expect(response.status).toBe(404);
  });
});
