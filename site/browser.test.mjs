import { cases } from "../e2e/compatibility/cases.ts";
import { spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, devices } from "playwright";
import { sampleProject, writeProject } from "./sample/project.mjs";
import { applyScenario } from "./sample/scenarios.mjs";

const local = !process.env.SITE_URL;
const base = process.env.SITE_URL || "https://demo.test";
const site = fileURLToPath(new URL("./", import.meta.url));
const skip = !local && "needs the local build and request routing";
let browser, desktop, home;
// Requests per context: runtime downloads, worker scripts and held paths.
const traffic = new WeakMap();

async function newContext(options = {}) {
  const context = await browser.newContext(options);
  const log = { downloads: [], workers: 0, hold: new Map() };
  traffic.set(context, log);
  if (local)
    await context.route(base + "/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/_vercel/"))
        return route.fulfill({
          contentType: "application/javascript",
          body: "",
        });
      const path = ["/docs", "/playground"].includes(pathname)
        ? pathname + "/"
        : pathname;
      if (path.endsWith(".bin") || path.endsWith(".wasm"))
        log.downloads.push(path);
      if (path === "/worker.js") log.workers++;
      await log.hold.get(path);
      return route.fulfill({
        path:
          site +
          "dist/hosted" +
          (path === "/"
            ? "/index.html"
            : path.endsWith("/")
              ? path.slice(0, -1) + ".html"
              : /^\/docs\/[a-z-]+$/.test(path)
                ? path + ".html"
                : path),
      });
    });
  return context;
}
function hold(context, path) {
  let release;
  traffic
    .get(context)
    .hold.set(path, new Promise((resolve) => (release = resolve)));
  return () => {
    traffic.get(context).hold.delete(path);
    release();
  };
}
async function playground(context, query = "") {
  const page = await context.newPage();
  await page.goto(base + "/playground/" + query);
  await page.waitForSelector("#loading", { state: "hidden" });
  await page.waitForSelector("#status.ok", { state: "attached" });
  return page;
}
const settled = (page) =>
  page.waitForSelector("#preview[aria-busy=false]", { state: "attached" });
const words = (text) => text.replace(/\s+/g, " ").trim();
const read = async (page, selector) =>
  words(await page.locator(selector).innerText());
// Table headers hold the column name and its type in a <small>.
const heads = (page, selector) =>
  page
    .locator(selector)
    .evaluateAll((cells) =>
      cells.map((th) =>
        [th.firstChild.textContent, th.querySelector("small")?.textContent]
          .filter(Boolean)
          .join(" "),
      ),
    );
const texts = async (page, selector) =>
  (await page.locator(selector).allInnerTexts()).map(words);
async function scenario(page, id) {
  await page.selectOption("#scenario", id);
  await settled(page);
}
// Type the difference between two scenarios into the project's editors.
async function repair(page, from, to) {
  const { files } = sampleProject();
  const before = applyScenario(files, from);
  for (const [path, value] of Object.entries(applyScenario(files, to))) {
    if (value === before[path]) continue;
    await page.selectOption("#file", path.replace(/\.ts$/, ".sql"));
    await edit(
      page,
      path.endsWith(".ts") ? "#callerEditor" : "#fileEditor",
      value,
    );
    await settled(page);
  }
  await page.selectOption("#file", "commands/record-span.sql");
}
const tab = async (page, name, tap = false) => {
  const button = page.locator("#tab-" + name);
  await (tap ? button.tap() : button.click());
};
// One entry per saved file: its kind and status, as shown.
const contracts = (page) =>
  page
    .locator("#impactPanel .fileRow")
    .evaluateAll((rows) =>
      Object.fromEntries(
        rows.map((r) => [
          r.querySelector(".path").textContent,
          r.querySelector(".kind").textContent.trim() +
            " · " +
            r.querySelector(".status").textContent,
        ]),
      ),
    );
const detailId = (file) => "#contract-" + file.replace(/\W/g, "-");
async function expand(page, file) {
  const row = page.locator("#impactPanel .fileRow", {
    has: page.locator(".path", { hasText: file }),
  });
  if ((await row.getAttribute("aria-expanded")) === "false") await row.click();
  return {
    before: await read(page, detailId(file) + " .half >> nth=0"),
    after: await read(page, detailId(file) + " .half >> nth=1"),
    caller: await read(page, detailId(file) + " .callerLine"),
  };
}
async function edit(page, selector, text) {
  await page.locator(selector + " .cm-content").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(text);
}
const planFacts = (page) =>
  page
    .locator("#planBody .changes > li")
    .evaluateAll((items) =>
      items.map((li) =>
        [...li.querySelectorAll("dd")].map((dd) =>
          dd.innerText.replace(/\s+/g, " ").trim(),
        ),
      ),
    );
const overflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const unchangedSummary = "0 changed · 0 broken · 0 fixed · 0 affected views";

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  desktop = await newContext({ viewport: { width: 1280, height: 720 } });
});
after(() => browser?.close());

test("home page type hints download the runtime files once", async () => {
  home = await desktop.newPage();
  await home.goto(base);
  await home.locator("#ts [data-type]").first().hover();
  await home.waitForSelector("#type-tip .hint-name");
  if (local) {
    await home.waitForFunction(
      async () =>
        (await (await caches.open("clickbox-playground-v1")).keys()).length ===
        2,
    );
    assert.equal(traffic.get(desktop).downloads.length, 2);
  }
});

test("compatibility fixtures infer the same types in the browser", async () => {
  const send = (payload) =>
    home.evaluate((payload) => window.demoRequest(payload), payload);
  for (const path of globSync([
    "../e2e/queries/**/*.sql",
    "../e2e/commands/*.sql",
  ])) {
    const result = await send({ sql: readFileSync(path, "utf8") });
    assert.ifError(result.error);
    const fixture = cases.find((c) => path === "../e2e/queries/" + c.file);
    if (fixture) {
      const actual = await home.evaluate(
        async (sql) => {
          const { columns, types } = await window.demoRequest({ sql });
          return [[...columns], Object.fromEntries(types)];
        },
        readFileSync(path, "utf8"),
      );
      assert.deepEqual(actual, [fixture.columns, fixture.params]);
    }
  }
});

test("chapter 01: a cold start keeps its layout, then queries, edits and inserts", async () => {
  const page = await desktop.newPage();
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
  if (local) {
    releaseWorker = hold(desktop, "/worker.js");
    const html = readFileSync(
      join(site, "dist/hosted/playground.html"),
      "utf8",
    );
    release = hold(
      desktop,
      html.match(/<script type="module"[^>]*src="([^"]+)"/)[1],
    );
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
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.equal(await page.locator("#results tr").count(), 5);
  assert.match(await page.innerText("#results th.highlight"), /label.*string/s);
  assert.match(await page.innerText("#importCode"), /workspaceId: 7n/);
  await page.locator("#importCode .method").first().hover();
  assert.match(await page.innerText("#typeHint"), /run\(.*Promise<Row\[\]>/);
  assert.equal(await page.innerText("#typeHint .hint-method"), "run");
  await page.keyboard.press("Escape");
  assert.equal(await page.isVisible("#typeHint"), false);
  const rows = page
    .locator("#importCode [tabindex]")
    .filter({ hasText: /^rows$/ })
    .first();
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
  await edit(page, "#editor", "SELECT name AS title FROM events");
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
  // A valid edit to a sample query runs without another click.
  await page.locator("#results th.highlight").getByText("title").waitFor();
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
  await page.selectOption("#tables", "spans");
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await page.innerText("#results"), /worker/);
  await page.locator("#examples button").nth(4).click();
  await page.getByRole("button", { name: "Insert row" }).click();
  await page.getByText("1 row inserted", { exact: true }).waitFor();
  await page.close();
});

