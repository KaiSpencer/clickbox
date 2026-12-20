import { cases } from "../e2e/compatibility/cases.ts";
import { readFileSync, globSync } from "node:fs";
import assert from "node:assert/strict";
import { chromium, devices } from "playwright";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  const base = process.env.SITE_URL || "https://demo.test";
  let loading, workerLoading;
  const downloads = [];
  if (!process.env.SITE_URL)
    await page.context().route(base + "/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith(".bin") || path.endsWith(".wasm")) downloads.push(path);
      if (path === "/sql-editor.js") await loading;
      if (path === "/worker.js") await workerLoading;
      return route.fulfill({
        path:
          process.cwd() +
          "/dist/hosted" +
          path +
          (path.endsWith("/") ? "index.html" : ""),
      });
    });
  await page.goto(base);
  await page.locator("#ts [data-type]").first().hover();
  await page.waitForSelector("#type-tip .hint-name");
  if (!process.env.SITE_URL) {
    await page.waitForFunction(
      async () =>
        (await (await caches.open("clickbox-playground-v1")).keys()).length ===
        2,
    );
    assert.equal(downloads.length, 2);
  }
  const send = (payload) =>
    page.evaluate((payload) => window.demoRequest(payload), payload);
  for (const path of globSync([
    "../e2e/queries/**/*.sql",
    "../e2e/commands/*.sql",
  ])) {
    const result = await send({ sql: readFileSync(path, "utf8") });
    console.log(path, result.error || result.kind);
    assert.ifError(result.error);
    const fixture = cases.find((c) => path === "../e2e/queries/" + c.file);
    if (fixture) {
      const actual = await page.evaluate(
        async (sql) => {
          const { columns, types } = await window.demoRequest({ sql });
          return [[...columns], Object.fromEntries(types)];
        },
        readFileSync(path, "utf8"),
      );
      assert.deepEqual(actual, [fixture.columns, fixture.params]);
    }
  }
  const layout = async () => {
    const sizes = [];
    for (const width of [320, 375, 768, 1101, 1280]) {
      await page.setViewportSize({ width, height: 720 });
      sizes.push(
        await page
          .locator(
            "header, nav, #examples button, #query .toolbar, #query .panes, #query .controls, #query .result, .note",
          )
          .evaluateAll((nodes) =>
            nodes.map((n) => n.getBoundingClientRect().toJSON()),
          ),
      );
    }
    return sizes;
  };
  let release, releaseWorker, initialLayout;
  if (!process.env.SITE_URL) {
    workerLoading = new Promise((resolve) => {
      releaseWorker = resolve;
    });
    loading = new Promise((resolve) => {
      release = resolve;
    });
  }
  await page.goto(base + "/playground/", { waitUntil: "commit" });
  if (release) {
    await page.waitForSelector("#loading .spinner");
    assert.equal(await page.isVisible("#workspace"), false);
    await page.evaluate(() => document.fonts.ready);
    initialLayout = await layout();
    release();
  }
  await page.waitForSelector("#loading", { state: "hidden" });
  await page.waitForSelector('#results[aria-busy="false"] td');
  if (initialLayout) {
    assert.deepEqual(await layout(), initialLayout);
    assert.equal(await page.innerText("#status"), "Starting…");
    const before = await page.innerText("#results");
    const bounds = await page.locator("#results").boundingBox();
    await page.evaluate(() => document.getElementById("run").click());
    assert.equal(await page.getAttribute("#results", "aria-busy"), "true");
    assert.equal(await page.innerText("#results"), before);
    await page.waitForSelector("#results.pending");
    assert.deepEqual(await page.locator("#results").boundingBox(), bounds);
    assert.equal(await page.innerText("#count"), "Running…");
    releaseWorker();
    await page.waitForSelector("#status.ok", { state: "attached" });
    await page.waitForSelector("#run:enabled");
    assert.equal(await page.innerText("#results"), before);
    const flashed = await page.evaluate(async () => {
      const request = window.demoRequest;
      const results = document.getElementById("results");
      const response = await request({
        action: "run",
        sql: window.examples[0],
        bindings: { workspaceId: "7" },
      });
      window.demoRequest = async () => response;
      let sawPlaceholder = false;
      const observer = new MutationObserver((records) => {
        if (
          results.classList.contains("pending") ||
          records.some((record) => record.oldValue?.includes("pending"))
        )
          sawPlaceholder = true;
      });
      observer.observe(results, {
        attributes: true,
        attributeFilter: ["class"],
        attributeOldValue: true,
      });
      document.getElementById("run").click();
      await new Promise((resolve) => setTimeout(resolve, 220));
      window.demoRequest = request;
      const flashed = results.classList.contains("pending") || sawPlaceholder;
      observer.disconnect();
      return Boolean(flashed);
    });
    assert.equal(flashed, false);
  }
  assert.equal(await page.locator("#results tr").count(), 5);
  assert.match(await page.innerText("#results th.highlight"), /label.*string/s);
  assert.match(await page.innerText("#importCode"), /workspaceId: 7n/);
  await page.locator("#importCode .method").hover();
  assert.match(await page.innerText("#typeHint"), /run\(.*Promise<Row\[\]>/);
  assert.equal(await page.innerText("#typeHint .hint-method"), "run");
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible("#typeHint"), false);
  const rows = page
    .locator("#importCode [tabindex]")
    .filter({ hasText: /^rows$/ });
  await rows.focus();
  assert.match(await page.innerText("#typeHint"), /label: string/);
  assert.equal(
    await page.locator("#typeHint .hint-value").first().innerText(),
    "bigint",
  );
  await page
    .locator("#editor .cm-line")
    .first()
    .getByText("SELECT", { exact: true })
    .hover();
  await page.waitForSelector(".sql-tip .hint-type");
  assert.match(await page.innerText(".sql-tip"), /label: string/);
  const edit = async (selector, text) => {
    await page.locator(selector + " .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(text);
  };
  await page.evaluate(() => {
    const request = window.demoRequest;
    const pause = new Promise((resolve) => (window.resumeCheck = resolve));
    const query = document.querySelector("#query");
    const observer = new MutationObserver(() => {
      if (query.classList.contains("checking")) {
        window.shownAt = performance.now();
        window.resumeCheck();
      } else {
        window.visibleFor = performance.now() - window.shownAt;
        observer.disconnect();
      }
    });
    observer.observe(query, { attributes: true, attributeFilter: ["class"] });
    window.demoRequest = async (data) => {
      if (data.sql === "SELECT name AS title FROM events") await pause;
      return request(data);
    };
  });
  const codeBounds = await page.locator("#importCode").boundingBox();
  await edit("#editor", "SELECT name AS title FROM events");
  assert.equal(await page.getAttribute("#types", "aria-busy"), "true");
  assert.equal(await page.getAttribute("#results", "aria-busy"), "true");
  assert.equal(
    await page
      .locator("#importCode")
      .evaluate((n) => n.getBoundingClientRect().height),
    codeBounds.height,
  );
  await page.locator("#types").filter({ hasText: "title: string" }).waitFor();
  assert.ok(await page.evaluate(() => window.visibleFor >= 190));
  assert.equal(await page.getAttribute("#types", "aria-busy"), "false");
  assert.match(await page.innerText("#results"), /Run the query/);
  await rows.hover();
  assert.match(await page.innerText("#typeHint"), /title: string/);
  await page.click("#run");
  assert.match(await page.innerText("#results th.highlight"), /title.*string/s);
  await page.getByRole("button", { name: "Grouped counts" }).click();
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await page.innerText("#results"), /total/);
  assert.equal(
    await page.innerText("#examples [aria-pressed=true]"),
    "Grouped counts",
  );
  await page.getByRole("button", { name: "Typed results" }).click();
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await page.innerText("#results"), /title/);
  await page.click("#restore");
  await page.waitForSelector('#results[aria-busy="false"] td');
  await page.click("[data-output=contents]");
  assert.equal(await page.locator("#contents tr").count(), 7);
  await page.fill("#params input", "42");
  await page
    .locator("#importCode")
    .filter({ hasText: "workspaceId: 42n" })
    .waitFor();
  await page.click("#run");
  await page.getByText("1 row", { exact: true }).waitFor();
  const table = async (name) =>
    page.selectOption(
      (await page.isVisible("#target")) ? "#target" : "#tables",
      name,
    );
  await table("spans");
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await page.innerText("#results"), /worker/);
  await page.locator("#examples button").nth(4).click();
  await page.getByRole("button", { name: "Insert row" }).click();
  await page.getByText("1 row inserted", { exact: true }).waitFor();
  await page.locator("#examples button").nth(0).click();
  await page.waitForSelector('#results[aria-busy="false"] td');
  await page.click("[data-view=migration]");
  for (const name of ["activity", "usage_events", "spans", "boundaries"]) {
    await table(name);
    await page.click("#suggest");
    await page.click("#generate");
    await page.waitForSelector("#apply:visible, #plan.error", {
      timeout: 4000,
    });
    assert.match(
      await page.innerText("#plan"),
      new RegExp("ALTER TABLE " + name),
    );
  }
  await table("events");
  assert.equal(await page.isVisible("#apply"), false);
  await page.click("#suggest");
  await page.click("#generate");
  await page.click("#apply");
  await page
    .locator("#log")
    .filter({ hasText: "ADD COLUMN country String" })
    .waitFor();
  await edit(
    "#schema",
    "CREATE TABLE events (id UInt64, workspace_id UInt64, display_name String, country String);",
  );
  await page.click("#generate");
  await page.click("#apply");
  await page.waitForSelector("#changedRows td");
  await page.locator("#check").filter({ hasText: "query failed" }).waitFor();
  await page.click("[data-view=query]");
  await page.waitForSelector("#types.error");
  await page.locator("#examples button").nth(5).click();
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await page.innerText("#types"), /display_name: string/);
  await page.click("[data-view=backfill]");
  await edit(
    "#batchEditor",
    "INSERT INTO event_history SELECT id, display_name FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
  );
  await page.click("#batch");
  await page.getByText("Resume backfill", { exact: true }).click();
  await page.getByRole("button", { name: "Verified", exact: true }).waitFor();
  assert.equal(await page.locator("#copied tr").count(), 6);
  assert.match(await page.innerText("#copied"), /display_name/);
  assert.match(
    await page.innerText("#terminal"),
    /paused · 1\/2 batches[\s\S]*resume event_history[\s\S]*verified · 2\/2 batches/,
  );
  await page.setViewportSize({ width: 375, height: 812 });
  for (const view of ["migration", "query", "backfill"]) {
    await page.click("[data-view=" + view + "]");
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
      view,
    );
  }
  if (!process.env.SITE_URL) {
    const session = await page.context().newCDPSession(page);
    await Promise.all([
      page.waitForEvent("framenavigated"),
      session.send("Page.reload", { ignoreCache: true }),
    ]);
    await page.waitForSelector("#backfill");
    await page.click("[data-view=query]");
    await page.waitForSelector('#results[aria-busy="false"] td');
    assert.equal(await page.locator("#results tr").count(), 5);
    await page.waitForSelector("#status.ok", { state: "attached" });
    assert.equal(downloads.length, 2);
  }
  const expectDemo = async (demo, view) => {
    await page.waitForSelector("#loading", { state: "hidden" });
    assert.equal(new URL(page.url()).searchParams.get("demo"), demo);
    assert.equal(
      await page.locator("nav [aria-pressed=true]").getAttribute("data-view"),
      view,
    );
    assert.ok(await page.isVisible("#" + view));
  };
  for (const [demo, view] of [
    ["queries", "query"],
    ["migrations", "migration"],
    ["backfills", "backfill"],
  ]) {
    await page.goto(base + "/playground/?demo=" + demo);
    await expectDemo(demo, view);
    await page.reload();
    await expectDemo(demo, view);
  }
  await page.goto(base + "/playground/?source=readme&demo=invalid#example");
  await expectDemo("queries", "query");
  await page.click("[data-view=migration]");
  await expectDemo("migrations", "migration");
  assert.equal(
    page.url(),
    base + "/playground/?source=readme&demo=migrations#example",
  );
  await page.click("[data-view=backfill]");
  await expectDemo("backfills", "backfill");
  await page.goBack();
  await expectDemo("migrations", "migration");
  await page.goForward();
  await expectDemo("backfills", "backfill");
  await page.click("[data-view=query]");
  await expectDemo("queries", "query");
  // Phones and tablets skip the warm-up but still load the playground runtime.
  if (!process.env.SITE_URL)
    for (const device of [
      devices["iPhone 13"],
      devices["Pixel 7"],
      { ...devices["Desktop Safari"], hasTouch: true, isMobile: false },
    ]) {
      const context = await browser.newContext(device);
      const fetched = [];
      await context.route(base + "/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith(".bin") || path.endsWith(".wasm")) fetched.push(path);
        return route.fulfill({
          path:
            process.cwd() +
            "/dist/hosted" +
            path +
            (path.endsWith("/") ? "index.html" : ""),
        });
      });
      const mobile = await context.newPage();
      await mobile.goto(base, { waitUntil: "load" });
      await mobile.waitForTimeout(3500);
      assert.deepEqual(fetched, [], device.userAgent);
      await mobile.goto(base + "/playground/");
      await mobile.waitForSelector("#status.ok", { state: "attached" });
      assert.equal(fetched.length, 2);
      await context.close();
    }
  console.log(
    "Insert, migrations, broken query, repair, backfill and mobile layout passed",
  );
} finally {
  await browser.close();
}
