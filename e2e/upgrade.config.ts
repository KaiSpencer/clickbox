import { defineConfig } from "vitest/config";

// Separate from vitest.config.ts so neither `nub run test` nor the E2E
// project restarts a server. Run with `nub run test:upgrade`.
export default defineConfig({
  test: {
    name: "upgrade",
    root: import.meta.dirname,
    include: ["server-upgrade.test.ts"],
    env: { CLICKBOX_URL: "", TZ: "UTC" },
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