test(
  "an empty HTTP cache still downloads only the two runtime files",
  {
    skip,
  },
  async () => {
    const page = await playground(desktop, "?demo=backfills");
    const session = await desktop.newCDPSession(page);
    await Promise.all([
      page.waitForEvent("framenavigated"),
      session.send("Page.reload", { ignoreCache: true }),
    ]);
    await page.waitForSelector("#backfill");
    await page.click("[data-view=query]");
    await page.waitForSelector('#results[aria-busy="false"] td');
    assert.equal(await page.locator("#results tr").count(), 5);
    await page.waitForSelector("#status.ok", { state: "attached" });
    assert.equal(traffic.get(desktop).downloads.length, 2);
    await page.close();
  },
);

test("D1: deep links, including ?demo=impact, survive reload, back and forward", async () => {
  const page = await desktop.newPage();
  const expectDemo = async (demo, view) => {
    await page.waitForSelector("#loading", { state: "hidden" });
    await page.waitForSelector("#" + view + ":not([hidden])");
    assert.equal(new URL(page.url()).searchParams.get("demo"), demo);
    assert.equal(
      await page.locator("nav [aria-pressed=true]").getAttribute("data-view"),
      view,
    );
    assert.ok(await page.isVisible("#" + view));
  };
  const expectImpact = async () => {
    await expectDemo("impact", "migration");
    assert.equal(
      await page.getAttribute("#tab-impact", "aria-selected"),
      "true",
    );
    assert.ok(await page.isVisible("#impactPanel"));
    assert.equal(await read(page, "#summary"), unchangedSummary);
    assert.equal(await page.locator("#impactPanel .fileRow").count(), 14);
    assert.deepEqual(
      [
        ...new Set(
          Object.values(await contracts(page)).map((s) => s.split(" · ")[1]),
        ),
      ],
      ["unchanged"],
    );
  };
  for (const [demo, view] of [
    ["queries", "query"],
    ["migrations", "migration"],
    ["backfills", "backfill"],
    ["impact", "migration"],
  ]) {
    await page.goto(base + "/playground/?demo=" + demo);
    await expectDemo(demo, view);
    await page.reload();
    await expectDemo(demo, view);
  }
  await expectImpact();
  await page.click("[data-view=backfill]");
  await expectDemo("backfills", "backfill");
  await page.goBack();
  await expectImpact();
  await page.goForward();
  await expectDemo("backfills", "backfill");
  await page.goto(base + "/playground/?source=readme&demo=invalid#example");
  await expectDemo("queries", "query");
  await page.click("[data-view=migration]");
  await expectDemo("migrations", "migration");
  assert.equal(
    page.url(),
    base + "/playground?source=readme&demo=migrations#example",
  );
  await page.click("[data-view=backfill]");
  await expectDemo("backfills", "backfill");
  await page.goBack();
  await expectDemo("migrations", "migration");
  await page.goForward();
  await expectDemo("backfills", "backfill");
  await page.click("[data-view=query]");
  await expectDemo("queries", "query");
  await page.close();
});

test("renaming a result column breaks app.ts until its caller is updated", async () => {
  const page = await playground(desktop);
  const caller = page.locator("#importCode");
  assert.match(await caller.innerText(), /row\.label/);
  assert.equal(await page.locator("#importCode .invalid").count(), 0);
  await page.click("#tryRename");
  await page.waitForSelector("#importCode .invalid");
  assert.equal(await read(page, "#importCode .invalid"), "label");
  assert.equal(await read(page, "#typeStatus"), "1 TypeScript error");
  assert.match(await read(page, "#tsError p"), /'label' does not exist/);
  assert.equal(await page.isVisible("#tryRename"), false);
  await page.locator("#results th.highlight").getByText("title").waitFor();
  await page
    .getByRole("button", { name: "Update app.ts to row.title" })
    .click();
  await caller.filter({ hasText: "row.title" }).waitFor();
  assert.equal(await page.locator("#importCode .invalid").count(), 0);
  assert.equal(await page.locator("#tsError > *").count(), 0);
  await page.click("#restore");
  await caller.filter({ hasText: "row.label" }).waitFor();
  assert.equal(await page.locator("#importCode .invalid").count(), 0);
  assert.equal(await page.isVisible("#tryRename"), true);
  // Dropping the alias offers the column that took its place.
  await edit(page, "#editor", "SELECT id, name, workspace_id FROM events");
  await page
    .getByRole("button", { name: "Update app.ts to row.name" })
    .waitFor();
  await page.close();
});

test("Enter runs a query, and only sample tables run on edit", async () => {
  const page = await playground(desktop);
  await page.evaluate(() => {
    const request = window.demoRequest;
    window.runs = [];
    window.demoRequest = (payload) => {
      if (payload.action === "run") window.runs.push(payload.sql);
      return request(payload);
    };
  });
  await page.fill("#params input", "42");
  await page.keyboard.press("Enter");
  await page.getByText("1 row", { exact: true }).waitFor();
  // Enter replaces the pending automatic run instead of adding to it.
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => window.runs.length), 1);
  const unbounded = "SELECT number AS n FROM system.numbers LIMIT 3";
  await edit(page, "#editor", unbounded);
  await page.locator("#types").filter({ hasText: "n: bigint" }).waitFor();
  await page.locator("#results").getByText("Run the query").waitFor();
  assert.equal(await page.evaluate(() => window.runs.length), 1);
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.getByText("3 rows", { exact: true }).waitFor();
  assert.equal(await read(page, "#editor .cm-content"), unbounded);
  await page.close();
});

test("Reset asks before it discards changes", async () => {
  const page = await playground(desktop);
  const asked = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    return dialog.dismiss();
  });
  await page.click("#tryRename");
  await page.click("#reset");
  assert.equal(asked.length, 1);
  assert.match(await read(page, "#editor .cm-content"), /AS title/);
  await page.close();
  const clean = await playground(desktop);
  clean.on("dialog", (dialog) => {
    asked.push(dialog.message());
    return dialog.dismiss();
  });
  await Promise.all([clean.waitForEvent("load"), clean.click("#reset")]);
  assert.equal(asked.length, 1);
  await clean.close();
});

test("the walkthrough needs one button from the first change to the sandbox", async () => {
  const page = await playground(desktop, "?demo=migrations");
  const affected = () => texts(page, "#guidePanel li");
  const next = async (label) => {
    assert.equal(await read(page, "#guideNext"), label);
    await page.click("#guideNext");
    await settled(page);
  };
  // Nothing else on the screen can change the schema.
  assert.deepEqual(
    await page
      .locator("#migration")
      .locator("button:visible, select:visible, [contenteditable=true]:visible")
      .evaluateAll((nodes) => nodes.map((n) => n.id)),
    ["modeToggle", "guideNext"],
  );
  await next("Widen the column");
  assert.equal(
    await read(page, "#fileEditor .cm-changed"),
    "duration_ms UInt64,",
  );
  assert.deepEqual(await affected(), [
    "commands/record-span.sql broken spans.duration_ms expects UInt64, got UInt32",
    "commands/import-spans.ts type error Type 'number' is not assignable to type 'bigint'.",
    "commands/import-spans.sql changed duration_ms: number → bigint",
    "queries/observability/latency-percentiles.sql changed latency_ms: ReadonlyArray<number> → ReadonlyArray<bigint>",
    "queries/observability/slow-traces.sql changed slowest_ms: number → bigint",
  ]);
  await next("Repair the insert");
  assert.deepEqual(
    (await affected()).filter((t) => /broken|type error/.test(t)).length,
    2,
  );
  await next("Repair the callers");
  assert.doesNotMatch(await read(page, "#guidePanel"), /broken|type error/);
  await next("See the migration");
  assert.equal(
    await read(page, "#guidePanel pre"),
    "ALTER TABLE spans MODIFY COLUMN duration_ms UInt64;",
  );
  assert.match(await read(page, "#guidePanel"), /--allow-rewrite/);
  await next("Apply to the sandbox");
  await page.waitForSelector("#guideRows td.highlight");
  assert.equal(
    (await heads(page, "#guideRows th.highlight"))[0],
    "duration_ms UInt64",
  );
  assert.equal(await page.isVisible("#preview"), false);
  await next("Try your own change");
  assert.equal(await page.isVisible("#guide"), false);
  assert.ok(await page.isVisible("#scenario"));
  assert.match(await page.innerText("#log"), /duration_ms UInt64/);
  // The applied schema no longer holds the text these examples edit.
  const disabled = (id) =>
    page.locator(`#scenario option[value="${id}"]`).isDisabled();
  assert.equal(await disabled("syntax-error"), true);
  assert.equal(await disabled("add-column"), false);
  await page.close();
});

