import { defineConfig } from "vitest/config";

// Separate from vitest.config.ts, because it needs two servers of its own. Run
// with `nub run test:replicas`.
export default defineConfig({
  test: {
    name: "replicas",
    root: import.meta.dirname,
    include: ["replicas*.test.ts"],
    // Each file starts servers with the same names and ports.
    fileParallelism: false,
    env: { CLICKBOX_URL: "", TZ: "UTC" },
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
