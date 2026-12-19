import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const mapper = { package: "@clickbox/cli", extensions: [".sql"] };
const globs = ["queries/**/*.sql", "commands/**/*.sql"];
const manual =
  "Configure contentMappers manually with " +
  JSON.stringify(mapper) +
  " and include your application SQL files.";

export function configure(source: string) {
  const errors: ParseError[] = [];
  const config = parse(source, errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !config ||
    typeof config !== "object" ||
    Array.isArray(config)
  )
    throw Error("Invalid tsconfig.json");
  const entries =
    config.contentMappers === undefined ? [] : config.contentMappers;
  if (!Array.isArray(entries)) throw Error(manual);
  const matching = entries.filter(
    (item) =>
      item?.package === mapper.package || item?.extensions?.includes?.(".sql"),
  );
  if (
    matching.length === 1 &&
    matching[0].package === mapper.package &&
    Array.isArray(matching[0].extensions) &&
    matching[0].extensions.includes(".sql")
  )
    return source;
  if (
    matching.length ||
    config.extends ||
    config.references ||
    config.files ||
    config.exclude ||
    ("include" in config && !Array.isArray(config.include))
  )
    throw Error(manual);
  const edit = (path: (string | number)[], value: unknown) => {
    source = applyEdits(
      source,
      modify(source, path, value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    );
  };
  if (config.contentMappers) edit(["contentMappers", -1], mapper);
  else edit(["contentMappers"], [mapper]);
  // Preserve implicit **/* and never broaden an existing explicit include.
  return source;
}

export function init(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { "dry-run": { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) {
    console.log("Usage: clickbox init [--dry-run]");
    return;
  }
  let root = process.cwd();
  while (
    !existsSync(join(root, "package.json")) &&
    !existsSync(join(root, "tsconfig.json"))
  ) {
    if (dirname(root) === root) {
      root = process.cwd();
      break;
    }
    root = dirname(root);
  }
  const file = join(root, "tsconfig.json");
  const source = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const next =
    source === undefined
      ? JSON.stringify(
          {
            compilerOptions: {
              module: "Preserve",
              target: "ESNext",
              strict: true,
              types: ["node"],
              noEmit: true,
              allowImportingTsExtensions: true,
            },
            contentMappers: [mapper],
            include: ["**/*.ts", ...globs],
          },
          null,
          2,
        ) + "\n"
      : configure(source);
  if (source === next) console.log("Already configured", file);
  else if (values["dry-run"]) console.log("Preview", file, "\n" + next);
  else {
    writeFileSync(file, next, { flag: source === undefined ? "wx" : "w" });
    console.log("Configured", file);
  }
  console.log(
    "Install clickbox and @clickhouse/client, then add @clickbox/cli, tsrs and @types/node as dev dependencies. Check that include covers " +
      globs.join(" and ") +
      ". In trusted projects run npx tsrs --noEmit --runExternalCode.",
  );
}
