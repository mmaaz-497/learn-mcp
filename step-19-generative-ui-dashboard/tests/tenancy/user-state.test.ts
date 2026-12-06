import { describe, expect, it } from "vitest";
import { WRITE_LIMIT } from "../../src/user-state";
import { callTool, testTenant, textOf } from "./mcp-call";

/*
 * Step 11. Two tests, through the real MCP handler, so they cover the tools,
 * the naming helper and the Durable Object together.
 *
 * Neither test touches Neon: the draft and the rate limit live only in the
 * UserState object. Every id is fresh, so a run never meets an earlier run's
 * object.
 */

describe("per-user state in a Durable Object (step 11)", () => {
  it("never shares an object between two companies, even for the same user id", async () => {
    const userId = `user-${crypto.randomUUID()}`;
    const inAlpha = testTenant({ userId, orgId: `alpha-${crypto.randomUUID()}` });
    const inBeta = testTenant({ userId, orgId: `beta-${crypto.randomUUID()}` });

    const added = await callTool(inAlpha, "add_to_draft", {
      customer: "Karachi Foods",
      lines: [{ product: "LP-220", quantity: 10 }],
    });
    expect(added.isError).toBeFalsy();

    // The same person in another company starts with nothing...
    const beta = await callTool(inBeta, "view_draft");
    expect(beta.structuredContent).toEqual({ customer: null, lines: [], updatedAt: null });
    expect(textOf(beta)).not.toContain("Karachi Foods");

    // ...and the first company's draft is still there, unchanged.
    const alpha = await callTool(inAlpha, "view_draft");
    expect(alpha.structuredContent).toMatchObject({ customer: "Karachi Foods", lines: [{ product: "LP-220", quantity: 10 }] });
  });

  it(`refuses write call number ${WRITE_LIMIT + 1} within a minute, with a time to retry`, async () => {
    const tenant = testTenant({ userId: `user-${crypto.randomUUID()}`, orgId: `org-${crypto.randomUUID()}` });
    const add = () => callTool(tenant, "add_to_draft", { lines: [{ product: "LP-220", quantity: 1 }] });

    // Step 16: every tool call now also writes an audit row to Neon, and the
    // test harness waits for it. On a slow line, 20 calls one after another
    // took longer than the one-minute window this test is about. Sent
    // together, they still reach the Durable Object one at a time (it handles
    // one request at a time), so exactly 20 slots are taken.
    const first = await Promise.all(Array.from({ length: WRITE_LIMIT }, () => add()));
    for (const result of first) expect(result.isError).toBeFalsy();

    const refused = await add();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Rate limit reached.*Try again in \d+ seconds/s);

    // Refused means nothing changed: exactly WRITE_LIMIT units, not one more.
    const view = await callTool(tenant, "view_draft");
    expect(view.structuredContent).toMatchObject({ lines: [{ product: "LP-220", quantity: WRITE_LIMIT }] });
  });
});
