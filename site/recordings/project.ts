import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

const cli = join(import.meta.dirname, "../../packages/cli/dist/index.js");
const tsrs = join(import.meta.dirname, "../../node_modules/.bin/tsrs");
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

// A throwaway project inside the site workspace, so that packages resolve.
export class Project {
  readonly root: string;
  private readonly env: NodeJS.ProcessEnv;
  // Without a url, commands cannot reach a database from your environment.
  constructor(name: string, files: Record<string, string>, url?: string) {
    this.env = { ...process.env, NO_COLOR: "1", CLICKBOX_URL: url };
    this.root = join(import.meta.dirname, ".work", name);
    rmSync(this.root, { recursive: true, force: true });
    for (const [path, text] of Object.entries(files)) this.write(path, text);
  }
  write(path: string, text: string) {
    const file = join(this.root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  // Paths are printed in full. Only the part before the project is removed.
  private clean(output: string) {
    return stripVTControlCharacters(output)
      .replaceAll("\r", "")
      .replaceAll(this.root + "/", "")
      .trim();
  }
  clickbox(args: string[], status = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: this.root,
      env: this.env,
      encoding: "utf8",
    });
    const output = this.clean(result.stdout + result.stderr);
    if (result.status !== status)
      throw Error(`clickbox ${args.join(" ")} exited ${result.status}
${output}`);
    return output.split("\n");
  }
  // Starts a command that the scene wants to interrupt.
  start(args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: this.root,
      env: this.env,
      timeout: 60_000,
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    const finished = new Promise<[number | null, string]>((resolve, reject) => {
      child
        .on("error", reject)
        .on("close", (code) => resolve([code, this.clean(output)]));
    });
    return { child, finished };
  }
  // Runs a command in a pseudo-terminal, because the CLI only asks questions
  // there. Returns the question and what is printed after the answer.
  async ask(args: string[], question: RegExp, answer: string) {
    const command = [process.execPath, cli, ...args].map(quote).join(" ");
    const terminal =
      process.platform === "darwin"
        ? `script -q /dev/null ${command}`
        : `script -qec ${quote(command)} /dev/null`;
    // Node's pipes are sockets, which script on macOS refuses. cat isn't one.
    const child = spawn("sh", ["-c", `cat | ${terminal}`], {
      cwd: this.root,
      env: this.env,
      timeout: 60_000,
    });
    let output = "";
    let asked: string | undefined;
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        const match = question.exec(stripVTControlCharacters(output));
        if (asked === undefined && match) {
          asked = match[0];
          output = "";
          child.stdin.end(answer + "\r");
        }
      });
    const status = await new Promise((resolve, reject) => {
      child.on("error", reject).on("close", resolve);
    });
    if (asked === undefined || status !== 0)
      throw Error(`clickbox ${args.join(" ")} exited ${status}\n${output}`);
    // The terminal echoes the answer on the first line.
    return { asked, lines: this.clean(output).split("\n").slice(1) };
  }
  // The TypeScript errors, as an editor shows them.
  problems() {
    const result = spawnSync(
      tsrs,
      ["--noEmit", "--runExternalCode", "--pretty"],
      { cwd: this.root, env: this.env, encoding: "utf8" },
    );
    if (result.error) throw result.error;
    const output = this.clean(result.stdout + result.stderr);
    const found = [
      ...output.matchAll(
        /^(\S+):(\d+):(\d+) - error \S+ (.*)\n\n.*\n[^~]*(~+)/gm,
      ),
    ].map(([, file, line, column, message, marks]) => ({
      file,
      line: Number(line),
      column: Number(column),
      message: message!,
      length: marks!.length,
    }));
    if ((result.status === 0) !== (found.length === 0))
      throw Error("Unexpected compiler output\n" + output);
    return found;
  }
}
