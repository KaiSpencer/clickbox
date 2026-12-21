import { createBuilder } from "vite";
import { prepare } from "./src/build/prepare.ts";
await prepare();
await (await createBuilder()).buildApp();
