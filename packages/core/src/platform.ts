import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Layer from "effect/Layer";

// Migration discovery needs only filesystem and path operations.
export const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer);
export type Platform = Layer.Success<typeof platform>;

import * as Effect from "effect/Effect";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";

export const importConfig = (file: string) =>
  Effect.tryPromise(() =>
    import(pathToFileURL(file).href).then((mod): unknown => mod.default),
  );

export const question = (message: string) =>
  Effect.tryPromise((signal) => {
    const prompt = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    return prompt.question(message, { signal }).finally(() => prompt.close());
  });
