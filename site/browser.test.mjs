import { cases } from "../e2e/compatibility/cases.ts";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, devices } from "playwright";
import { sampleProject } from "./sample/project.mjs";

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
const words = (text) => text.replace(/\s+/g, " ").trim();
const read = async (page, selector) =>
  words(await page.locator(selector).innerText());
const texts = async (page, selector) =>
  (await page.locator(selector).allInnerTexts()).map(words);
async function edit(page, selector, text) {
  await page.locator(selector + " .cm-content").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(text);
}
const overflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
// Run the open schema and wait for the terminal to finish.
const generated = (page) =>
  page.waitForSelector("#generate:enabled", { state: "attached" });
async function generate(page, label) {
  if (label) await page.getByRole("button", { name: label }).click();
  await page.click("#generate");
  await generated(page);
}
const terminal = (page) => texts(page, "#cli > p");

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
  // Source rows follow the table that the query reads.
  await edit(page, "#editor", "SELECT service FROM spans");
  await page.locator("#results").getByText("worker").first().waitFor();
  await page.click("[data-output=contents]");
  assert.match(await page.innerText("#contents"), /duration_ms/);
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
  await expectDemo("impact", "migration");
  await page.click("[data-view=backfill]");
  await expectDemo("backfills", "backfill");
  await page.goBack();
  await expectDemo("impact", "migration");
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

test("typing in the schema and pressing one button generates its migration", async () => {
  const page = await playground(desktop, "?demo=migrations");
  const button = () => page.locator("#generate").boundingBox();
  const placed = await button();
  assert.ok(placed.y + placed.height <= 720, "the button needs no scrolling");
  // It opens on an example, so the first click already shows a migration.
  assert.equal(await read(page, "#schemaEditor .cm-changed"), "region String");
  assert.deepEqual(await terminal(page), [
    "$ npx clickbox migrate generate add_region",
  ]);
  await generate(page);
  const [command, result, ...checked] = await terminal(page);
  assert.deepEqual(checked, [
    "$ npx clickbox check",
    "0 errors, 14 files checked (offline)",
  ]);
  assert.equal(command, "$ npx clickbox migrate generate add_region");
  assert.match(
    result,
    /^ALTER TABLE events ADD COLUMN region String; Created \/app\/migrations\/\d{14}_add_region\/migration\.sql$/,
  );
  assert.equal(
    result.split("Created /app/")[1],
    await read(page, "#migrationPath"),
  );
  assert.equal(
    await page.textContent("#migrationSql"),
    "ALTER TABLE events ADD COLUMN region String;",
  );
  // Output fills the terminal without moving the button.
  assert.deepEqual(await button(), placed);
  // Typing clears the old run. The next one uses the new text.
  await edit(
    page,
    "#schemaEditor",
    sampleProject().files["schema/events.sql"].replace(
      "name String",
      "name String,\n    country String,\n    plan String",
    ),
  );
  assert.deepEqual(await terminal(page), [
    "$ npx clickbox migrate generate my_change",
  ]);
  assert.equal(await page.locator("#changes [aria-pressed=true]").count(), 0);
  await generate(page);
  assert.equal(
    await page.textContent("#migrationSql"),
    "ALTER TABLE events ADD COLUMN country String;\n\nALTER TABLE events ADD COLUMN plan String;",
  );
  await page.click("#schemaRestore");
  await generate(page);
  assert.equal((await terminal(page))[1], "No schema changes");
  await page.close();
});

