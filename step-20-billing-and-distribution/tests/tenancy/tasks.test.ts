import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, sqlFor } from "../../src/db";
import { recordReport } from "../../src/reports";
import { CONFIRM_INPUT_KEY } from "../../src/tasks";
import type { Tenant } from "../../src/tenant";
import { callMethod, callTool, testTenant } from "./mcp-call";

/*
 * Step 14. Three tests for the report as an MCP task, the ones the submission
 * checklist asks for. Unlike step 13's tests, tests 2 and 3 run a REAL
 * Workflow instance in the local runtime: what they prove (the run is
 * terminated, the run cancels itself) only exists in a real run. A report over
 * 12 months is used because its run stops and waits for confirmation, so the
 * test knows exactly where the run is when it acts.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();
const run = crypto.randomUUID().slice(0, 8);

const MEMBER = testTenant({ userId: `task-user-${run}`, orgId: `task-org-${run}`, role: "member" });
const OTHER = testTenant({ userId: `task-other-${run}`, orgId: `task-other-org-${run}`, role: "admin" });

/** 18 months: more than 12, so the run waits for the starter's confirmation. */
const LARGE = { from: "2025-01", to: "2026-06" };

async function addMember(tenant: Tenant) {
  await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(tenant.orgId, tenant.orgId, tenant.orgId, now).run();
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(tenant.userId, tenant.userId, `${tenant.userId}@example.test`, now, now)
    .run();
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(`${tenant.orgId}-${tenant.userId}`, tenant.orgId, tenant.userId, tenant.role, now)
    .run();
}

/** Polls tasks/get, as a host does, until the task reaches `status`. */
async function waitForStatus(tenant: Tenant, taskId: string, status: string) {
  let task: { status?: string; statusMessage?: string } = {};
  for (let i = 0; i < 60; i++) {
    task = await callMethod(tenant, "tasks/get", { taskId });
    if (task.status === status) return task;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Task ${taskId} never reached ${status}; last seen: ${JSON.stringify(task)}`);
}

beforeAll(async () => {
  await addMember(MEMBER);
  await addMember(OTHER);
});

afterAll(async () => {
  const sql = sqlFor(MEMBER);
  try {
    await forTenant(sql, MEMBER.orgId, (tx) => tx`DELETE FROM sales.reports WHERE org_id = ${MEMBER.orgId}`);
  } finally {
    await sql.end();
  }
});

describe("sales report tasks (step 14)", () => {
  it("refuses another company's task ID in tasks/get, tasks/update and tasks/cancel", async () => {
    const sql = sqlFor(MEMBER);
    const taskId = await recordReport(sql, MEMBER, "2026-01", "2026-03").finally(() => sql.end());

    // The owner's side first, so the test cannot pass for the wrong reason.
    expect(await callMethod(MEMBER, "tasks/get", { taskId })).toMatchObject({ taskId, status: "working" });

    // Another company gets exactly what an ID that never existed gets.
    const neverExisted = await callMethod(OTHER, "tasks/get", { taskId: crypto.randomUUID() });
    expect(neverExisted.error).toMatchObject({ code: -32602 });
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const reply = await callMethod(OTHER, method, { taskId, ...(method === "tasks/update" ? { inputResponses: {} } : {}) });
      expect(reply.error, method).toEqual(neverExisted.error);
    }

    // And the cancel attempt changed nothing.
    expect(await callMethod(MEMBER, "tasks/get", { taskId })).toMatchObject({ status: "working" });
  });

  it("terminates the Workflow run when the task is cancelled", async () => {
    const started = await callTool(MEMBER, "generate_sales_report", LARGE);
    expect(started).toMatchObject({ resultType: "task", status: "working" });
    const taskId = started.taskId as string;

    // The run is now asleep, waiting for the confirmation.
    await waitForStatus(MEMBER, taskId, "input_required");
    await callMethod(MEMBER, "tasks/cancel", { taskId });

    const instance = await env.SALES_REPORT.get(taskId);
    expect((await instance.status()).status).toBe("terminated");
    expect(await callMethod(MEMBER, "tasks/get", { taskId })).toMatchObject({ status: "cancelled" });
  });

  it("cancels the task when its user is removed while it waits for confirmation", async () => {
    const started = await callTool(MEMBER, "generate_sales_report", LARGE);
    const taskId = started.taskId as string;
    const waiting = await waitForStatus(MEMBER, taskId, "input_required");
    expect(waiting).toHaveProperty(["inputRequests", CONFIRM_INPUT_KEY, "method"], "elicitation/create");

    // The user says yes, but is removed from the company before the Workflow
    // acts on the answer. (This harness skips the token check, so the answer
    // still arrives: like one sent a moment before the removal.)
    await db.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(MEMBER.orgId, MEMBER.userId).run();
    await callMethod(MEMBER, "tasks/update", {
      taskId,
      inputResponses: { [CONFIRM_INPUT_KEY]: { action: "accept", content: { confirm: true } } },
    });

    // The Workflow re-reads membership from D1 and refuses to go on.
    const done = await waitForStatus(MEMBER, taskId, "cancelled");
    expect(done.statusMessage).toContain("removed from this company");
  });
});
