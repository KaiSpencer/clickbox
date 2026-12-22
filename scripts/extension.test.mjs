import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  checkCli,
  checkReviewer,
  isListed,
  plainChangelog,
  publish,
  sha256,
} from "./extension.ts";

const reply =
  (body, status = 200) =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

it("removes commit hashes and bump headings from the changelog", () => {
  const old = "## 0.2.0\n\n- Notes under filters.\n- A setting.\n";
  expect(
    plainChangelog(
      "# Changelog\n\n## 0.3.0\n\n### Minor Changes\n\n- 0dfcfc8: Add a thing.\n\n  It has a second paragraph.\n\n- 1dfcfc8: Add another.\n\n### Patch Changes\n\n- 2dfcfc8: Fix hover.\n\n" +
        old,
    ),
  ).toBe(
    "# Changelog\n\n## 0.3.0\n\n- Add a thing.\n\n  It has a second paragraph.\n\n- Add another.\n- Fix hover.\n\n" +
      old,
  );
  expect(plainChangelog(old)).toBe(old);
});

it("requires an environment with a reviewer", async () => {
  const check = (body, status) =>
    checkReviewer("owner/repo", "token", reply(body, status));
  const rule = { type: "required_reviewers", reviewers: [{ type: "User" }] };
  const rules = [{ type: "branch_policy" }, rule];
  await check({ protection_rules: rules, can_admins_bypass: false });
  for (const bypass of [true, undefined])
    await expect(
      check({ protection_rules: rules, can_admins_bypass: bypass }),
    ).rejects.toThrow("Administrators can bypass");
  await expect(check({}, 404)).rejects.toThrow("There is no");
  await expect(check({}, 403)).rejects.toThrow("HTTP 403");
  for (const missing of [
    undefined,
    [],
    [{ type: "branch_policy" }],
    [{ type: "required_reviewers", reviewers: [] }],
  ])
    await expect(
      check({ protection_rules: missing, can_admins_bypass: false }),
    ).rejects.toThrow("no required reviewer");
});

it("reads the listed versions and refuses to go back", async () => {
  const listed = (version, ...versions) =>
    isListed(
      version,
      reply({
        results: [
          { extensions: [{ versions: versions.map((v) => ({ version: v })) }] },
        ],
      }),
    );
  expect(await listed("0.3.0", "0.2.0", "0.1.0")).toBe(false);
  expect(await listed("0.10.0", "0.9.0")).toBe(false);
  expect(await listed("0.2.0", "0.3.0", "0.2.0")).toBe(true);
  await expect(listed("0.9.0", "0.10.0")).rejects.toThrow("newer version");
  await expect(
    isListed("0.3.0", reply({ results: [{ extensions: [] }] })),
  ).rejects.toThrow("did not return");
  await expect(isListed("0.3.0", reply({}, 500))).rejects.toThrow("HTTP 500");
});

it("needs the matching CLI on npm", async () => {
  await checkCli("0.9.0", reply({}));
  await expect(checkCli("0.9.0", reply({}, 404))).rejects.toThrow(
    "Publish clickbox-cli 0.9.0 first",
  );
  await expect(checkCli("0.9.0", reply({}, 503))).rejects.toThrow("HTTP 503");
});

it("uploads the tested file once and reports what it knows", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "clickbox-vsix-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "extension.vsix");
  writeFileSync(file, "tested");
  const attempt = async (
    result,
    answers = [false, true],
    hash = sha256(file),
  ) => {
    let uploads = 0;
    let polls = 0;
    const outcome = await publish(file, hash, "0.3.0", {
      upload: () => {
        uploads++;
        return result;
      },
      listed: async () => {
        const answer = answers[Math.min(polls++, answers.length - 1)];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      sleep: async () => {},
    }).then(
      () => "live",
      (error) => error.message,
    );
    return { outcome, uploads };
  };
  const started = "Publishing 'clickbox.clickbox-sql v0.3.0'...\n";
  const done = { status: 0, log: started };
  expect(await attempt(done)).toEqual({ outcome: "live", uploads: 1 });
  expect(await attempt(done, [Error("HTTP 500"), true])).toEqual({
    outcome: "live",
    uploads: 1,
  });
  const slow = await attempt(done, [false]);
  expect(slow.outcome).toMatch(/^Uploaded .*Do not upload it again/);
  expect(slow.uploads).toBe(1);
  expect((await attempt(done, [Error("HTTP 500")])).outcome).toMatch(
    "could not confirm",
  );

  for (const hash of [undefined, "", "0".repeat(64)]) {
    const refused = await publish(file, hash ?? "", "0.3.0", {
      upload: () => expect.unreachable(),
    }).catch((error) => error.message);
    expect(refused).toMatch("not the tested file");
  }
  const exists = {
    status: 1,
    log: started + "clickbox.clickbox-sql v0.3.0 already exists.",
  };
  expect((await attempt(exists)).outcome).toBe("live");
  expect((await attempt(exists, [false])).outcome).toMatch("already uploaded");
  expect(
    (
      await attempt({
        status: 1,
        log: "Marketplace OIDC token exchange failed",
      })
    ).outcome,
  ).toMatch("Could not sign in");
  for (const result of [
    { status: 1, log: started + "socket hang up" },
    // Timed out or killed, so its output may be incomplete.
    { status: null, log: "" },
  ]) {
    const unknown = await attempt(result);
    expect(unknown.outcome).toMatch("outcome is unknown");
    expect(unknown.uploads).toBe(1);
  }
});
