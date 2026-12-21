import { prepare, tables, describe, queryInfo, run } from "./engine.js";
import { Parser } from "@clickbox/core/wasm";
import { annotate } from "./ts-preview.js";
import {
  initialBindings,
  previewCode,
  previewTypes,
  readColumn,
} from "./preview-code.js";
import { sample } from "virtual:clickbox-inputs";

export async function snapshot(factory, wasm, parser, sql) {
  await Parser.init({ bytes: parser });
  await prepare(factory, await WebAssembly.compile(wasm));
  const info = queryInfo(await describe(sql));
  const result = await run(sql, initialBindings);
  const { name } = readColumn(sql, info.columns);
  const code =
    previewCode(info, initialBindings, name) + "\n" + previewTypes(info);
  const tokens = annotate({ code, declaration: info.text });
  return { tables, info, result, tokens, sample };
}
