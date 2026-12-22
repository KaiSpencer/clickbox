const vscode = require("vscode");
const assert = require("node:assert/strict");
const { appendFileSync } = require("node:fs");

const log = (line) =>
  appendFileSync(process.env.CLICKBOX_TEST_RESULT, line + "\n");
const run = vscode.commands.executeCommand;
const at = (line, character) => new vscode.Position(line, character);

async function until(check, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;)
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((done) => setTimeout(done, 200));
    }
}
async function hover(doc, position) {
  const hovers = await run("vscode.executeHoverProvider", doc.uri, position);
  return hovers
    .flatMap((h) => h.contents.map((c) => c.value ?? c))
    .join(" ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("\\_", "_");
}

async function test() {
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const open = async (path) => {
    const doc = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(folder, path),
    );
    await vscode.window.showTextDocument(doc);
    return doc;
  };
  const step = async (name, check) => {
    await until(check).catch((error) => {
      throw Error(name + ": " + error.message);
    });
    log("ok " + name);
  };

  const extension = vscode.extensions.getExtension("clickbox.clickbox-sql");
  assert.equal(
    extension.packageJSON.version,
    process.env.CLICKBOX_TEST_VERSION,
  );
  await extension.activate();

  const fast = await open("queries/fast.sql");
  await step("column type on hover", async () =>
    assert.match(await hover(fast, at(1, 8)), /workspace_id.*UInt64/),
  );
  await step("sorting key on hover", async () =>
    assert.match(
      await hover(fast, at(0, 22)),
      /Sorting key: workspace_id, name/,
    ),
  );
  await step("row type on hover", async () =>
    assert.match(
      await hover(fast, at(0, 2)),
      /id: bigint;[\s\S]*name: string;/,
    ),
  );
  await step("column completion", async () => {
    const { items } = await run(
      "vscode.executeCompletionItemProvider",
      fast.uri,
      at(0, 7),
    );
    assert.ok(items.some((i) => (i.label.label ?? i.label) === "workspace_id"));
  });
  await step("go to definition", async () =>
    assert.match(
      JSON.stringify(
        await run("vscode.executeDefinitionProvider", fast.uri, at(0, 8)),
      ),
      /migration\.sql/,
    ),
  );
  await step("type hints", async () => {
    const hints = await run(
      "vscode.executeInlayHintProvider",
      fast.uri,
      new vscode.Range(0, 0, 0, 17),
    );
    assert.ok(hints.some((h) => h.label === ": bigint"));
  });
  await step("formatting", async () =>
    assert.ok(
      (
        await run("vscode.executeFormatDocumentProvider", fast.uri, {
          tabSize: 2,
          insertSpaces: true,
        })
      )?.length,
    ),
  );

  const slow = await open("queries/slow.sql");
  const notes = () =>
    vscode.languages
      .getDiagnostics(slow.uri)
      .filter((d) => d.message.includes("sorting key of events"));
  const settings = vscode.workspace.getConfiguration("clickbox", folder);
  const target = vscode.ConfigurationTarget.Global;
  await step("sorting key note", () => assert.equal(notes().length, 1));
  await settings.update("performanceHints", false, target);
  await step("no note with performanceHints off", async () => {
    assert.equal(notes().length, 0);
    // The restarted server has analyzed the query.
    assert.match(await hover(slow, at(0, 8)), /String/);
    await new Promise((done) => setTimeout(done, 5000));
    assert.equal(notes().length, 0);
  });
  await settings.update("performanceHints", true, target);
  await step("note returns", () => assert.equal(notes().length, 1));

  const errors = [fast, slow]
    .flatMap((doc) => vscode.languages.getDiagnostics(doc.uri))
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
  assert.deepEqual(errors, []);
  log("VS Code " + vscode.version + " passed");
}

exports.run = () =>
  test().catch((error) => {
    log("not ok " + error.message);
    throw error;
  });