test("switching to the walkthrough keeps edits made in the full editor", async () => {
  const page = await playground(desktop, "?demo=impact");
  await scenario(page, "add-column");
  await page.click("#modeToggle");
  await settled(page);
  assert.equal(await read(page, "#guideNext"), "Widen the column");
  assert.match(await read(page, "#guidePanel"), /^Nothing affected yet/);
  await page.click("#modeToggle");
  await settled(page);
  await tab(page, "plan");
  assert.equal(
    await page.textContent("#planBody pre.sql"),
    "ALTER TABLE events ADD COLUMN region String;",
  );
  await page.close();
});

// D2 to D5 make one change in the full editor on one page, in order.
let guided;
test("D2: widening spans.duration_ms reports the worker's statuses and types", async () => {
  guided = await playground(desktop, "?demo=impact");
  await scenario(guided, "widen-duration");
  assert.equal(await guided.inputValue("#file"), "schema/spans.sql");
  assert.equal(
    await read(guided, "#summary"),
    "3 changed · 1 broken · 0 fixed · 0 affected views · 1 TypeScript error",
  );
  assert.equal(
    await read(guided, "#impactPanel .objects"),
    "spans changed duration_ms UInt32 → UInt64",
  );
  const shown = await contracts(guided);
  assert.equal(shown["commands/import-spans.sql"], "Bulk insert · changed");
  assert.equal(shown["commands/record-span.sql"], "Single insert · broken");
  assert.equal(
    shown["queries/observability/latency-percentiles.sql"],
    "Query · changed",
  );
  assert.equal(
    shown["queries/observability/slow-traces.sql"],
    "Query · changed",
  );
  assert.equal(
    shown["queries/observability/error-rate.sql"],
    "Query · unchanged",
  );
  assert.equal(
    Object.values(shown).filter((s) => !s.endsWith("unchanged")).length,
    4,
  );
  const slow = await expand(guided, "queries/observability/slow-traces.sql");
  assert.match(slow.before, /slowest_ms UInt32 number/);
  assert.match(slow.after, /slowest_ms UInt64 bigint/);
  assert.match(slow.after, /thresholdMs UInt32 number/);
  assert.equal(
    slow.caller,
    "TS queries/observability/slow-traces.ts type-checks",
  );
  const latency = await expand(
    guided,
    "queries/observability/latency-percentiles.sql",
  );
  assert.match(
    latency.after,
    /latency_ms Array\(UInt64\) ReadonlyArray<bigint>/,
  );
  const record = await expand(guided, "commands/record-span.sql");
  assert.match(record.before, /durationMs UInt32 number/);
  assert.equal(
    record.after,
    "After · your edit CB1002 spans.duration_ms expects UInt64, got UInt32",
  );
  assert.equal(
    record.caller,
    "TS commands/record-span.ts not checked The SQL has no valid contract.",
  );
  const bulk = await expand(guided, "commands/import-spans.sql");
  assert.match(bulk.after, /duration_ms UInt64 bigint/);
  assert.equal(
    bulk.caller,
    "TS commands/import-spans.ts 1 TypeScript error Type 'number' is not assignable to type 'bigint'.",
  );
});

test("D3: repairing the binding and the callers clears the errors", async () => {
  await repair(guided, "widen-duration", "repair-binding");
  assert.equal(await guided.inputValue("#file"), "commands/record-span.sql");
  assert.equal(
    (await contracts(guided))["commands/record-span.sql"],
    "Single insert · fixed",
  );
  assert.equal(
    await read(guided, "#summary"),
    "3 changed · 0 broken · 1 fixed · 0 affected views · 2 TypeScript errors",
  );
  assert.equal(await read(guided, "#callerName"), "commands/record-span.ts");
  assert.equal(await read(guided, "#callerState"), "1 TypeScript error");
  assert.equal(
    await read(guided, "#callerDiagnostics"),
    "TS2322 line 6 · Type 'number' is not assignable to type 'bigint'.",
  );
  assert.equal(
    await read(guided, "#callerEditor .cm-diagnostic"),
    "durationMs",
  );
  await repair(guided, "repair-binding", "repair-callers");
  assert.equal(await read(guided, "#callerState"), "Type-checks");
  assert.equal(await guided.isVisible("#callerDiagnostics"), false);
  assert.equal(await guided.locator(".cm-diagnostic").count(), 0);
  assert.equal(
    (await expand(guided, "commands/import-spans.sql")).caller,
    "TS commands/import-spans.ts type-checks",
  );
  assert.equal(
    (await expand(guided, "commands/record-span.sql")).caller,
    "TS commands/record-span.ts type-checks",
  );
});

test("D4: the Migration tab shows the widening, its warning and flags", async () => {
  await tab(guided, "plan");
  assert.equal(await guided.getAttribute("#tab-plan", "aria-selected"), "true");
  assert.equal(
    await guided.textContent("#planBody pre.sql"),
    "ALTER TABLE spans MODIFY COLUMN duration_ms UInt64;",
  );
  assert.deepEqual(await texts(guided, "#planBody .risks li"), [
    "Warning spans.duration_ms: UInt32 → UInt64 can rewrite stored data and change query results.",
  ]);
  assert.deepEqual(await planFacts(guided), [
    [
      "breaking",
      "rewrite",
      "--allow-rewrite --confirm <token>",
      "Runs in sandbox Lossless integer widening. Values are cast on read here, with no rewrite. MergeTree rewrites the column.",
    ],
  ]);
  assert.equal(await guided.isEnabled("#apply"), true);
  assert.equal(
    await read(guided, "#applyNote"),
    "Runs this statement against the sandbox rows.",
  );
});

test("D5: applying, then running slow-traces, reads bigint from the sandbox", async () => {
  await guided.click("#apply");
  await guided
    .locator("#log")
    .filter({ hasText: "ALTER TABLE spans MODIFY COLUMN duration_ms UInt64;" })
    .waitFor();
  await settled(guided);
  assert.equal(await read(guided, "#summary"), unchangedSummary);
  assert.match(await read(guided, "#planBody"), /^No schema changes/);
  assert.equal(await guided.isEnabled("#apply"), false);
  assert.equal(await read(guided, "#changedTitle"), "spans in the sandbox");
  assert.equal(
    (await heads(guided, "#changedRows th.highlight"))[0],
    "duration_ms UInt64",
  );
  await guided.selectOption("#file", "queries/observability/slow-traces.sql");
  await guided.click("#runFile");
  await guided.waitForSelector("#runRows td");
  assert.deepEqual(await heads(guided, "#runRows th"), [
    "trace_id string",
    "slowest_ms bigint",
  ]);
  assert.deepEqual(await texts(guided, "#runRows td"), [
    "cd34",
    "560",
    "ab12",
    "84",
  ]);
  // Chapter 01's Widened column example reads the same sandbox.
  await guided.click("[data-view=query]");
  await guided.getByRole("button", { name: "Widened column" }).click();
  await guided.waitForSelector('#results[aria-busy="false"] td');
  assert.match(await guided.innerText("#types"), /slowest_ms: bigint/);
  assert.equal(
    (await heads(guided, "#results th.highlight"))[0],
    "slowest_ms bigint",
  );
  await guided.close();
});

