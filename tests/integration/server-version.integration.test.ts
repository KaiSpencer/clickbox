import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { capture } from "./process.ts";
import { versionServer } from "./version-server.ts";

it.live.each(["25.1.1.1", "99.1.1.1-cloud", "custom", ""])(
  "migration status warns once and keeps JSON clean for version %s",
  (version) =>
    Effect.gen(function* () {
      const server = yield* versionServer(version);
      const { status, stdout, stderr } = yield* capture(
        process.execPath,
        [
          "packages/cli/dist/index.js",
          "migrate",
          "status",
          "e2e/migrations",
          "--json",
        ],
        process.cwd(),
        { CLICKBOX_URL: server.url },
      );
      expect(status).toBe(0);
      expect(JSON.parse(stdout)).toBeDefined();
      expect(stderr).toContain("Continuing");
      expect(server.probes()).toBe(1);
    }).pipe(Effect.provide(NodeServices.layer)),
);