test("the terminal asks for a flag before a risky migration", async () => {
  const page = await playground(desktop, "?demo=migrations");
  const next = () => texts(page, "#cli .next button");
  await generate(page, "Widen a column");
  assert.match(
    (await terminal(page))[1],
    /can rewrite stored data .* pass --allow-rewrite\.$/,
  );
  assert.equal(await page.isVisible("#migrationFile"), false);
  assert.deepEqual(await next(), ["--allow-rewrite"]);
  await page.click("#cli .next button");
  await generated(page);
  assert.equal(
    (await terminal(page))[2],
    "$ npx clickbox migrate generate widen_duration --allow-rewrite",
  );
  assert.equal(
    await page.textContent("#migrationSql"),
    "ALTER TABLE spans MODIFY COLUMN duration_ms UInt64;",
  );
  // The next command shows the saved SQL that the migration breaks.
  assert.deepEqual((await terminal(page)).slice(4), [
    "$ npx clickbox check",
    "commands/record-span.sql error CB1002 spans.duration_ms expects UInt64, got UInt32 1 error, 14 files checked (offline)",
  ]);

  await generate(page, "Rename a column");
  // The CLI asks about a rename. Its suggestion answers in one click.
  const question =
    "Rename events.name to which column? [display_name] Enter to cancel:";
  assert.equal(await read(page, "#cli .question"), question);
  assert.deepEqual(await next(), ["display_name"]);
  await page.click("#cli .next button");
  await page.waitForSelector("#migrationFile:not([hidden])");
  assert.equal((await terminal(page))[1], question + " display_name");
  assert.equal(
    await page.textContent("#migrationSql"),
    "ALTER TABLE events RENAME COLUMN name TO display_name;",
  );
  // The question takes focus, so an answer can also be typed.
  await generate(page);
  await page.keyboard.type("nope");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.querySelectorAll("#cli > p").length === 3,
  );
  assert.equal(
    (await terminal(page))[2],
    "events.name=nope: Rename requires a new column of the same type.",
  );
  // Enter cancels. Dropping instead loses values, so the CLI asks again.
  await generate(page);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#cli .next button >> nth=1");
  assert.match((await terminal(page))[2], /^events\.name: Possible rename\./);
  assert.deepEqual(await next(), [
    "--rename events.name=display_name",
    "--no-rename",
  ]);
  await page.click("#cli .next button >> nth=1");
  await generated(page);
  assert.deepEqual(await next(), ["--allow-destructive"]);
  await page.click("#cli .next button");
  await generated(page);
  assert.match(await read(page, "#migrationSql"), /DROP COLUMN name/);
  await page.close();
});

test("a rejected schema or request shows an error and no migration", async () => {
  const page = await playground(desktop, "?demo=migrations");
  await page.getByRole("button", { name: "Widen a column" }).click();
  // Non-ASCII text before the mistake checks the byte to UTF-16 conversion.
  await edit(
    page,
    "#schemaEditor",
    "-- durée\n" +
      sampleProject().files["schema/spans.sql"].replace(
        "duration_ms UInt32,",
        "duration_ms UInt32",
      ),
  );
  await generate(page);
  assert.match(
    (await terminal(page))[1],
    /^spans\.sql: Syntax error at line 6/,
  );
  assert.match(await read(page, "#schemaEditor .cm-diagnostic"), /^attributes/);
  assert.equal(await page.isVisible("#migrationFile"), false);
  await page.evaluate(() => {
    window.demoRequest = () => Promise.reject(Error("Editor unavailable"));
  });
  await generate(page, "Add a column");
  assert.equal((await terminal(page))[1], "Editor unavailable");
  await page.close();
});

