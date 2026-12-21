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
  if (error)
    return { error, ask: question(error, plan), next: nextFlags(error, plan) };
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
    checked: response.checked,
    sql: plan.sql.join("\n\n") + "\n",
  };
}
// A person at a terminal gets a question before the error. An empty answer
// cancels and prints the error. In CI the CLI prints the error at once.
function question(error, plan) {
  if (!/: Possible rename\./.test(error)) return;
  const { column, candidates } = plan.renames.at(-1);
  return {
    column,
    candidates,
    text:
      "Rename " +
      column +
      " to which column? [" +
      candidates.join(", ") +
      "] Enter to cancel: ",
  };
}
// Run after a migration, this shows the saved SQL that it breaks.
export const check = "npx clickbox check";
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
