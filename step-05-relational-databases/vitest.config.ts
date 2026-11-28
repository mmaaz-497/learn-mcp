import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Reads one value out of .dev.vars, so the Neon connection string reaches the
 * tests without ever being written into a committed file. Tests that need the
 * database skip themselves when it is missing.
 */
function fromDevVars(name: string): string {
  if (process.env[name]) return process.env[name];
  try {
    const devVars = readFileSync("./.dev.vars", "utf8");
    for (const line of devVars.split("\n")) {
      const match = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`).exec(line);
      if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    // .dev.vars is optional.
  }
  return "";
}

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-only-for-vitest-0123456789abcdef",
          // The real Neon branch. The database tests only write to two test
          // companies of their own and clean up after themselves.
          DATABASE_URL: fromDevVars("DATABASE_URL"),
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // The first test starts the local Workers runtime, and the Neon tests make
    // real network calls, so the default 5 seconds is not enough.
    testTimeout: 30_000,
  },
});
