import { workers } from "./tests/perf/workers.ts";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    experimental: {
      openTelemetry: {
        enabled: Boolean(process.env.CLICKBOX_TRACE_DIR),
        sdkPath: "./tests/perf/otel.ts",
      },
    },
    projects: [
      {
        test: {
          name: "unit",
          include: [
            "packages/*/src/**/*.test.ts",
            "packages/clickbox/effect/*.test.ts",
            "scripts/*.test.mjs",
            "tests/perf/*.test.ts",
          ],
        },
      },
      {
        test: {
          name: "integration",
          env: { CLICKBOX_URL: "", TZ: "UTC" },
          include: [
            "packages/*/test/**/*.integration.test.ts",
            "tests/integration/**/*.integration.test.ts",
          ],
          pool: "forks",
          maxWorkers: workers,
          sequence: { groupOrder: 1 },
          testTimeout: 20000,
        },
      },
      {
        test: {
          name: "e2e",
          env: { CLICKBOX_URL: "", TZ: "UTC" },
          include: ["e2e/**/*.e2e.test.ts"],
          pool: "forks",
          maxWorkers: workers,
          globalSetup: "./e2e/setup.ts",
          sequence: { groupOrder: 2 },
          testTimeout: 60000,
          hookTimeout: 120000,
        },
      },
    ],
  },
});
