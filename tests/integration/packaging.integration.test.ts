import { expect, it } from "vitest";
import { checkBundle, checkRuntime } from "../../e2e/packaging/boundary.ts";

it.each([
  "node_modules/client/node_modules/effect/dist/Effect.js",
  "node_modules/@effect/platform-node/dist/index.js",
  "node_modules/@clickbox/mapper/dist/server.js",
  'export type Failure = import("effect/Cause").Cause<unknown>',
  "import type { ClickHouse } from '@clickbox/effect'",
  '/// <reference types="effect" />',
])("rejects Promise leakage in %s", (value) => {
  expect(() => checkRuntime(value, "fixture")).toThrow(
    "Unexpected Promise dependency",
  );
});

it("checks lazy chunks and external imports even when no Effect code was bundled", () => {
  const entry = {
    fileName: "app.mjs",
    moduleIds: ["app.ts"],
    imports: ["node:fs"],
    dynamicImports: ["lazy.mjs"],
  };
  const lazy = {
    fileName: "lazy.mjs",
    moduleIds: ["clickbox/src/sql.js"],
    imports: [],
    dynamicImports: [],
  };
  checkBundle([entry, lazy]);
  expect(() =>
    checkBundle([entry, { ...lazy, imports: ["effect/Effect"] }]),
  ).toThrow("Unexpected external import");
  expect(() =>
    checkBundle([entry, { ...lazy, dynamicImports: ["@clickbox/mapper"] }]),
  ).toThrow("Unexpected external import");
});
