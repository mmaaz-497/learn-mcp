import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Step 18: staging and production must never share anything that holds data.
 *
 * If both environments pointed at the same D1, KV namespace, Hyperdrive,
 * queue, Workflow or rate-limit namespace, a test company signed up on
 * staging would sit in production's auth database, staging's imports would
 * be consumed by production, and so on. Wrangler would accept such a config
 * without a word, so this test reads wrangler.jsonc and checks it on every
 * push, before anything is deployed.
 */

/** Removes // and /* *\/ comments outside strings, so wrangler.jsonc parses as JSON. */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

interface EnvConfig {
  name: string;
  d1_databases: { binding: string; database_name: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  kv_namespaces: { binding: string; id: string }[];
  queues: { producers: { binding: string; queue: string }[]; consumers: { queue: string; dead_letter_queue?: string }[] };
  workflows: { name: string; binding: string }[];
  ratelimits: { name: string; namespace_id: string }[];
  durable_objects: { bindings: { name: string }[] };
  ai: { binding: string };
  vars: { BETTER_AUTH_URL: string };
}

const config = JSON.parse(stripJsonComments(readFileSync("./wrangler.jsonc", "utf8"))) as EnvConfig & {
  env: { staging: EnvConfig; production: EnvConfig };
};
const { staging, production } = config.env;

/** Every value in one environment that names a place where data lives. */
function dataHomes(env: EnvConfig): string[] {
  return [
    env.name,
    env.vars.BETTER_AUTH_URL,
    ...env.d1_databases.flatMap((d) => [d.database_name, d.database_id]),
    ...env.hyperdrive.map((h) => h.id),
    ...env.kv_namespaces.map((k) => k.id),
    ...env.queues.producers.map((q) => q.queue),
    ...env.queues.consumers.flatMap((q) => [q.queue, q.dead_letter_queue ?? ""]).filter(Boolean),
    ...env.workflows.map((w) => w.name),
    ...env.ratelimits.map((r) => r.namespace_id),
  ];
}

describe("step 18: environments", () => {
  it("staging and production share no database, cache, queue, workflow or rate limit", () => {
    const shared = dataHomes(staging).filter((value) => dataHomes(production).includes(value));
    expect(shared).toEqual([]);
  });

  it("each environment has every binding the code uses, with real ids", () => {
    for (const env of [staging, production]) {
      const bindings = [
        ...env.d1_databases.map((d) => d.binding),
        ...env.hyperdrive.map((h) => h.binding),
        ...env.kv_namespaces.map((k) => k.binding),
        ...env.queues.producers.map((q) => q.binding),
        ...env.workflows.map((w) => w.binding),
        ...env.durable_objects.bindings.map((d) => d.name),
        ...env.ratelimits.map((r) => r.name),
        env.ai.binding,
      ].sort();
      expect(bindings).toEqual(
        ["AI", "AUTH_RATE_LIMIT", "DB", "EVENTS", "HYPERDRIVE", "HYPERDRIVE_ENTERPRISE", "MCP_RATE_LIMIT", "ORDER_IMPORTS", "SALES_REPORT", "SETTINGS", "USER_STATE"],
      );
      // A placeholder left in a deployed environment would bind to nothing.
      for (const id of [...env.hyperdrive.map((h) => h.id), ...env.kv_namespaces.map((k) => k.id), ...env.d1_databases.map((d) => d.database_id)]) {
        expect(id, `${env.name} still has a placeholder id`).toMatch(/^[0-9a-f-]{32,36}$/);
      }
    }
  });

  it("the queue consumer can tell each environment's queues apart (src/index.ts routes by name)", () => {
    for (const env of [staging, production]) {
      const events = env.queues.producers.find((q) => q.binding === "EVENTS")?.queue ?? "";
      const imports = env.queues.producers.find((q) => q.binding === "ORDER_IMPORTS")?.queue ?? "";
      expect(events.startsWith("events-")).toBe(true);
      expect(imports.startsWith("events-")).toBe(false);
      for (const c of env.queues.consumers) if (c.dead_letter_queue) expect(c.dead_letter_queue.endsWith("-dlq")).toBe(true);
    }
  });

  it("the top level (dev) uses local-only ids, so a bare `wrangler deploy` cannot reach real data", () => {
    expect(config.d1_databases[0]?.database_id).toBe("local-dev-only");
    expect(config.kv_namespaces[0]?.id).toBe("local-dev-only");
    expect(config.hyperdrive.every((h) => h.id.startsWith("local-dev-only"))).toBe(true);
  });
});