test("an edit during a run discards its result", async () => {
  const page = await playground(desktop, "?demo=migrations");
  await page.evaluate(() => {
    const request = window.demoRequest;
    window.demoRequest = async (payload) => {
      const response = await request(payload);
      if (payload.action === "impact")
        await new Promise((resolve) => (window.release = resolve));
      return response;
    };
  });
  await page.click("#generate");
  await page.waitForFunction(() => window.release);
  await page.getByRole("button", { name: "Drop a column" }).click();
  await page.evaluate(async () => {
    window.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(await terminal(page), [
    "$ npx clickbox migrate generate drop_name",
  ]);
  await page.close();
});

test("one button creates, runs and resumes a materialized view backfill", async () => {
  const page = await playground(desktop, "?demo=backfills");
  const rows = () => texts(page, "#jobRows tr");
  const next = async (label) => {
    assert.equal(await read(page, "#jobNext"), label);
    await page.click("#jobNext");
    await page.waitForSelector("#jobNext:enabled");
    return (await texts(page, "#jobTerminal > p")).slice(-2);
  };
  const button = await page.locator("#jobNext").boundingBox();
  assert.ok(button.y + button.height <= 720, "the button needs no scrolling");
  const [create, files] = await next("Create backfill");
  assert.match(create, /^\$ npx clickbox backfill create workspace_counts /);
  assert.match(files, /^Created \/app\/backfills\/workspace_counts INSERT/);
  assert.match(await read(page, "#jobRows"), /^Empty\./);
  const id = "[0-9a-f-]{36}";
  const [run, first] = await next("Run first batch");
  assert.equal(
    run,
    "$ npx clickbox backfill run workspace_counts --ingestion-paused --batches 1",
  );
  assert.match(
    first,
    new RegExp(
      "^Batch 0 verified · 1/2 · \\d+s elapsed workspace_counts · paused · 1/2 batches · concurrency 1 · \\d+s elapsed 0 \\[0, 25\\) verified " +
        id +
        " 1 \\[25, 50\\) pending$",
    ),
  );
  assert.deepEqual(await rows(), ["workspace_id events", "7 4"]);
  const [, second] = await next("Resume");
  assert.match(second, /workspace_counts · verified · 2\/2 batches/);
  assert.deepEqual(await rows(), ["workspace_id events", "7 4", "42 1"]);
  assert.equal(await read(page, "#jobProgress"), "2 of 2 batches");
  // Output fills the terminal without moving the button.
  const { y } = await page.locator("#jobNext").boundingBox();
  assert.equal(y, button.y);
  // Starting again empties the destination, so nothing is counted twice.
  await page.click("#jobNext");
  await next("Create backfill");
  await next("Run first batch");
  assert.deepEqual(await rows(), ["workspace_id events", "7 4"]);
  await page.close();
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
    "M1–M4 on " + name + ": no overflow, a migration by tap, two downloads",
    async () => {
      const context = await newContext(device);
      try {
        const page = await playground(context, "?demo=impact");
        for (const label of [
          "Add a column",
          "Rename a column",
          "Widen a column",
        ]) {
          await page.getByRole("button", { name: label }).tap();
          await page.locator("#generate").tap();
          await generated(page);
          assert.equal(await overflow(page), 0, label);
        }
        const small = await page
          .locator("#migration button:visible")
          .evaluateAll((nodes) =>
            nodes
              .filter((n) => n.getBoundingClientRect().height < 44)
              .map((n) => n.textContent.trim()),
          );
        assert.deepEqual(small, []);
        await page.locator("#cli .next button").tap();
        await generated(page);
        assert.match(await read(page, "#cli"), /1 error, 14 files checked/);
        assert.equal(await overflow(page), 0);
        for (const view of ["query", "backfill"]) {
          await page.locator("[data-view=" + view + "]").tap();
          assert.equal(await overflow(page), 0, view);
          if (view !== "backfill") continue;
          for (let step = 0; step < 3; step++) {
            await page.locator("#jobNext").tap();
            await page.waitForSelector("#jobNext:enabled");
          }
          assert.match(await read(page, "#jobTerminal"), /2\/2 batches/);
          assert.equal(await overflow(page), 0, "after the backfill");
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
  "M5: a cold ?demo=impact link renders the schema before the engine is ready",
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
      assert.match(await read(page, "#schemaEditor"), /region String/);
      // A click before the engine is ready waits for it.
      await page.locator("#generate").tap();
      release();
      await page.waitForSelector("#status.ok", { state: "attached" });
      await generated(page);
      assert.match(await read(page, "#migrationSql"), /ADD COLUMN region/);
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

test(
  "the client example looks the same before and after its script loads",
  { skip },
  async () => {
    const context = await newContext({
      viewport: { width: 1280, height: 900 },
    });
    try {
      const script = readdirSync(site + "dist/hosted/assets").find((file) =>
        /^home-.*\.js$/.test(file),
      );
      const release = hold(context, "/assets/" + script);
      const page = await context.newPage();
      await page.goto(base);
      const panel = page.locator("#client");
      const state = async () => ({
        html: await panel.innerHTML(),
        box: await panel.boundingBox(),
      });
      const before = await state();
      assert.match(await panel.innerText(), /loadEvents/);
      assert.equal(
        await panel.evaluate((el) => el.querySelector("span").onclick),
        null,
      );
      release();
      // The script adds these handlers when it takes over.
      await page.waitForFunction(
        () => document.querySelector("#client span").onclick,
      );
      assert.equal((await state()).html, before.html);
      assert.equal((await state()).box.height, before.box.height);
    } finally {
      await context.close();
    }
  },
);

test(
  "tabs used before the script loads change after it",
  { skip },
  async () => {
    const press = (page, ...keys) =>
      keys.reduce(
        (done, key) => done.then(() => page.keyboard.press(key)),
        Promise.resolve(),
      );
    const cases = [
      ["/", (page) => page.click("#effect-tab"), "effect-tab"],
      [
        "/",
        async (page) => {
          await page.click("#effect-tab");
          await page.click("#promise-tab");
          await page.click("#effect-tab");
        },
        "effect-tab",
      ],
      [
        "/",
        async (page) => {
          await page.click("#promise-tab");
          await press(page, "ArrowLeft");
        },
        "effect-tab",
      ],
      [
        "/",
        async (page) => {
          await page.click("#effect-tab");
          await press(page, "Tab");
        },
        "effect-tab",
        // The reader has moved on to the code, which the new tab replaces.
        "body:not(:has([role=tab]:focus))",
      ],
      [
        "/docs/",
        async (page) => {
          await page.click("#example-tab-0");
          await press(page, "ArrowRight", "ArrowRight");
        },
        "example-tab-2",
      ],
    ];
    for (const [
      path,
      use,
      selected,
      focus = "#" + selected + ":focus",
    ] of cases) {
      const context = await newContext({
        viewport: { width: 1280, height: 720 },
      });
      try {
        const page = await context.newPage();
        const name = path === "/" ? "home" : "app";
        const scripts = readdirSync(site + "dist/hosted/assets").filter(
          (file) => new RegExp("^" + name + "-.*\\.js$").test(file),
        );
        assert.ok(scripts.length);
        const release = scripts.map((file) => hold(context, "/assets/" + file));
        await page.goto(base + path);
        await use(page);
        assert.equal(
          await page.getAttribute("#" + selected, "aria-selected"),
          "false",
        );
        for (const go of release) go();
        await page.waitForSelector("#" + selected + '[aria-selected="true"]', {
          timeout: 5000,
        });
        assert.equal(await page.locator(focus).count(), 1, selected);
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
      4,
    );
    await inserts.locator('[data-client="Promise"]').last().click();
    assert.equal(
      await inserts.locator('[data-api="Promise"]:visible').count(),
      4,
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

test("every docs example with a Run button returns sample rows", async () => {
  const guides = readdirSync(site + "dist/hosted/docs")
    .filter((file) => file.endsWith(".html"))
    .map((file) => "/docs/" + file.slice(0, -5));
  const context = await newContext();
  let ran = 0;
  try {
    const page = await context.newPage();
    for (const path of ["/docs/", ...guides]) {
      await page.goto(base + path);
      if (!(await page.locator(".run").count())) continue;
      await page.locator("#code-hint").waitFor({ state: "attached" });
      for (const block of await page
        .locator(".block:visible", { has: page.locator(".run") })
        .all()) {
        await block.locator(".run").click();
        await block
          .getByText(/^[1-9]\d* rows? from sample data$/)
          .waitFor({ timeout: 60_000 });
        ran++;
      }
    }
  } finally {
    await context.close();
  }
  assert.ok(ran >= 7, "Ran " + ran);
});

test("a docs example can be edited, rerun, copied and reset", async () => {
  const context = await newContext({ viewport: { width: 375, height: 800 } });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (text) => void (window.copied = text) },
      });
    });
    await page.goto(base + "/docs/imports");
    await page.locator("#code-hint").waitFor({ state: "attached" });
    assert.equal(page.workers().length, 0);
    const block = page.locator(".block", { has: page.locator(".run") });
    const status = block.locator(".run-status");
    await block.locator(".run").click();
    await block.getByText("3 rows from sample data").waitFor();
    assert.match(words(await block.locator("th").nth(1).innerText()), /UInt64/);

    assert.equal(await block.locator(".run-reset").isVisible(), false);

    const edited = block.getByText("Edited. Run it again to see the result.");
    await block.locator("input").fill("42");
    await edited.waitFor();
    await block.locator("input").press("Enter");
    await block.getByText("1 row from sample data").waitFor();
    assert.equal(await block.locator("input:focus").count(), 1);
    await block.locator(".run-reset").click();
    await block.getByText("3 rows from sample data").waitFor();
    assert.equal(await block.locator("input").inputValue(), "7");
    assert.equal(await block.locator(".run-reset").isVisible(), false);

    // An edit during a run drops that run's result.
    await block.evaluate(async (block) => {
      block.querySelector(".run").click();
      const status = block.querySelector(".run-status");
      while (status.textContent !== "Running…") await Promise.resolve();
      const input = block.querySelector("input");
      input.value = "42";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.evaluate(() => window.demoRequest({ sql: "SELECT 1" }));
    assert.equal(await edited.isVisible(), true);

    const sql = "SELECT nmae FROM events";
    await edit(page, ".run-editor", sql);
    await edited.waitFor();
    await page.keyboard.press("ControlOrMeta+Enter");
    await block.locator(".run-status.error").waitFor();
    assert.match(await status.innerText(), /nmae/);
    assert.equal(await block.locator("table").count(), 0);
    await block.locator(".copy").click();
    assert.equal(await page.evaluate(() => window.copied), sql);

    await edit(
      page,
      ".run-editor",
      "INSERT INTO events (id) SELECT {id:UInt64}",
    );
    await block.locator(".run").click();
    await block.getByText(/Only SELECT runs here/).waitFor();

    await block.locator(".run-reset").click();
    await block.getByText("3 rows from sample data").waitFor();
    assert.equal(await overflow(page), 0);
  } finally {
    await context.close();
  }
});
