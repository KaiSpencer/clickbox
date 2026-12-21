// What `clickbox migrate generate <name>` prints for a worker response. The
// parity tests compare this with the real CLI for every scenario.
const optionNames = {
  "--no-rename": "noRename",
  "--allow-rewrite": "rewrite",
  "--allow-destructive": "destructive",
};
// The planner options for a list of CLI flags such as "--rename a.b=c".
export function planOptions(flags) {
  const options = { preview: false };
  for (const flag of flags) {
    const [name, value] = flag.split(" ");
    if (name === "--rename") (options.rename ??= []).push(value);
    else options[optionNames[name]] = true;
  }
  return options;
}
export const command = (name, flags) =>
  ["npx clickbox migrate generate", name, ...flags].join(" ");
export function output(response, name, now = new Date()) {
  const { plan } = response;
  const error = response.refused ?? plan?.error ?? response.error;
  if (error) return { error, next: nextFlags(error, plan) };
  if (!plan.sql.length) return { text: "No schema changes" };
  const path =
    "migrations/" +
    now.toISOString().replace(/\D/g, "").slice(0, 14) +
    "_" +
    name +
    "/migration.sql";
  return {
    text: [...plan.risks, ...plan.sql, "Created /app/" + path].join("\n"),
    path,
    sql: plan.sql.join("\n\n") + "\n",
  };
}
// The flags the CLI asks for before it will continue.
function nextFlags(error, plan) {
  if (/: Possible rename\./.test(error))
    return plan.renames.flatMap(({ column, candidates }) => [
      ...candidates.map((to) => "--rename " + column + "=" + to),
      "--no-rename",
    ]);
  const flag = /pass (--allow-(?:rewrite|destructive))\.$/.exec(error)?.[1];
  return flag ? [flag] : [];
}
