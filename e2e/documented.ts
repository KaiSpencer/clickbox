import { readFileSync } from "node:fs";

const page = readFileSync(
  new URL("../docs/native-sql.md", import.meta.url),
  "utf8",
);
// Run the documented SQL itself, so the page cannot recommend a slow form.
export function documented(heading: string) {
  const sql = page
    .split("\n" + heading + "\n")[1]
    ?.match(/```sql(?: Run)?\n(.*?)```/s);
  if (!sql?.[1]) throw Error("Missing SQL under " + heading);
  return sql[1];
}
