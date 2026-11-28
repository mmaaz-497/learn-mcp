import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (Miniflare), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`, with a local D1 and KV.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values: a local origin and a throwaway secret.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-only-for-vitest-0123456789abcdef",
          // The committed D1 migrations, applied by test/setup.ts before the tests.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // The first test also starts the local Workers runtime, which can take more
    // than Vitest's default 5 seconds on a slower machine.
    testTimeout: 20_000,
  },
});
