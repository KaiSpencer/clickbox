import { Effect } from "effect";
import { build } from "vite";
import { generate } from "./src/build/pages.ts";
await Effect.runPromise(generate);
await build();
