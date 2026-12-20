import { prepare, tables, describe, queryInfo, run } from "./engine.js";
import { impact, load } from "./impact.js";
import { typeChecker } from "./typescript.js";
import { Parser } from "../packages/core/src/wasm.ts";
import { annotate } from "./ts-preview.js";
import { initialBindings, previewCode, previewTypes } from "./preview-code.js";
import { lib, query, sample, scenarios } from "./dist/worker-input.js";

export async function snapshot(factory, wasm, parser, sql) {
  await Parser.init({ bytes: parser });
  await prepare(factory, await WebAssembly.compile(wasm));
  const info = queryInfo(await describe(sql));
  const result = await run(sql, initialBindings);
  const code = previewCode(info, initialBindings) + "\n" + previewTypes(info);
  const tokens = annotate({ code, declaration: info.text });
  load(sample);
  // A cold deep link renders the baseline impact before the engine is ready.
  const baseline = await impact({}, typeChecker(lib, query).callers);
  return { tables, info, result, tokens, sample, scenarios, impact: baseline };
}
