import { build } from "rolldown";
import { sqlPlugin } from "@clickbox/mapper/plugin";
import { join } from "node:path";
import { checkBundle } from "./packaging/boundary.ts";

const entry = process.argv[3] ?? "promise";
const result = await build({
  input: join(import.meta.dirname, entry + ".ts"),
  platform: "node",
  plugins: [sqlPlugin],
  external:
    entry === "consumer"
      ? ["clickbox", "@clickhouse/client", "effect", "@clickbox/effect"]
      : [],
  output: {
    dir: process.argv[2]!,
    entryFileNames: "[name].mjs",
    format: "esm",
  },
});
if (entry === "promise")
  checkBundle(result.output.filter((chunk) => chunk.type === "chunk"));
