import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { classify, touchesSite } from "./release-diff.mjs";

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

it("runs the site job only when the diff touches what the site reads", ({
  onTestFinished,
}) => {
  const cwd = mkdtempSync(join(tmpdir(), "clickbox-site-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = () =>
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
  writeFileSync(join(cwd, "README.md"), "Clickbox\n");
  git("add", "-A");
  commit();
  const base = git("rev-parse", "HEAD");
  let edits = 0;
  const change = (path) => {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), "edit " + ++edits + "\n");
    git("add", "-A");
    commit();
    return touchesSite("HEAD^", cwd);
  };
  expect(change("docs/contributing/releasing.md")).toBe(false);
  expect(change("docs/assets/logo.svg")).toBe(false);
  expect(change("editors/vscode/src/extension.ts")).toBe(false);
  expect(change(".github/workflows/release.yml")).toBe(false);
  expect(change(".changeset/fast-sql.md")).toBe(false);
  expect(touchesSite(base, cwd)).toBe(false);
  expect(change("site/playground.js")).toBe(true);
  expect(change("site/package-lock.json")).toBe(true);
  expect(change("packages/core/src/lexer.ts")).toBe(true);
  expect(change("scripts/build-tools.mjs")).toBe(true);
  expect(change("e2e/queries/get_events.sql")).toBe(true);
  expect(change("tsconfig.json")).toBe(true);
  expect(change("docs/clients.md")).toBe(true);
  expect(change("docs/getting-started.md")).toBe(true);
  expect(change("package.json")).toBe(true);
  expect(change("pnpm-lock.yaml")).toBe(true);
  expect(change(".github/workflows/ci.yml")).toBe(true);
  expect(change("scripts/release-diff.mjs")).toBe(true);
  // Directory entries do not match lookalike names.
  expect(change("sitemap.xml")).toBe(false);
  expect(change("docs/clients.md.bak")).toBe(false);
  // Renaming a file out of a site path still counts.
  git("mv", "site/playground.js", "playground.js");
  commit();
  expect(touchesSite("HEAD^", cwd)).toBe(true);
});
