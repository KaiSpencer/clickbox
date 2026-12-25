import { test } from "vitest";
import assert from "node:assert/strict";
import { matrix, releases, replicaJobs, validate } from "./compatibility.mjs";
import { issueUpdate, proposal } from "./compatibility-report.mjs";
import range from "../compatibility.json" with { type: "json" };

test("release windows cross years and reject malformed or unbounded matrices", () => {
  assert.deepEqual(releases("26.11", "27.2"), [
    "26.11",
    "26.12",
    "27.1",
    "27.2",
  ]);
  for (const end of ["26.13", "26.0", "26.01", "25.1", "35.1"])
    assert.throws(() => releases("26.3", end));
  assert.throws(() => validate({ ...range, pins: {} }));
  assert.throws(() => validate({ ...range, reference: "20.1" }));
});
test("resolves requested releases and deduplicates a stable alias", async () => {
  const resolve = (tag) => (tag === "latest" ? range.testedThrough : tag);
  const jobs = await matrix("", resolve);
  assert.deepEqual(jobs.find((j) => j.tag === range.testedThrough).aliases, [
    "latest",
  ]);
  assert.equal(jobs.at(-1).tag, "head");
  assert.equal((await matrix("25.8.1.2", resolve)).length, 1);
  await assert.rejects(matrix("other/image:latest", resolve));
  const pr = await matrix("", resolve, true);
  for (const job of pr)
    if (range.pins[job.tag])
      assert.equal(job.expected, range.pins[job.tag].version);
});
test("tests two servers on every supported release", async () => {
  const resolve = (tag) => tag;
  const tags = (jobs) => jobs.map(({ tag }) => tag);
  const supported = releases(range.minimum, range.testedThrough);
  for (const pr of [false, true])
    assert.deepEqual(
      tags(replicaJobs(await matrix("", resolve, pr))),
      supported,
    );
  const head = await matrix("head", resolve);
  assert.deepEqual(tags(replicaJobs(head, "head")), ["head"]);
});
test("only proposes consecutive verified releases and keeps shared pins", () => {
  const current = {
    minimum: "26.3",
    reference: "26.12",
    testedThrough: "26.12",
    pins: { 26.12: {}, 26.3: {} },
  };
  const latest = {
    tag: "latest",
    version: "27.1.1.1",
    image: "latest@hash",
    status: "success",
  };
  const next = proposal(current, [latest, { tag: "head", status: "failure" }]);
  assert.equal(next.testedThrough, "27.1");
  assert.deepEqual(next.pins["26.12"], {});
  assert.equal(
    proposal(current, [latest, { tag: "26.3", status: "missing" }]),
    undefined,
  );
  assert.deepEqual(
    proposal(current, [{ ...latest, version: "27.2.1.1" }]),
    current,
  );
});
test("two distinct successful runs close a failure, a regression resets recovery", () => {
  assert.equal(issueUpdate(undefined, true, "", "a"), undefined);
  const first = issueUpdate(undefined, false, "details", "a");
  const once = issueUpdate(first, true, "", "b");
  assert.equal(issueUpdate(once, true, "", "b"), undefined);
  assert.equal(issueUpdate(once, true, "", "c").close, true);
  const failed = issueUpdate(once, false, "regression", "c");
  assert.match(failed.body, /First failure a/);
  assert.equal(issueUpdate(failed, true, "", "d").close, false);
});
