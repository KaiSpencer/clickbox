// Release steps for the VS Code extension. Used by .github/workflows/release.yml.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { manifest, root } from "./packages.ts";

export const environment = "vscode-marketplace";
const id = "clickbox.clickbox-sql";
const source = join(root, "editors/vscode");
const manage =
  "https://marketplace.visualstudio.com/manage/publishers/clickbox";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Upload = (file: string) => { status: number | null; log: string };

const get = (url: string, init?: RequestInit) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });

// Changesets adds commit hashes and bump headings. The changelog is also a tab
// on the Marketplace page, where neither helps the reader.
export function plainChangelog(text: string) {
  return text
    .replace(/^### (Major|Minor|Patch) Changes\n+/gm, "")
    .replace(/^- [0-9a-f]{7,40}: /gm, "- ")
    .replace(/^(- .*)\n\n+(?=- )/gm, "$1\n");
}

// GitHub creates a missing environment without any protection as soon as a job
// uses it, so the job would run without approval.
export async function checkReviewer(
  repository: string,
  token: string,
  request: Fetch = get,
) {
  const setup =
    "Follow the one-time setup in docs/contributing/releasing.md, then rerun this job.";
  const response = await request(
    "https://api.github.com/repos/" +
      repository +
      "/environments/" +
      environment,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
      },
    },
  );
  if (response.status === 404)
    throw Error("There is no " + environment + " environment. " + setup);
  if (!response.ok)
    throw Error("Could not read the environment: HTTP " + response.status);
  const { protection_rules: rules, can_admins_bypass: bypass } =
    (await response.json()) as {
      can_admins_bypass?: boolean;
      protection_rules?: { type: string; reviewers?: unknown[] }[];
    };
  if (
    !rules?.some(
      (rule) => rule.type === "required_reviewers" && rule.reviewers?.length,
    )
  )
    throw Error(
      "The " + environment + " environment has no required reviewer. " + setup,
    );
  // On by default. It lets an administrator start the job without a review.
  if (bypass !== false)
    throw Error(
      "Administrators can bypass the approval in the " +
        environment +
        " environment. " +
        setup,
    );
}

function newer(a: string, b: string) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x!.findIndex((n, i) => n !== y![i]);
  return i >= 0 && x![i]! > y![i]!;
}

// Lists only versions that passed the Marketplace's own verification.
export async function isListed(version: string, request: Fetch = get) {
  const response = await request(
    "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery",
    {
      method: "POST",
      headers: {
        Accept: "application/json;api-version=7.2-preview.1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filters: [{ pageSize: 1, criteria: [{ filterType: 7, value: id }] }],
        // IncludeVersions and ExcludeNonValidated.
        flags: 33,
      }),
    },
  );
  if (!response.ok)
    throw Error("Could not read the Marketplace: HTTP " + response.status);
  const body = (await response.json()) as {
    results: { extensions: { versions: { version: string }[] }[] }[];
  };
  const extension = body.results[0]!.extensions[0];
  // It has been listed since 0.1.0, so an empty answer is not a "no".
  if (!extension) throw Error("The Marketplace did not return " + id);
  const versions = extension.versions.map((v) => v.version);
  if (versions.includes(version)) return true;
  const later = versions.find((v) => newer(v, version));
  if (later)
    throw Error(
      "The Marketplace already lists the newer version " +
        later +
        ". Not publishing " +
        version +
        ".",
    );
  return false;
}

export async function checkCli(version: string, request: Fetch = get) {
  const response = await request(
    "https://registry.npmjs.org/clickbox-cli/" + version,
  );
  if (response.status === 404)
    throw Error(
      "Publish clickbox-cli " +
        version +
        " first, then rerun this job. Nothing was published.",
    );
  if (!response.ok) throw Error("Could not read npm: HTTP " + response.status);
}

export function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

const vsce: Upload = (file) => {
  const result = spawnSync(
    join(source, "node_modules/.bin/vsce"),
    ["publish", "--oidc", "--packagePath", file],
    { cwd: source, encoding: "utf8", timeout: 300_000 },
  );
  return {
    status: result.status,
    log: [result.stdout, result.stderr, result.error?.message ?? ""].join("\n"),
  };
};

// Uploads at most once. The caller has already checked that it is not listed.
export async function publish(
  file: string,
  hash: string,
  version: string,
  {
    upload = vsce,
    listed = isListed,
    sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  } = {},
) {
  if (!/^[0-9a-f]{64}$/.test(hash) || sha256(file) !== hash)
    throw Error("This is not the tested file. Nothing was published.");
  const { status, log } = upload(file);
  console.log(log);
  let uploaded = "Uploaded " + id + " " + version;
  if (status !== 0) {
    // vsce looks for the version with our credentials before it sends the file,
    // so this also finds an upload that is still being verified.
    if (log.includes("v" + version + " already exists"))
      uploaded = id + " " + version + " was already uploaded";
    // vsce logs this line once it has a credential, before its first request.
    else if (status !== null && !log.includes("Publishing '"))
      throw Error(
        "Could not sign in to the Marketplace. Nothing was published.",
      );
    else
      throw Error(
        "The outcome is unknown: " +
          version +
          " may or may not have been published. Check " +
          manage +
          " before you do anything else. This job does not retry.",
      );
  }
  console.log(uploaded + ". Waiting for the Marketplace to verify it.");
  // Verifying 0.1.0 took eight minutes. Slow requests count towards the limit,
  // so that this reports before the job times out.
  const end = Date.now() + 20 * 60_000;
  for (let i = 0; i < 80 && Date.now() < end; i++) {
    try {
      if (await listed(version)) return;
    } catch (error) {
      console.log(String(error));
    }
    await sleep(15_000);
  }
  throw Error(
    uploaded +
      ", but could not confirm within 20 minutes that the Marketplace lists it. Check " +
      manage +
      ". Do not upload it again.",
  );
}

function report(text: string) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
}
function output(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
}

async function main([command, ...args]: string[]) {
  const { name, publisher, version } = manifest(source);
  const cli: string = manifest(join(root, "packages/cli")).version;
  if (publisher + "." + name !== id || !stable.test(version))
    throw Error("Unexpected extension manifest");
  const file = join(source, name + "-" + version + ".vsix");
  switch (command) {
    case "changelog": {
      const path = join(source, "CHANGELOG.md");
      writeFileSync(path, plainChangelog(readFileSync(path, "utf8")));
      return;
    }
    case "hash": {
      const hash = sha256(file);
      writeFileSync(
        file + ".sha256",
        hash + "  " + name + "-" + version + ".vsix\n",
      );
      output("sha256", hash);
      report("Built " + id + " " + version + ", SHA-256 `" + hash + "`");
      return;
    }
    case "reviewer":
      await checkReviewer(
        process.env.GITHUB_REPOSITORY!,
        process.env.GITHUB_TOKEN!,
      );
      console.log("The environment requires approval");
      return;
    case "listed": {
      const listed = await isListed(version);
      output("listed", String(listed));
      report(
        listed
          ? id +
              " " +
              version +
              " is already on the Marketplace. Nothing to publish."
          : id + " " + version + " is not on the Marketplace yet",
      );
      return;
    }
    case "cli":
      await checkCli(cli);
      console.log("clickbox-cli " + cli + " is on npm");
      return;
    case "publish":
      await publish(file, args[0] ?? "", version);
      report(id + " " + version + " is live on the Marketplace");
      return;
    default:
      throw Error("Expected changelog, hash, reviewer, listed, cli or publish");
  }
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error: Error) => {
    console.log("::error::" + error.message);
    process.exitCode = 1;
  });
