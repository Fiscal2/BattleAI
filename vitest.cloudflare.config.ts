import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/cloudflare/store.test.ts", "tests/cloudflare/*.integration.ts"],
    env: { STORE_MINIFLARE_MODULE: "miniflare" },
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
