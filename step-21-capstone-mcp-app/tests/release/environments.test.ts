import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Staging and production must never share anything that holds data. If both
 * pointed at the same D1, KV or Hyperdrive, a test company signed up on staging
 * would sit in production's auth database. Wrangler accepts such a config
 * without a word, so this reads wrangler.jsonc on every push, before any deploy.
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
  d1_databases: { binding: string; database_id: string }[];
  hyperdrive: { binding: string; id: string }[];
  kv_namespaces: { binding: string; id: string }[];
  ratelimits: { name: string; namespace_id: string }[];
  durable_objects: { bindings: { name: string }[] };
  vars: { BETTER_AUTH_URL: string };
}

const config = JSON.parse(stripJsonComments(readFileSync("./wrangler.jsonc", "utf8"))) as EnvConfig & {
  env: { staging: EnvConfig; production: EnvConfig };
};
const { staging, production } = config.env;
const ids = (e: EnvConfig) => [...e.d1_databases.map((d) => d.database_id), ...e.hyperdrive.map((h) => h.id), ...e.kv_namespaces.map((k) => k.id)];

describe("environments", () => {
  it("each deployed environment has every binding, with real ids", () => {
    for (const e of [staging, production]) {
      const bindings = [
        ...e.d1_databases.map((d) => d.binding),
        ...e.hyperdrive.map((h) => h.binding),
        ...e.kv_namespaces.map((k) => k.binding),
        ...e.durable_objects.bindings.map((d) => d.name),
        ...e.ratelimits.map((r) => r.name),
      ].sort();
      expect(bindings).toEqual(["AUTH_RATE_LIMIT", "DB", "HYPERDRIVE", "MCP_RATE_LIMIT", "SETTINGS", "USAGE_METER", "USER_STATE"]);
      for (const id of ids(e)) expect(id, `${e.name} still has a placeholder id`).toMatch(/^[0-9a-f-]{32,36}$/);
    }
  });

  it("staging and production share no data store, rate-limit namespace or URL", () => {
    const shared = ids(staging).filter((id) => ids(production).includes(id));
    expect(shared).toEqual([]);
    const limits = (e: EnvConfig) => e.ratelimits.map((r) => r.namespace_id);
    expect(limits(staging).filter((n) => limits(production).includes(n))).toEqual([]);
    expect(staging.vars.BETTER_AUTH_URL).not.toBe(production.vars.BETTER_AUTH_URL);
  });

  it("the top level (dev) uses local-only ids, so a bare `wrangler deploy` cannot reach real data", () => {
    expect(config.d1_databases[0]?.database_id).toBe("local-dev-only");
    expect(config.kv_namespaces[0]?.id).toBe("local-dev-only");
    expect(config.hyperdrive.every((h) => h.id.startsWith("local-dev-only"))).toBe(true);
  });
});
