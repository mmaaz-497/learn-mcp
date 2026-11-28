import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (Miniflare), using the same
// wrangler.jsonc as `npm run dev` and `npm run deploy`.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first test also starts the local Workers runtime, which can take more
  // than Vitest's default 5 seconds on a slower machine.
  test: { testTimeout: 20_000 },
});