test("D6: renaming events.name is preview only and the sandbox keeps its values", async () => {
  const page = await playground(desktop);
  await page.waitForSelector('#results[aria-busy="false"] td');
  const before = await page.innerText("#results");
  assert.equal(await page.locator("#results tr").count(), 5);
  await page.evaluate(() => {
    const request = window.demoRequest;
    window.actions = [];
    window.demoRequest = (payload) => {
      window.actions.push(payload.action);
      return request(payload);
    };
  });
  await page.click("[data-view=migration]");
  await page.click("#modeToggle");
  await scenario(page, "rename-name");
  const shown = await contracts(page);
  assert.equal(shown["queries/get-stats.sql"], "Query · broken");
  assert.equal(shown["queries/get_events.sql"], "Query · broken");
  assert.equal(shown["commands/insert-event.sql"], "Single insert · broken");
  assert.equal(shown["commands/insert-events.sql"], "Bulk insert · broken");
  assert.equal(
    await read(page, "#summary"),
    "0 changed · 4 broken · 0 fixed · 0 affected views",
  );
  await tab(page, "plan");
  assert.equal(
    await page.textContent("#planBody .refused pre"),
    "events.name: Possible rename. Specify --rename events.name=display_name or use --no-rename to drop and add.",
  );
  assert.equal(
    await read(page, "#planBody .renames legend"),
    "What happened to events.name?",
  );
  assert.deepEqual(await texts(page, "#planBody .renames button"), [
    "Rename to display_name",
    "Drop and add",
  ]);
  assert.equal(await page.isEnabled("#apply"), false);
  await page.getByRole("button", { name: "Rename to display_name" }).click();
  await settled(page);
  assert.match(
    await read(page, "#planBody .choice"),
    /--rename events.name=display_name/,
  );
  assert.equal(
    await page.textContent("#planBody pre.sql"),
    "ALTER TABLE events RENAME COLUMN name TO display_name;",
  );
  assert.deepEqual(await planFacts(page), [
    [
      "breaking",
      "none",
      "None",
      "Preview only Existing rows here would read empty values under the new name. MergeTree keeps the values.",
    ],
  ]);
  assert.equal(await page.isEnabled("#apply"), false);
  assert.equal(
    await read(page, "#applyNote"),
    "Unavailable: 1 statement is preview only in this browser sandbox.",
  );
  await page.evaluate(() => document.getElementById("apply").click());
  assert.ok(!(await page.evaluate(() => window.actions)).includes("apply"));
  await page.click("[data-view=query]");
  await page.click("#run");
  await page.waitForSelector('#results[aria-busy="false"] td');
  assert.equal(await page.innerText("#results"), before);
  await page.click("[data-output=contents]");
  assert.deepEqual(
    (await heads(page, "#contents th")).map((t) => t.split(" ")[0]),
    ["id", "workspace_id", "name"],
  );
  await page.click("[data-view=migration]");
  dropPage = page;
});

let dropPage;
test("D7: dropping instead of renaming is destructive and preview only", async () => {
  const page = dropPage;
  await page.click("#planBody .choice .link");
  await settled(page);
  await page.getByRole("button", { name: "Drop and add" }).click();
  await settled(page);
  assert.match(await read(page, "#planBody .choice"), /--no-rename/);
  assert.equal(
    await page.textContent("#planBody pre.sql"),
    "ALTER TABLE events DROP COLUMN name;\nALTER TABLE events ADD COLUMN display_name String;",
  );
  assert.deepEqual(await texts(page, "#planBody .risks li"), [
    "Warning events.name: stored values will be lost.",
  ]);
  const [drop, add] = await planFacts(page);
  assert.deepEqual(drop, [
    "breaking",
    "destructive",
    "--allow-destructive --confirm <token>",
    "Preview only Values here would survive and reappear if the column were added again. MergeTree destroys them.",
  ]);
  assert.match(add[3], /^Runs in sandbox/);
  assert.equal(await page.isEnabled("#apply"), false);
  assert.ok(!(await page.evaluate(() => window.actions)).includes("apply"));
  await page.close();
});

test("D8: a defaulted column is preview only, a plain column applies and backfills", async () => {
  const page = await playground(desktop, "?demo=impact");
  await scenario(page, "add-column-default");
  assert.equal(await read(page, "#summary"), unchangedSummary);
  await tab(page, "plan");
  assert.equal(
    await page.textContent("#planBody pre.sql"),
    "ALTER TABLE events ADD COLUMN region String DEFAULT 'eu';",
  );
  assert.deepEqual(await texts(page, "#planBody .risks li"), [
    "Warning events.region: historical rows may read the default.",
  ]);
  assert.match((await planFacts(page))[0][3], /^Preview only/);
  assert.equal(await page.isEnabled("#apply"), false);
  await scenario(page, "add-column");
  assert.equal(
    await page.textContent("#planBody pre.sql"),
    "ALTER TABLE events ADD COLUMN region String;",
  );
  assert.equal(await page.locator("#planBody .risks").count(), 0);
  assert.deepEqual(await planFacts(page), [
    [
      "additive",
      "none",
      "None",
      "Runs in sandbox Existing rows read the type's empty value, as they do on MergeTree.",
    ],
  ]);
  await page.click("#apply");
  await page
    .locator("#log")
    .filter({ hasText: "ALTER TABLE events ADD COLUMN region String;" })
    .waitFor();
  assert.equal(await read(page, "#changedTitle"), "events in the sandbox");
  assert.equal(
    (await heads(page, "#changedRows th.highlight"))[0],
    "region String",
  );
  const regions = await texts(page, "#changedRows td.highlight");
  assert.equal(regions.length, 6);
  assert.deepEqual([...new Set(regions)], [""]);
  // Chapter 03 copies the applied column.
  await page.click("[data-view=backfill]");
  await edit(
    page,
    "#batchEditor",
    "INSERT INTO event_history SELECT id, name, region FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
  );
  await page.click("#batch");
  await page.getByText("Resume backfill", { exact: true }).click();
  await page.getByRole("button", { name: "Run again", exact: true }).waitFor();
  assert.equal(
    await read(page, "#range"),
    "Verified · All rows match the source",
  );
  assert.equal(await page.locator("#copied td:first-child").count(), 5);
  assert.deepEqual(
    (await heads(page, "#copied th")).map((t) => t.split(" ")[0]),
    ["id", "name", "region"],
  );
  assert.match(
    await page.innerText("#terminal"),
    /paused · 1\/2 batches[\s\S]*resume event_history[\s\S]*verified · 2\/2 batches/,
  );
  // A finished job can start over, with different SQL, without a reload.
  await edit(
    page,
    "#batchEditor",
    "INSERT INTO event_history SELECT id FROM events WHERE id >= {from:UInt64} AND id < {to:UInt64}",
  );
  await page.click("#batch");
  await page.getByText("Resume backfill", { exact: true }).waitFor();
  assert.deepEqual(await heads(page, "#copied th"), ["id"]);
  assert.equal(await page.locator("#copied td").count(), 2);
  await page.close();
});

// D9 to D13 only preview, so they share one page.
let reader;
test("D9: widening usage_events.units reviews the view and shows the refusal", async () => {
  reader = await playground(desktop, "?demo=impact");
  await scenario(reader, "widen-units");
  const shown = await contracts(reader);
  for (const file of ["daily-usage", "invoice", "top-consumers"])
    assert.equal(
      shown["queries/billing/" + file + ".sql"],
      "Query · unchanged",
    );
  assert.equal(shown["queries/billing/recent-usage.sql"], "Query · changed");
  assert.equal(
    await read(reader, "#summary"),
    "1 changed · 0 broken · 0 fixed · 1 affected view",
  );
  assert.equal(
    await read(reader, "#impactPanel .views"),
    "usage_peaks_mv usage_events → usage_peaks Review peak UInt64 → UInt32 destination",
  );
  await tab(reader, "plan");
  assert.equal(
    await reader.textContent("#planBody .refused pre"),
    "usage_peaks_mv: View transformation changed. Review historical results and use --preserve-history --allow-destructive or create a side-by-side view.",
  );
  assert.equal(await reader.locator("#planBody pre.sql").count(), 0);
  assert.equal(await reader.isEnabled("#apply"), false);
  assert.equal(
    await read(reader, "#applyNote"),
    "Unavailable: the planner refused this schema.",
  );
  await tab(reader, "impact");
});

