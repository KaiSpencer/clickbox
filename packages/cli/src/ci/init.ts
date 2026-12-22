import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { workflow as benchWorkflow } from "../bench/init.ts";
import { display, InputError, type project } from "../discovery.ts";
import { repository } from "../git.ts";

const workflow = (directory: string, options: string, benchmarks: boolean) => {
  const report = "clickbox-bench.html";
  return `name: Clickbox
on: pull_request
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: clickbox-\${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  report:
    runs-on: ubuntu-latest${
      directory
        ? `
    defaults:
      run:
        working-directory: ${JSON.stringify(directory)}`
        : ""
    }
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci
      - run: npx clickbox ci${options}${benchmarks ? " --html " + report : ""}
        env:
          GITHUB_TOKEN: \${{ github.event.pull_request.head.repo.full_name == github.repository && github.token || '' }}
${
  benchmarks
    ? `      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: clickbox-bench
          path: ${JSON.stringify((directory ? directory + "/" : "") + report)}
          if-no-files-found: ignore
`
    : ""
}`;
};

/** Writes the GitHub workflow, and retires the one of `bench init --github`. */
export function init(target: ReturnType<typeof project>, benchmarks: boolean) {
  const { root, config } = target;
  let top;
  try {
    top = repository(root);
  } catch {
    throw new InputError("Expected a Git repository at " + root + ".");
  }
  const directory = relative(top, root).split(sep).join("/");
  const name = config && basename(config);
  // These end up in a workflow and a shell command.
  const plain = (text: string) => /^[\w./ @+-]*$/.test(text);
  if (!plain(directory) || (name && !/^[\w.-]+$/.test(name)))
    throw new InputError(
      "Cannot write a workflow for " +
        root +
        ". Use only letters, digits, spaces and ./_@+- in its path.",
    );
  const show = (file: string) => display(process.cwd(), file);
  const file = join(top, ".github", "workflows", "clickbox.yml");
  const options = name && name !== "tsconfig.json" ? " -p " + name : "";
  const text = workflow(directory, options, benchmarks);
  // Only this text is known to run the benchmarks of this project.
  let ours = true;
  if (existsSync(file)) {
    ours = lstatSync(file).isFile() && readFileSync(file, "utf8") === text;
    console.log(
      "Keeping " +
        show(file) +
        (ours ? "" : ". Check that it runs npx clickbox ci" + options + "."),
    );
  } else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: "wx" });
    console.log("Created " + show(file));
  }
  for (const parent of new Set([top, root])) {
    const old = join(parent, ".github", "workflows", "clickbox-bench.yml");
    if (!existsSync(old)) continue;
    if (
      ours &&
      lstatSync(old).isFile() &&
      readFileSync(old, "utf8") === benchWorkflow
    ) {
      unlinkSync(old);
      console.log("Removed " + show(old) + ", because clickbox ci replaces it");
    } else
      console.log(
        "Remove the clickbox bench step from " +
          show(old) +
          " once clickbox ci runs the benchmarks.",
      );
  }
  if (
    !existsSync(join(root, "package-lock.json")) &&
    !existsSync(join(top, "package-lock.json"))
  )
    console.log(
      "The workflow installs with npm ci. Change that step if you use another package manager.",
    );
}
