import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import range from "../compatibility.json" with { type: "json" };
import cli from "../packages/cli/package.json" with { type: "json" };
import { series } from "./server-series.ts";

const repo = "clickhouse/clickhouse-server";
const release = /^\d{2}\.(?:[1-9]|1[012])$/;
const digest = /^sha256:[0-9a-f]{64}$/;
export function releases(min, max) {
  assert(
    release.test(min) && release.test(max),
    "Expected YY.M release series",
  );
  const count = series(max) - series(min) + 1;
  assert(
    count > 0 && count <= 18,
    "Review the LTS window before expanding the matrix",
  );
  return Array.from({ length: count }, (_, i) => {
    const month = series(min) + i - 1;
    return Math.floor(month / 12) + "." + ((month % 12) + 1);
  });
}
const image = (tag, hash) => repo + ":" + tag + "@" + hash;
export function validate(config) {
  const { minimum, reference, testedThrough, pins, embedded } = config;
  assert(releases(minimum, testedThrough).includes(reference));
  assert.deepEqual(
    new Set(Object.keys(pins)),
    new Set([minimum, reference, testedThrough]),
  );
  for (const [tag, pin] of Object.entries(pins)) {
    assert(
      digest.test(pin.digest) &&
        /^\d+\.\d+\.\d+\.\d+$/.test(pin.version) &&
        pin.version.startsWith(tag + "."),
      "Invalid pin for " + tag,
    );
  }
  assert.equal(embedded.chdb, cli.dependencies.chdb);
  assert(series(embedded.clickhouse));
}
export function sync(config, write = false) {
  validate(config);
  const { minimum, reference, testedThrough, pins } = config;
  const read = (path) => readFileSync(path, "utf8");
  function update(path, content) {
    if (write) writeFileSync(path, content);
    else
      assert(
        read(path) === content,
        path + " is stale. Run node scripts/compatibility.mjs sync",
      );
  }
  const compose = "e2e/compose.yaml";
  let yaml = read(compose);
  for (const [key, tag] of [
    ["CLICKBOX_E2E_IMAGE", reference],
    ["CLICKBOX_E2E_UPGRADE_IMAGE", minimum],
  ]) {
    const marker = key + ":-";
    assert(yaml.includes(marker));
    yaml = yaml.replace(
      new RegExp(marker + "[^}]+"),
      marker + image(tag, pins[tag].digest),
    );
  }
  update(compose, yaml);
  // The image that clickbox/testing and clickbox dev start.
  const docker = "packages/clickbox/src/testing/docker.ts";
  const source = read(docker);
  const pinned = /"clickhouse\/clickhouse-server:[^"]+"/;
  assert(pinned.test(source), docker + " missing pinned image");
  update(
    docker,
    source.replace(
      pinned,
      JSON.stringify(image(reference, pins[reference].digest)),
    ),
  );
  const statement = `<!-- server-range -->

## ClickHouse compatibility

Clickbox supports ClickHouse Server ${minimum} through ${testedThrough}. We aim to cover the current and previous LTS releases and newer stable releases. Use the latest patch of a maintained release.

Other versions may work. Live CLI checks and migration commands warn outside this range and continue. Offline inference uses an embedded engine, so check your queries against your server with \`npx clickbox check --live\` when upgrading.

**Need another version?** [Open an issue](https://github.com/KaiSpencer/clickbox/issues/new) with your ClickHouse version and we'll check compatibility and look into extending support.
<!-- /server-range -->`;
  for (const path of [
    "README.md",
    "packages/cli/README.md",
    "packages/clickbox/README.md",
    "docs/getting-started.md",
  ]) {
    const content = read(path);
    const section = /<!-- server-range -->[\s\S]*?<!-- \/server-range -->/;
    assert(section.test(content), path + " missing compatibility section");
    update(path, content.replace(section, statement));
  }
}

async function resolveTag(tag) {
  const url = "https://hub.docker.com/v2/repositories/" + repo + "/tags/" + tag;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  assert(response.ok, tag + " registry status " + response.status);
  const meta = await response.json();
  assert(
    digest.test(meta.digest) &&
      meta.images.some((i) => i.os === "linux" && i.architecture === "arm64"),
    "No ARM64 image for " + tag,
  );
  return meta.digest;
}

export async function matrix(request, resolve = resolveTag, pr = false) {
  const { minimum, testedThrough, pins } = range;
  if (request)
    assert(
      /^\d{2}\.(?:[1-9]|1[012])(?:\.\d+\.\d+)?$/.test(request) ||
        ["head", "latest"].includes(request),
      "Expected YY.M, YY.M.patch.build, latest or head",
    );
  const tags = request ? [request] : releases(minimum, testedThrough);
  if (!request && !pr) tags.push("latest", "head");
  const jobs = new Map();
  for (const tag of tags) {
    const hash = pr && pins[tag] ? pins[tag].digest : await resolve(tag);
    const existing = jobs.get(hash);
    if (existing) {
      assert(
        ["latest", "head"].includes(tag),
        "Unexpected duplicate series " + tag,
      );
      existing.aliases.push(tag);
    } else
      jobs.set(hash, {
        tag,
        aliases: [],
        image: image(tag, hash),
        expected: pr ? pins[tag]?.version : undefined,
      });
  }
  return [...jobs.values()];
}

/** Two servers for each supported series, but not for the canaries. */
export const replicaJobs = (jobs, request) =>
  jobs.filter(({ tag }) => request || !["latest", "head"].includes(tag));

if (import.meta.main) {
  const [action, request] = process.argv.slice(2);
  sync(range, action === "sync");
  if (action === "minimum")
    console.log(
      "minimum=" + image(range.minimum, range.pins[range.minimum].digest),
    );
  if (action === "matrix") {
    const jobs = await matrix(
      request,
      resolveTag,
      process.env.GITHUB_EVENT_NAME === "pull_request",
    );
    const outputs = [
      "jobs=" + JSON.stringify(jobs),
      "replicas=" + JSON.stringify(replicaJobs(jobs, request)),
      "reference=" + range.reference,
      "maximum=" + range.testedThrough,
    ];
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, outputs.join("\n") + "\n");
    console.log(outputs.join("\n"));
  }
}