test("D10: invalid schemas show the real message, an inline marker and no result", async () => {
  // A request in flight marks the previous result as outdated.
  await reader.evaluate(() => {
    const request = window.demoRequest;
    const gate = new Promise((resolve) => (window.openGate = resolve));
    window.demoRequest = async (payload) => {
      if (payload.action === "impact") await gate;
      return request(payload);
    };
    window.restoreRequest = () => (window.demoRequest = request);
  });
  await reader.selectOption("#scenario", "syntax-error");
  assert.equal(await reader.getAttribute("#preview", "aria-busy"), "true");
  assert.ok(await reader.locator("#preview.stale").count());
  assert.equal(await read(reader, "#previewState"), "Checking…");
  assert.equal(
    await read(reader, "#summary"),
    "Outdated · checking your edit…",
  );
  assert.equal(await reader.isEnabled("#apply"), false);
  await reader.evaluate(() => {
    window.openGate();
    window.restoreRequest();
  });
  await settled(reader);
  assert.equal(await read(reader, "#previewState"), "Analysis failed");
  assert.match(
    await read(reader, "#summary"),
    /^error schema\/spans\.sql: CB2001 Syntax error at line 5, column 5\. Expected one of: /,
  );
  assert.equal(await reader.locator("#impactPanel .fileRow").count(), 0);
  assert.equal(await reader.locator("#impactPanel .status").count(), 0);
  assert.equal(
    await read(reader, "#impactPanel .callout h4"),
    "The edited schema was rejected",
  );
  assert.equal(await reader.isEnabled("#apply"), false);
  assert.equal(await reader.inputValue("#file"), "schema/spans.sql");
  const marker = async () =>
    reader
      .locator("#fileEditor .cm-diagnostic")
      .evaluate((mark) => [
        mark.textContent,
        [...mark.closest(".cm-content").children].indexOf(
          mark.closest(".cm-line"),
        ) + 1,
      ]);
  assert.deepEqual(await marker(), ["attributes", 5]);
  assert.match(
    await read(reader, "#fileDiagnostics"),
    /^CB2001 line 5 · Syntax error at line 5, column 5/,
  );
  // Byte offsets from the worker land on the same token after non-ASCII text.
  const broken = applyScenario(sampleProject().files, "syntax-error")[
    "schema/spans.sql"
  ];
  await edit(reader, "#fileEditor", "-- Durée ✓ 🚀\n" + broken);
  await settled(reader);
  assert.deepEqual(await marker(), ["attributes", 6]);
  await scenario(reader, "default-now");
  assert.equal(
    await reader.textContent("#impactPanel .callout pre"),
    "Unsupported embedded replay. Not supported: non-literal DEFAULT (created_at).",
  );
  assert.equal(await reader.inputValue("#file"), "schema/events.sql");
  assert.equal(await reader.locator(".cm-diagnostic").count(), 0);
  assert.equal(
    await read(reader, "#fileDiagnostics"),
    "CB2001 Unsupported embedded replay. Not supported: non-literal DEFAULT (created_at).",
  );
  assert.equal(await reader.locator("#impactPanel .fileRow").count(), 0);
  await tab(reader, "plan");
  assert.equal(await read(reader, "#planBody h4"), "No migration");
  assert.equal(await reader.isEnabled("#apply"), false);
  await scenario(reader, "key-type");
  assert.equal(
    await reader.textContent("#planBody .refused pre"),
    "events.id: rebuild_required: key column changed. Create a replacement and verify a backfill.",
  );
  assert.equal(
    await read(reader, "#planBody .refused p"),
    "Code rebuild_required · target events.id",
  );
  assert.equal(await reader.isEnabled("#apply"), false);
  await tab(reader, "impact");
  assert.equal(
    (await contracts(reader))["commands/insert-event.sql"],
    "Single insert · broken",
  );
});

test("a slow older response never replaces a newer one", async () => {
  await reader.evaluate(() => {
    const request = window.demoRequest;
    let first = true;
    window.demoRequest = async (payload) => {
      if (payload.action === "impact" && first) {
        first = false;
        const response = await request(payload);
        await new Promise((resolve) => (window.releaseOld = resolve));
        return response;
      }
      return request(payload);
    };
    window.restoreRequest = () => (window.demoRequest = request);
  });
  await reader.selectOption("#scenario", "widen-units");
  await reader.waitForFunction(() => window.releaseOld);
  await scenario(reader, "add-column");
  assert.equal(await read(reader, "#summary"), unchangedSummary);
  await reader.evaluate(() => {
    window.releaseOld();
    window.restoreRequest();
  });
  // Let the stale answer resolve, then confirm it was ignored.
  await reader.evaluate(() => new Promise((r) => setTimeout(r, 0)));
  assert.equal(await read(reader, "#summary"), unchangedSummary);
  await tab(reader, "plan");
  assert.equal(
    await reader.textContent("#planBody pre.sql"),
    "ALTER TABLE events ADD COLUMN region String;",
  );
  await tab(reader, "impact");
});

test("D11: a rejected worker request shows an error state and no statuses", async () => {
  await reader.evaluate(() => {
    const request = window.demoRequest;
    window.demoRequest = (payload) =>
      payload.action === "impact"
        ? Promise.reject(Error("Editor unavailable"))
        : request(payload);
    window.restoreRequest = () => (window.demoRequest = request);
  });
  await scenario(reader, "widen-duration");
  assert.equal(await read(reader, "#summary"), "error Editor unavailable");
  assert.equal(await read(reader, "#previewState"), "Analysis failed");
  assert.equal(
    await reader.locator("#impactPanel .status, #planBody .status").count(),
    0,
  );
  assert.equal(await reader.locator(".fileRow").count(), 0);
  assert.equal(await reader.isEnabled("#apply"), false);
  assert.equal(
    await read(reader, "#applyNote"),
    "Unavailable: the analysis failed.",
  );
  assert.equal(
    await reader.textContent("#report"),
    "No report. The request failed: Editor unavailable",
  );
  await reader.evaluate(() => window.restoreRequest());
});

