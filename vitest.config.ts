import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Each test file starts its own in-process Postgres, which takes a moment.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
