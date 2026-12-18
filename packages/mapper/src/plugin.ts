import type { Plugin } from "rolldown";
import { sqlModule } from "./sql-module.ts";

export const sqlPlugin: Plugin = {
  name: "clickbox",
  load(id) {
    if (id.endsWith(".sql")) return sqlModule(id);
  },
};
