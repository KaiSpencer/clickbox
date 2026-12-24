import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import range from "../compatibility.json" with { type: "json" };
import { series } from "./server-series.ts";
import { sync } from "./compatibility.mjs";

const env = process.env;
const read = (path) =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
const pathFor = (tag) => "server-" + tag + ".json";
const url =
  env.GITHUB_SERVER_URL +
  "/" +
  env.GITHUB_REPOSITORY +
  "/actions/runs/" +
  env.GITHUB_RUN_ID;
function record() {
  const report = read("vitest.json");
  const failed = report?.testResults
    .flatMap((file) =>
      file.assertionResults
        .filter((test) => test.status === "failed")
        .map((test) => test.fullName),
    )
    .slice(0, 20);
  const result = {
    tag: env.TAG,
    image: env.CLICKBOX_E2E_IMAGE,
    version: env.VERSION,
    status: report?.numTotalTests ? env.STATUS : "missing",
    seed: env.CLICKBOX_PROPERTY_SEED,
    commit: env.GITHUB_SHA,
    embedded: range.embedded,
    failed,
  };
  writeFileSync(pathFor(env.TAG), JSON.stringify(result, null, 2));
}

function results(jobs) {
  return jobs.map(({ tag, image, aliases }) => {
    const report = read(pathFor(tag));
    if (report?.image !== image || report.commit !== env.GITHUB_SHA)
      return { tag, image, status: "missing", aliases };
    return { ...report, aliases };
  });
}

// Never move the floor or jump over an untested monthly release.
export function proposal(current, reports) {
  const next = structuredClone(current);
  const stable = reports.filter((r) => r.tag !== "head");
  if (!stable.length || stable.some((r) => r.status !== "success")) return;
  for (const { tag, image, version } of stable) {
    const release = version.split(".").slice(0, 2).join(".");
    if (
      tag === "latest" &&
      series(release) === series(current.testedThrough) + 1
    ) {
      if (![current.minimum, current.reference].includes(current.testedThrough))
        delete next.pins[current.testedThrough];
      next.testedThrough = release;
    } else if (tag !== release || !Object.hasOwn(current.pins, release))
      continue;
    next.pins[release] = { version, digest: image.split("@")[1] };
  }
  return next;
}

function propose() {
  const next = proposal(range, results(JSON.parse(env.JOBS)));
  if (!next || JSON.stringify(range) === JSON.stringify(next)) return;
  sync(next, true);
  writeFileSync("compatibility.json", JSON.stringify(next, null, 2) + "\n");
  writeFileSync(
    ".changeset/server-compatibility.md",
    '---\n"clickbox-cli": patch\n"clickbox": patch\n---\n\nRefresh verified ClickHouse builds through ' +
      next.testedThrough +
      ".\n",
  );
}

export function issueUpdate(previous, ok, details, run) {
  if (!previous && ok) return;
  const first = previous?.body.split("\n")[0] ?? "First failure " + run;
  if (!ok)
    return { body: first + "\n\nLatest failure " + run + "\n\n" + details };
  const marker = "\n\nSuccessful run ";
  if (previous.body.endsWith(marker + run)) return;
  return {
    body: previous.body + marker + run,
    close: previous.body.includes(marker),
  };
}

function issues() {
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });
  const open = JSON.parse(
    gh(
      "issue",
      "list",
      "--state",
      "open",
      "--author",
      "github-actions[bot]",
      "--limit",
      "200",
      "--json",
      "number,title,body",
    ),
  );
  function update(key, ok, details) {
    const title = "ClickHouse compatibility · " + key;
    const previous = open.find((i) => i.title === title);
    const change = issueUpdate(previous, ok, details, url);
    if (!change) return;
    const command = previous
      ? ["edit", String(previous.number)]
      : ["create", "--title", title];
    gh("issue", ...command, "--body", change.body);
    if (change.close) gh("issue", "close", String(previous.number));
  }
  const { discover, upgrade, embedded, replicas, e2e } = JSON.parse(
    env.RESULTS,
  );
  const reports = results(JSON.parse(discover.outputs.jobs || "[]"));
  const incomplete = reports.some(
    (r) => !["success", "failure"].includes(r.status),
  );
  const infra =
    discover.result !== "success" ||
    incomplete ||
    (e2e.result !== "success" && !reports.some((r) => r.status === "failure"));
  update(
    "infrastructure",
    !infra,
    "Check registry resolution, setup and artifact collection.",
  );
  for (const [key, job] of Object.entries({ upgrade, embedded, replicas })) {
    if (job.result !== "skipped")
      update(key, job.result === "success", "See the " + key + " job.");
  }
  for (const report of reports) {
    if (!["success", "failure"].includes(report.status)) continue;
    const key =
      report.tag === "latest"
        ? report.version.split(".").slice(0, 2).join(".")
        : report.tag;
    const details =
      "Build " +
      report.version +
      " with chDB " +
      range.embedded.chdb +
      " at " +
      report.commit +
      "\n\n" +
      (report.failed ?? []).join("\n") +
      "\n\n```sh\nCLICKBOX_E2E_IMAGE=" +
      report.image +
      " CLICKBOX_PROPERTY_RUNS=256 CLICKBOX_PROPERTY_SEED=" +
      report.seed +
      " nub run test:" +
      (report.tag === range.reference ? "reference" : "server") +
      "\n```";
    update(key, report.status === "success", details);
  }
}

if (import.meta.main) {
  const actions = { issues, record, propose };
  actions[process.argv[2]]();
}
