import { build } from "rolldown";
import { sqlPlugin } from "@clickbox/mapper/plugin";
import assert from "node:assert/strict";
import { join } from "node:path";

const result = await build({
  input: join(import.meta.dirname, "promise.ts"),
  platform: "node",
  plugins: [sqlPlugin],
  output: { file: join(process.argv[2]!, "promise.mjs"), format: "esm" },
});
const forbidden = result.output
  .flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds : []))
  .filter((file) =>
    /(^|\/)(effect|@effect|effect@[^/]+|chdb|@chdb|@clickhouse\/(?:lexer|wasm-parser))(\/|$)/.test(
      file.replaceAll("\\", "/"),
    ),
  );
assert.deepEqual(
  forbidden,
  [],
  "Promise bundle must exclude Effect and analysis dependencies",
);
