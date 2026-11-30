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

    for (let i = 0; i < WRITE_LIMIT; i++) expect((await add()).isError).toBeFalsy();

    const refused = await add();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Rate limit reached.*Try again in \d+ seconds/s);

    // Refused means nothing changed: exactly WRITE_LIMIT units, not one more.
    const view = await callTool(tenant, "view_draft");
    expect(view.structuredContent).toMatchObject({ lines: [{ product: "LP-220", quantity: WRITE_LIMIT }] });
  });
});
