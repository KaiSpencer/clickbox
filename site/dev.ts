import { Effect } from "effect";
import { createServer } from "vite";
import { generate } from "./src/build/pages.ts";
await Effect.runPromise(generate);
const server = await createServer();
await server.listen();
server.printUrls();
