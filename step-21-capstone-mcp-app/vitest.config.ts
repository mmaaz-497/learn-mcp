import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Two kinds of test:
 * - config   reads wrangler.jsonc (staging and production never share a store). Plain Node, no secrets: CI runs it.
 * - worker   tools called through the real MCP handler inside the Workers runtime, reaching the Neon `dev`
 *            branch through the Hyperdrive binding as the connector role, exactly as production does.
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
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: "./wrangler.jsonc" },
            // No remote bindings: the proxy needs a Cloudflare login, which CI does not have.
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
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
              },
            },
          })),
        ],
        test: {
          name: "worker",
          include: ["tests/tenancy/**/*.test.ts", "tests/security/**/*.test.ts", "tests/billing/**/*.test.ts"],
          setupFiles: ["./test/worker/setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
