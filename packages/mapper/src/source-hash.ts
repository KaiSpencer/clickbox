import { createHash } from "node:crypto";

// Names a .sql file in query IDs without exposing its path. Git may check the
// same file out with either line ending.
export const sourceHash = (sql: string) =>
  createHash("sha256")
    .update(sql.replaceAll("\r\n", "\n"))
    .digest("hex")
    .slice(0, 16);
