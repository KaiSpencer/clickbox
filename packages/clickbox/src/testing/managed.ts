import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
function cli(directory: string) {
  try {
    const register = createRequire(resolve(directory, "package.json")).resolve(
      "clickbox-cli/register",
      { paths: [process.cwd(), directory] },
    );
    return join(dirname(register), "index.js");
  } catch (cause) {
    throw Error(
      "Install clickbox-cli in the test project to use migrations and backfills.",
      { cause },
    );
  }
}

// Give the real CLI a private, immutable snapshot. Reveal whole migration
// directories in order so the journal always sees the original checksums.
export async function project(directory: string, url: string, journal: string) {
  const bin = cli(directory);
  const source = resolve(directory);

  const cwd = await mkdtemp(join(tmpdir(), "clickbox-test-"));
  const close = () => rm(cwd, { recursive: true, force: true });
  try {
    await writeFile(
      join(cwd, "clickbox.config.ts"),
      'export default {journal: "' + journal + '.migrations"}',
    );
    const root = join(cwd, "migrations");
    await cp(source, join(cwd, "history"), { recursive: true });
    const entries = await readdir(join(cwd, "history"));
    if (!entries.includes(".clickbox.json"))
      throw Error(
        "Expected a managed migration project with .clickbox.json in " + source,
      );
    const names = entries
      .filter((name) => !name.startsWith(".") && name !== "README.md")
      .sort();
    await cp(
      join(cwd, "history", ".clickbox.json"),
      join(root, ".clickbox.json"),
    );
    const siblings = await readdir(dirname(source));
    for (const sibling of ["external", "backfills"]) {
      const path = join(source, "..", sibling);
      if (siblings.includes(sibling))
        await cp(path, join(cwd, sibling), { recursive: true });
    }
    async function run(args: string[], signal?: AbortSignal) {
      let stdout: string;
      try {
        ({ stdout } = await exec(process.execPath, [bin, ...args, "--json"], {
          cwd,
          env: { ...process.env, CLICKBOX_URL: url },
          signal,
          maxBuffer: 16 * 1024 * 1024,
        }));
      } catch (cause) {
        signal?.throwIfAborted();
        const output = (cause as { stdout?: string }).stdout;
        throw Error(
          "clickbox " +
            args.slice(0, 2).join(" ") +
            " failed: " +
            (output || String(cause)),
          { cause },
        );
      }
      return JSON.parse(stdout);
    }
    let visible = 0;
    return {
      close,
      async migrate(through?: string, signal?: AbortSignal) {
        const end =
          through === undefined ? names.length : names.indexOf(through) + 1;
        if (through !== undefined && !end)
          throw Error("Unknown migration " + through);
        if (end < visible)
          throw Error("Cannot move migration history backwards");
        for (const name of names.slice(visible, end)) {
          await rename(join(cwd, "history", name), join(root, name));
          visible++;
        }
        const { confirmation } = await run(["migrate", "plan"], signal);
        await run(
          [
            "migrate",
            "apply",
            ...(confirmation ? ["--confirm", confirmation] : []),
          ],
          signal,
        );
      },
      async backfill(name: string, signal?: AbortSignal) {
        const { state } = await run(
          ["backfill", "run", name, "--ingestion-paused"],
          signal,
        );
        if (state !== "verified")
          throw Error("Backfill " + name + " ended in state " + state);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
