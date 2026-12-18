import { registerHooks } from "node:module";
import { sqlModule } from "./sql-module.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".sql")) {
      return nextLoad(url, context);
    }
    return {
      format: "module",
      shortCircuit: true,
      source: sqlModule(new URL(url)),
    };
  },
});
