// No dependencies: the executable reads this before it loads a command.
export const projectCommands = ["migrate", "schema", "backfill", "rebuild"];

// `schema diff` and `backfill run` share one parser with `migrate`.
export const projectArgs = ([command, ...args]: readonly string[]) =>
  command === "migrate"
    ? args
    : [command + "-" + (args.shift() ?? ""), ...args];
