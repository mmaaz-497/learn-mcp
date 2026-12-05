import { describe, expect, it } from "vitest";
import evals from "../../evals/tool-selection.json";
import { TOOL_PERMISSIONS } from "../../src/guard";
import { toolLogLine } from "../../src/observe";
import { WIDGET_URIS } from "../../src/widgets";
import { testTenant } from "../tenancy/mcp-call";

/*
 * Step 17: two small tests. Everything else (tools over MCP, cross-tenant
 * isolation, security) is already covered by the earlier suites, which now
 * run in CI on every push.
 */

describe("step 17: observability and the eval set", () => {
  it("a tool-call log line holds ids, outcome and timing, and nothing that could be a secret or personal data", () => {
    const tenant = testTenant({ userId: "user-a", orgId: "org-a" });
    // A driver error whose MESSAGE carries an internal host and a password.
    const leaky = new Error("connect failed postgres://stockroom_connector:s3cret@abc.hyperdrive.local:5432");
    const line = toolLogLine(tenant, "list_orders", "failed", 42, leaky);

    expect(Object.keys(line).sort()).toEqual(
      ["durationMs", "errorType", "event", "orgId", "outcome", "requestId", "role", "tier", "tool", "userId"].sort(),
    );
    expect(line).toMatchObject({ event: "tool.call", tool: "list_orders", orgId: "org-a", userId: "user-a", outcome: "failed", errorType: "Error" });
    const text = JSON.stringify(line);
    for (const secret of ["s3cret", "hyperdrive.local", "postgres://", "@"]) expect(text).not.toContain(secret);
  });

  it("the eval set has 30 cases, and every expected tool and widget really exists", () => {
    const widgets: (string | null)[] = [...Object.values(WIDGET_URIS), null];
    expect(evals.cases).toHaveLength(30);
    expect(new Set(evals.cases.map((c) => c.id)).size).toBe(30);
    for (const c of evals.cases) {
      expect(TOOL_PERMISSIONS, c.id).toHaveProperty(c.expected);
      for (const other of c.alsoAccepted ?? []) expect(TOOL_PERMISSIONS, c.id).toHaveProperty(other);
      expect(widgets, c.id).toContain(c.widget);
    }
    // Both kinds of user are represented.
    expect(new Set(evals.cases.map((c) => c.persona))).toEqual(new Set(["manager", "staff"]));
  });
});
