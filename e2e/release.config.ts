import { defineConfig } from "vitest/config";

// Separate from vitest.config.ts because it depends on what npm serves today.
// The release workflow runs it before staging. Run with `nub run test:release`.
export default defineConfig({
  test: {
    name: "release",
    root: import.meta.dirname,
    include: ["release-upgrade.test.ts"],
    globalSetup: "./setup.ts",
    env: { CLICKBOX_URL: "", TZ: "UTC" },
    testTimeout: 300_000,
  },
});