test("D12: the CLI report tab matches the CLI for the same scenario", async () => {
  await scenario(reader, "widen-duration");
  await tab(reader, "report");
  const sample = sampleProject();
  const dir = mkdtempSync(join(tmpdir(), "clickbox-browser-"));
  try {
    writeProject(dir, {
      migrations: sample.migrations,
      files: applyScenario(sample.files, "widen-duration"),
    });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("CLICKBOX_")),
    );
    const cli = spawnSync(
      process.execPath,
      [
        join(site, "../packages/cli/dist/index.js"),
        "check",
        "-p",
        dir,
        "--source",
        "desired",
        "--compare",
        "history",
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    const expected = (cli.stdout || cli.stderr).trimEnd();
    assert.match(expected, /^history → desired\n/);
    assert.equal(await reader.textContent("#report"), expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(
    await read(reader, "#reportPanel .caption"),
    /^Rendered from this browser analysis by the report code the CLI uses/,
  );
});

test("D13: tabs and file rows work by keyboard and statuses are text", async () => {
  await reader.focus("#tab-report");
  const active = () => reader.evaluate(() => document.activeElement.id);
  const selected = () =>
    reader.locator("#preview [aria-selected=true]").getAttribute("id");
  for (const [key, id] of [
    ["ArrowRight", "tab-impact"],
    ["ArrowRight", "tab-plan"],
    ["End", "tab-report"],
    ["Home", "tab-impact"],
    ["ArrowLeft", "tab-report"],
    ["ArrowLeft", "tab-plan"],
    ["Home", "tab-impact"],
  ]) {
    await reader.keyboard.press(key);
    assert.equal(await active(), id, key);
    assert.equal(await selected(), id, key);
  }
  assert.notEqual(
    await reader.evaluate(
      () => getComputedStyle(document.activeElement).outlineStyle,
    ),
    "none",
  );
  assert.equal(await reader.isVisible("#impactPanel"), true);
  assert.equal(await reader.isVisible("#planPanel"), false);
  assert.deepEqual(
    await reader
      .locator("#preview [role=tab]")
      .evaluateAll((tabs) => tabs.map((t) => t.tabIndex)),
    [0, -1, -1],
  );
  await reader.keyboard.press("Tab");
  assert.equal(await active(), "impactPanel");
  await reader.keyboard.press("Tab");
  const row = await reader.evaluate(() => [
    document.activeElement.className,
    document.activeElement.querySelector(".path")?.textContent,
    document.activeElement.getAttribute("aria-expanded"),
  ]);
  assert.equal(row[0], "fileRow");
  const detail = detailId(row[1]);
  await reader.keyboard.press("Enter");
  assert.equal(await reader.isVisible(detail), row[2] === "false");
  await reader.keyboard.press(" ");
  assert.equal(await reader.isVisible(detail), row[2] === "true");
  const statuses = await texts(reader, "#impactPanel .fileRow .status");
  assert.equal(statuses.length, 14);
  for (const s of statuses)
    assert.ok(
      [
        "unchanged",
        "changed",
        "broken",
        "fixed",
        "invalid",
        "indeterminate",
      ].includes(s),
      s,
    );
  assert.equal(await reader.getAttribute("#summary", "role"), "status");
  assert.equal(await reader.getAttribute("#summary", "aria-live"), "polite");
  await reader.close();
});

const phones = [
  ["iPhone 13", devices["iPhone 13"]],
  ["Pixel 7", devices["Pixel 7"]],
  ...[320, 375, 768].map((width) => [
    width + " px",
    {
      viewport: { width, height: 800 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    },
  ]),
];
for (const [name, device] of phones)
  test(
    "M1–M4 on " + name + ": no overflow, walkthrough by tap, two downloads",
    async () => {
      const context = await newContext(device);
      try {
        const page = await playground(context, "?demo=impact");
        for (const id of ["plan", "report", "impact"]) {
          await tab(page, id, true);
          assert.equal(await overflow(page), 0, id);
        }
        await scenario(page, "widen-duration");
        const small = await page
          .locator(
            "#modeToggle, #preview [role=tab], #impactPanel .fileRow:visible, #impactPanel .more, #revertAll, #scenario",
          )
          .evaluateAll((nodes) =>
            nodes
              .filter((n) => n.getBoundingClientRect().height < 44)
              .map((n) => n.id || n.className || n.textContent),
          );
        assert.deepEqual(small, []);
        const record = page.locator("#impactPanel .fileRow", {
          has: page.locator(".path", { hasText: "commands/record-span.sql" }),
        });
        await record.tap();
        const halves = await page
          .locator(detailId("commands/record-span.sql") + " .half")
          .evaluateAll((n) => n.map((h) => h.getBoundingClientRect().toJSON()));
        if (device.viewport.width <= 600)
          assert.ok(halves[1].top >= halves[0].bottom, "before/after stack");
        assert.equal(await overflow(page), 0);
        await page.locator("#modeToggle").tap();
        await settled(page);
        for (let step = 0; step < 5; step++) {
          const next = page.locator("#guideNext");
          assert.ok((await next.boundingBox()).height >= 44);
          await next.tap();
          await settled(page);
          assert.equal(await overflow(page), 0, "step " + step);
        }
        await page.waitForSelector("#guideRows td");
        await page.locator("#guideNext").tap();
        for (const id of ["plan", "report", "impact"]) {
          await tab(page, id, true);
          assert.equal(await overflow(page), 0, id);
        }
        for (const view of ["query", "backfill"]) {
          await page.locator("[data-view=" + view + "]").tap();
          assert.equal(await overflow(page), 0, view);
        }
        // M3: type hints open on tap.
        await page.locator("[data-view=query]").tap();
        await page.waitForSelector('#results[aria-busy="false"] td');
        await page.locator("#importCode [tabindex]").first().tap();
        assert.equal(await page.isVisible("#typeHint"), true);
        if (local) {
          assert.equal(traffic.get(context).downloads.length, 2);
          assert.equal(traffic.get(context).workers, 1);
        }
      } finally {
        await context.close();
      }
    },
  );

test(
  "M5: a cold ?demo=impact link renders the baseline before the engine is ready",
  {
    skip,
  },
  async () => {
    const context = await newContext(devices["iPhone 13"]);
    try {
      const release = hold(context, "/worker.js");
      const page = await context.newPage();
      await page.goto(base + "/playground/?demo=impact", {
        waitUntil: "commit",
      });
      await page.waitForSelector("#loading", { state: "hidden" });
      assert.equal(await page.innerText("#status"), "Starting…");
      assert.equal(traffic.get(context).downloads.length, 0);
      assert.equal(await read(page, "#summary"), unchangedSummary);
      assert.equal(await read(page, "#engine"), "26.5.1.1");
      assert.equal(
        await read(page, "#impactPanel .more"),
        "Show 14 unchanged files",
      );
      assert.equal(await read(page, "#previewState"), "Current");
      release();
      await page.waitForSelector("#status.ok", { state: "attached" });
      assert.equal(traffic.get(context).downloads.length, 2);
    } finally {
      await context.close();
    }
  },
);

test(
  "phones and tablets skip the warm-up but load the runtime in the playground",
  {
    skip,
  },
  async () => {
    for (const device of [
      devices["iPhone 13"],
      devices["Pixel 7"],
      { ...devices["Desktop Safari"], hasTouch: true, isMobile: false },
    ]) {
      const context = await newContext(device);
      try {
        const page = await context.newPage();
        await page.goto(base, { waitUntil: "load" });
        // The warm-up runs from an idle callback queued at load. Wait for a later one.
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestIdleCallback(resolve, { timeout: 2500 }),
            ),
        );
        assert.equal(await page.locator("link[rel=prefetch]").count(), 0);
        assert.deepEqual(traffic.get(context).downloads, [], device.userAgent);
        await page.goto(base + "/playground/");
        await page.waitForSelector("#status.ok", { state: "attached" });
        assert.equal(traffic.get(context).downloads.length, 2);
      } finally {
        await context.close();
      }
    }
  },
);

test("homepage client tabs hydrate and support keyboard selection", async () => {
  const page = await desktop.newPage();
  await page.goto(base);
  await page.click("#promise-tab");
  await page.waitForSelector('#promise-tab[aria-selected="true"]');
  assert.match(await page.innerText("#client"), /loadEvents/);
  await page.keyboard.press("ArrowLeft");
  await page.waitForSelector('#effect-tab[aria-selected="true"]:focus');
  assert.match(await page.innerText("#client"), /Effect/);
  await page.close();
});

test("home editor checks the latest SQL and restores playback", async () => {
  const page = await desktop.newPage();
  try {
    await page.goto(base);
    await page.waitForSelector("#diagnostic span");
    await page.click("#edit");
    await edit(
      page,
      "#sql-editor",
      "SELECT id AS latest, name FROM events WHERE workspace_id = {workspaceId:UInt64}",
    );
    await page.waitForSelector('#diagnostic span:has-text("latest")', {
      timeout: 8000,
    });
    await page.click("#edit");
    await page.waitForSelector("#sql-editor .cm-editor", { state: "detached" });
    assert.doesNotMatch(await read(page, "#diagnostic"), /latest/);
  } finally {
    await page.close();
  }
});

test("docs examples support keyboard selection and the search shortcut", async () => {
  const page = await desktop.newPage();
  try {
    await page.goto(base + "/docs/");
    await page.waitForSelector("#app #example-tabs");
    await page.click("#example-tab-0");
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector('#example-tab-1[aria-selected="true"]:focus', {
      timeout: 3000,
    });
    assert.ok(await page.isVisible("#sample-1"));
    assert.ok(await page.isHidden("#sample-0"));
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector("dialog input:focus", { timeout: 3000 });
  } finally {
    await page.close();
  }
});

test("docs search opens on demand, follows a result and resets", async () => {
  const page = await desktop.newPage();
  await page.goto(base + "/docs/");
  await page.click("#search");
  await page.fill("dialog input", "typed sql imports");
  await page.waitForSelector('#hits a:first-child[href="/docs/imports"]');
  await page.keyboard.press("Enter");
  await page.waitForSelector('article[data-guide="imports"]');
  await page.click("#search");
  assert.equal(await page.inputValue("dialog input"), "");
  await page.close();
});

test("old docs links open the page and section that replaced them", async () => {
  const page = await desktop.newPage();
  try {
    for (const [old, path] of [
      ["#getting-started", "/docs/getting-started"],
      ["#checks/check-offline", "/docs/checks#check-offline"],
      ["#migrations/supported-sql", "/docs/migration-reference#supported-sql"],
      ["#migrations/detect-and-repair-drift", "/docs/drift"],
      ["#cli/bench", "/docs/cli#bench"],
      ["#cli/run-comparisons", "/docs/benchmarks#compare-two-versions"],
    ]) {
      await page.goto("about:blank");
      await page.goto(base + "/docs/" + old, { waitUntil: "commit" });
      await page.waitForURL(base + path);
      const hash = path.split("#")[1];
      await page.waitForSelector(hash ? `article [id="${hash}"]` : "article");
    }
  } finally {
    await page.close();
  }
});

test("a link to a section in another guide scrolls to it", async () => {
  const page = await desktop.newPage();
  try {
    await page.goto(base + "/docs/migrations");
    await page.waitForSelector("#code-hint", { state: "attached" });
    await page.click(
      'article a[href="/docs/migration-reference#supported-sql"]',
    );
    await page.waitForSelector('article[data-guide="migration-reference"]');
    await page.waitForFunction(() => {
      const top = document
        .querySelector("#supported-sql")
        .getBoundingClientRect().top;
      return top >= 0 && top < 100;
    });
    assert.equal(
      await page.getAttribute('link[rel="canonical"]', "href"),
      "https://clickbox.dev/docs/migration-reference",
    );
    assert.equal(await page.title(), "Migration reference · Clickbox docs");
    assert.equal(
      await page.getAttribute("nav .active", "href"),
      "/docs/migration-reference",
    );
  } finally {
    await page.close();
  }
});

test("query columns stay readable without horizontal scrolling", async () => {
  const page = await playground(desktop);
  await page.selectOption("#tables", "usage_events");
  const toggle = page.getByRole("button", { name: "6 columns", exact: true });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("#fields dd");
  assert.deepEqual(await texts(page, "#fields dt"), [
    "account_id",
    "consumer",
    "occurred_at",
    "units",
    "unit_price",
    "billable",
  ]);
  assert.equal(
    await page.locator("#fields dd").nth(4).textContent(),
    "Decimal(12, 4)",
  );
  for (const width of [1280, 831, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(
      await page
        .locator(".schemaBar, #fields, #fields > *")
        .evaluateAll((nodes) =>
          nodes.every((n) => n.scrollWidth <= n.clientWidth),
        ),
      "schema fits at " + width,
    );
  }
  await page.selectOption("#tables", "events");
  await page.getByRole("button", { name: "3 columns", exact: true }).waitFor();
  assert.deepEqual(await texts(page, "#fields dt"), [
    "id",
    "workspace_id",
    "name",
  ]);
  await page.locator("#columns button").press("Space");
  await page.waitForSelector("#fields", { state: "hidden" });
  assert.equal(
    await page.getAttribute("#columns button", "aria-expanded"),
    "false",
  );
  await page.close();
});

for (const width of [1280, 375])
  test(
    `Get started keeps home visible until Quickstart replaces it in place at ${width}px`,
    { skip },
    async () => {
      const context = await newContext({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      const release = hold(context, "/docs/getting-started");
      try {
        await page.goto(base);
        const home = await page.locator("#home").elementHandle();
        const request = page.waitForRequest(base + "/docs/getting-started");
        await page
          .getByRole("link", { name: "Get started", exact: true })
          .click({ noWaitAfter: true });
        assert.equal((await request).resourceType(), "fetch");
        assert.ok(await home.isVisible());
        release();
        await page.waitForURL(base + "/docs/getting-started");
        await page.waitForSelector('article[data-guide="getting-started"]');
        assert.equal(await home.evaluate((node) => node.isConnected), false);
        const guide = page.locator("article");
        assert.equal(
          await guide.getAttribute("data-guide", { timeout: 2000 }),
          "getting-started",
        );
        assert.equal(
          await page.getAttribute("nav .active", "href"),
          "/docs/getting-started",
        );
        assert.ok((await page.locator("section a").count()) > 0);
        assert.equal(await guide.locator("h1").innerText(), "Quickstart");
        assert.ok(
          await page.evaluate(
            () =>
              document.fonts.check("15px Inter") &&
              document.fonts.check("14px Plex"),
          ),
        );
        assert.equal(await page.evaluate(() => scrollY), 0);
        if (width < 760) await page.click("#menu");
        await page.click('nav a[href="/docs/imports"]');
        await page.waitForSelector('article[data-guide="imports"]');
        await page.goBack();
        await page.waitForSelector('article[data-guide="getting-started"]');
        await page.goBack();
        await page.waitForSelector("#home");
        assert.ok(await home.isVisible());
        await page.goForward();
        await page.waitForSelector('article[data-guide="getting-started"]');
        await page.click("#search");
        await page.waitForSelector("dialog[open] input");
      } finally {
        release();
        await context.close();
      }
    },
  );

for (const width of [1280, 375])
  test(
    `Direct links show Quickstart before the docs bundle arrives at ${width}px`,
    { skip },
    async () => {
      const context = await newContext({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      const html = readFileSync(
        join(site, "dist/hosted/docs/getting-started.html"),
        "utf8",
      );
      // Pause parsing after the sidebar, as if the remaining HTML were
      // still in flight. The first paint must include the selected guide.
      await page.route(base + "/docs/getting-started", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: html.replace(
            "<main>",
            '<script src="/pause.js"></script><main>',
          ),
        }),
      );
      await page.route(base + "/pause.js", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await route.fulfill({
          contentType: "application/javascript",
          body: 'performance.mark("resume-parsing")',
        });
      });
      const release = hold(
        context,
        html.match(/<script type="module"[^>]*src="([^"]+)"/)[1],
      );
      try {
        await page.goto(base + "/docs/getting-started", {
          waitUntil: "commit",
        });
        await page.waitForFunction(
          () => performance.getEntriesByType("paint").length > 0,
        );
        assert.ok(
          await page.evaluate(
            () =>
              performance.getEntriesByType("paint")[0].startTime >=
              performance.getEntriesByName("resume-parsing")[0].startTime,
          ),
          "docs painted while only the sidebar was available",
        );
        const guide = page.locator("article");
        assert.equal(
          await guide.getAttribute("data-guide", { timeout: 2000 }),
          "getting-started",
        );
        assert.equal(
          await page.getAttribute("nav .active", "href"),
          "/docs/getting-started",
        );
        assert.ok((await page.locator("section a").count()) > 0);
        const heading = await guide.locator("h1").elementHandle();
        await page.evaluate(() => document.fonts.ready);
        const top = await heading.evaluate(
          (h) => h.getBoundingClientRect().top,
        );
        release();
        await page.waitForLoadState("load");
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        assert.equal(
          await heading.evaluate((h) => h.getBoundingClientRect().top),
          top,
        );
        assert.ok(await heading.isVisible());
        assert.equal(await page.evaluate(() => scrollY), 0);
        if (width < 760) await page.click("#menu");
        await page.click('nav a[href="/docs/imports"]');
        await page.waitForSelector('article[data-guide="imports"]');
        await page.goBack();
        await page.waitForSelector('article[data-guide="getting-started"]');
      } finally {
        release();
        await context.close();
      }
    },
  );

test(
  "Home, Playground and Docs share one document and preserve SQL on return",
  { skip },
  async () => {
    const context = await newContext();
    const page = await context.newPage();
    const release = hold(context, "/playground/");
    try {
      await page.goto(base);
      const initial = await page.locator("#home").elementHandle();
      const request = page.waitForRequest(
        (r) =>
          r.url() === base + "/playground/" && r.resourceType() === "fetch",
      );
      await page.click('nav a[href="/playground/"]');
      await request;
      assert.ok(await initial.isVisible());
      release();
      await page.waitForSelector("#sandbox #status.ok");
      assert.equal(await initial.evaluate((el) => el.isConnected), false);
      const sql = "SELECT name AS draft FROM events";
      await edit(page, "#editor", sql);
      await page.click('header a[href="/docs/"]');
      await page.waitForSelector("#docs article h1");
      await page.goBack();
      await page.waitForSelector("#sandbox #editor .cm-content");
      assert.equal(await read(page, "#editor .cm-content"), sql);
      await page.click("#run");
      await page.waitForSelector('#results th:has-text("draft")');
      await page.locator("#editor .cm-content").focus();
      await page.keyboard.press("ControlOrMeta+z");
      assert.doesNotMatch(await read(page, "#editor .cm-content"), /draft/);
      assert.equal(await page.locator("#editor .cm-editor").count(), 1);
      await page.click("header a.brand");
      await page.waitForSelector("#home");
      assert.ok(await initial.isVisible());
      await page.click('nav a[href="/docs/"]');
      await page.click('#docs .brand a[href="/"]');
      await page.waitForSelector("#home");
      assert.ok(await initial.isVisible());
      assert.equal(
        page.workers().filter((worker) => worker.url() === base + "/worker.js")
          .length,
        1,
      );
    } finally {
      release();
      await context.close();
    }
  },
);

test(
  "Direct docs entry can open the impact playground and return to the guide",
  { skip },
  async () => {
    const context = await newContext();
    try {
      const page = await context.newPage();
      await page.goto(base + "/docs/checks");
      const guide = await page
        .locator('article[data-guide="checks"]')
        .elementHandle();
      await page.click('a[href="/playground/?demo=impact"]');
      await page.waitForSelector("#migration:not([hidden])");
      await page.goBack();
      await page.waitForSelector('article[data-guide="checks"]');
      assert.ok(await guide.isVisible());
    } finally {
      await context.close();
    }
  },
);

test(
  "A slow Playground cannot replace a newer Docs route",
  { skip },
  async () => {
    const context = await newContext();
    const page = await context.newPage();
    const release = hold(context, "/playground/");
    try {
      await page.goto(base);
      await page.waitForSelector("#app #home");
      const pending = page.waitForRequest(
        (r) =>
          r.url() === base + "/playground/" && r.resourceType() === "fetch",
      );
      await page.click('nav a[href="/playground/"]');
      await pending;
      await page.click('nav a[href="/docs/"]');
      await page.waitForSelector("#app #docs article");
      const received = page.waitForResponse(
        (r) =>
          r.url() === base + "/playground/" &&
          r.request().resourceType() === "fetch",
      );
      release();
      await (await received).finished();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      assert.equal(page.url(), base + "/docs");
      assert.ok(await page.locator("#docs").isVisible());
      assert.equal(
        await page.getAttribute('link[rel="canonical"]', "href"),
        "https://clickbox.dev/docs/",
      );
      await page.goBack();
      await page.waitForSelector("#app #sandbox #workspace:not([inert])");
      assert.equal(await page.title(), "Playground · Clickbox");
      await page.reload();
      await page.waitForSelector("#app #sandbox #workspace:not([inert])");
    } finally {
      release();
      await context.close();
    }
  },
);

test(
  "production pageviews follow visible guides once per page",
  {
    skip:
      skip || !globSync(join(site, "dist/hosted/assets/analytics-*.js")).length,
  },
  async () => {
    const context = await newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        window.views = [];
        window.va = (type, data) => {
          if (type === "pageview") window.views.push(data.path);
        };
      });
      await page.goto(base);
      await page.waitForFunction(() => window.views.length > 0);
      await page.click('header a[href="/docs/getting-started"]');
      await page.click('nav a[href="/docs/imports"]');
      await page.waitForSelector('article[data-guide="imports"]');
      await page.click('#docs .brand a[href="/"]');
      await page.waitForSelector("#app #home");
      assert.deepEqual(await page.evaluate(() => window.views), [
        "/",
        "/docs/getting-started",
        "/docs/imports",
        "/",
      ]);
    } finally {
      await context.close();
    }
  },
);
test("docs switch clients, copy the visible panel and show inferred types", async () => {
  const page = await desktop.newPage();
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      });
    });
    await page.goto(base + "/docs/");
    await page.locator("#code-hint").waitFor({ state: "attached" });
    const sample = page.locator(".sample:visible");
    const tip = page.locator("#code-hint");
    await sample
      .locator("pre")
      .first()
      .getByText("id", { exact: true })
      .first()
      .hover();
    assert.match(await tip.innerText(), /UInt64/);
    await sample.locator('[data-client="Effect"]').click();
    await page.getByRole("tab", { name: "Aggregates" }).click();
    const code = sample.locator('pre[data-api="Effect"]:visible');
    await code.getByText("rows", { exact: true }).hover();
    assert.match(await tip.innerText(), /slowest_ms/);
    await sample.locator(".copy").last().click();
    assert.equal(
      await page.evaluate(() => window.copied),
      await code.textContent(),
    );
    await page.goto(base + "/docs/inserts");
    await page.locator('article[data-guide="inserts"]').waitFor();
    await page.reload();
    await tip.waitFor({ state: "attached" });
    const inserts = page.locator('article[data-guide="inserts"]');
    assert.equal(
      await inserts.locator('[data-api="Effect"]:visible').count(),
      2,
    );
    await inserts.locator('[data-client="Promise"]').last().click();
    assert.equal(
      await inserts.locator('[data-api="Promise"]:visible').count(),
      2,
    );
    assert.equal(
      await page.locator("pre[data-api]:not(:has([data-hint]))").count(),
      0,
    );
  } finally {
    await page.close();
  }
});

test("docs expose hints on touch screens and keep long types scrollable", async () => {
  const context = await newContext({
    viewport: { width: 375, height: 680 },
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    await page.goto(base + "/docs/");
    await page.locator("#code-hint").waitFor({ state: "attached" });
    const sample = page.locator(".sample:visible");
    await sample.locator('[data-client="Effect"]').tap();
    const code = sample.locator('pre[data-api="Effect"]');
    await code.getByText("rows", { exact: true }).tap();
    const hint = page.locator("#code-hint");
    assert.match(await hint.innerText(), /id.*bigint/);
    await code.getByText("db", { exact: true }).first().tap();
    await hint.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForFunction(
      () => document.querySelector("#code-hint").scrollTop > 0,
    );
    const box = await hint.boundingBox();
    assert.ok(
      box.x >= 0 &&
        box.x + box.width <= 375 &&
        box.y >= 0 &&
        box.y + box.height <= 680,
    );
    assert.equal(
      await page
        .locator(".block:not(:has([data-hint])) header")
        .evaluateAll(
          (headers) =>
            headers.filter((h) => !/^(Output|Layout)/.test(h.textContent))
              .length,
        ),
      0,
    );
  } finally {
    await context.close();
  }
});
