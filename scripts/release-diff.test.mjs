import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { classify } from "./release-diff.mjs";

it("selects lightweight CI only for release notes or a coordinated version diff", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "clickbox-diff-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "--no-gpg-sign",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  const update = (pkg, version, extra = {}) => {
    const dir = "packages/" + pkg;
    mkdirSync(join(cwd, dir), { recursive: true });
    write(dir + "/CHANGELOG.md", "## " + version + "\n");
    write(
      dir + "/package.json",
      JSON.stringify({ name: pkg, version, ...extra }, null, 2),
    );
  };
  for (const pkg of ["cli", "clickbox"]) update(pkg, "0.1.0");
  const base = commit();
  mkdirSync(join(cwd, ".changeset"));
  const note = ".changeset/fast-sql.md";
  write(note, '---\n"clickbox": patch\n---\n\nFaster SQL.\n');
  const notes = commit();
  expect(classify(base, cwd)).toBe("notes");
  rmSync(join(cwd, note));
  update("clickbox", "0.1.1");
  commit();
  expect(classify(notes, cwd)).toBe("full");
  update("cli", "0.1.2");
  commit();
  expect(classify(notes, cwd)).toBe("full");
  update("cli", "0.1.1");
  commit();
  expect(classify(notes, cwd)).toBe("version");
  expect(classify(base, cwd)).toBe("full");
  update("cli", "0.1.1", { scripts: { prepare: "changed" } });
  commit();
  expect(classify(notes, cwd)).toBe("full");
  update("cli", "0.1.1");
  write("extra.ts", "export {}");
  commit();
  expect(classify(notes, cwd)).toBe("full");
});
