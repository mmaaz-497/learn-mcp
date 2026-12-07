import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Two kinds of test, so each runs where it belongs.
 *
 * - `test/node/**`  the database itself: row-level security, the connector
 *   role's privileges, and the deliberately planted bugs. These talk to Neon
 *   over an ordinary Postgres connection from Node, which is also the only way
 *   to connect as the OWNER role (the Workers runtime cannot open a direct TLS
 *   Postgres socket to Neon; in production it never needs to, because it goes
 *   through Hyperdrive).
 *
 * - `test/worker/**`  the server: tools called through the MCP handler inside
 *   the real Workers runtime, reaching Neon through the Hyperdrive binding as
 *   the connector role, exactly as production does.
 */

/** Reads one value from .dev.vars, so connection strings stay out of git. */
function fromDevVars(name: string): string {
  if (process.env[name]) return process.env[name];
  try {
    const devVars = readFileSync("./.dev.vars", "utf8");
    for (const line of devVars.split("\n")) {
      const match = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`).exec(line);
      if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    // .dev.vars is optional; the database tests skip themselves without it.
  }
  return "";
}

// The local stand-in for Hyperdrive. The test runner looks for this exact
// environment variable, so it is set here from .dev.vars rather than written
// into wrangler.jsonc, where it would be committed.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = fromDevVars(
  "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
);
// Step 07: the enterprise company's dedicated database.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = fromDevVars(
  "WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
);

export default defineConfig({
  test: {
    projects: [
      {
        // Step 18: checks wrangler.jsonc itself (no database, no Worker), so it
        // runs in plain Node and needs no secrets.
        test: {
          name: "config",
          include: ["tests/release/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "database",
          include: ["test/node/**/*.test.ts"],
          environment: "node",
          // One file at a time. They share one database, and planted-bugs
          // switches a policy off for a moment; run in parallel, it would make
          // the data matrix fail for a reason that is not a real leak.
          fileParallelism: false,
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
      {
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            // Step 17: no remote proxy for the AI binding. The tests never call
            // the model (EMBEDDINGS=test below), and the proxy needs a Cloudflare
            // login, which CI does not have: with it on, CI failed before the
            // first test with "set a CLOUDFLARE_API_TOKEN".
            remoteBindings: false,
            miniflare: {
              bindings: {
                BETTER_AUTH_URL: "http://localhost:8787",
                BETTER_AUTH_SECRET: "test-secret-only-for-vitest-0123456789abcdef",
                // Step 16: the confirmation key, a fixed test value.
                CONFIRM_SECRET: "test-confirm-secret-only-for-vitest-0123456789",
                // Step 20: the webhook's signing secret, a fixed test value. No
                // Stripe key: the tests never call Stripe.
                STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_vitest",
                // Step 08: the deterministic embedder, so the tests need no
                // network, no Workers AI allowance and give the same vectors
                // every run. src/embed.ts reads this.
                EMBEDDINGS: "test",
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
              },
            },
          })),
        ],
        test: {
          name: "worker",
          // tests/tenancy/ is step 07's cross-tenant suite; it needs the same
          // Workers runtime and test D1 database as the server tests.
          include: ["test/worker/**/*.test.ts", "tests/tenancy/**/*.test.ts", "tests/security/**/*.test.ts", "tests/observability/**/*.test.ts", "tests/billing/**/*.test.ts"],
          setupFiles: ["./test/worker/setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
