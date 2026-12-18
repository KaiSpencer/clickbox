const vscode = require("vscode");
const assert = require("node:assert/strict");

exports.run = async function () {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const doc = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(root, "e2e/queries/get_events.sql"),
  );
  await vscode.window.showTextDocument(doc);
  const extension = vscode.extensions.getExtension("clickbox.clickbox-sql");
  await extension.activate();
  const hover = await vscode.commands.executeCommand(
    "vscode.executeHoverProvider",
    doc.uri,
    new vscode.Position(1, 6),
  );
  assert.match(
    hover.flatMap((h) => h.contents.map((c) => c.value ?? c)).join(" "),
    /workspace.*id.*UInt64/,
  );
  const result = await vscode.commands.executeCommand(
    "vscode.executeCompletionItemProvider",
    doc.uri,
    new vscode.Position(0, 8),
  );
  assert.ok(result.items.some((item) => item.label === "workspace_id"));
  const locations = await vscode.commands.executeCommand(
    "vscode.executeDefinitionProvider",
    doc.uri,
    new vscode.Position(0, 8),
  );
  assert.match(JSON.stringify(locations), /001_table.sql/);
  const shape = await vscode.commands.executeCommand(
    "vscode.executeHoverProvider",
    doc.uri,
    new vscode.Position(0, 2),
  );
  assert.match(
    shape
      .flatMap((h) => h.contents.map((c) => c.value ?? c))
      .join(" ")
      .replaceAll("&nbsp;", " "),
    /id: bigint;[\s\S]*name: string;/,
  );
  const hints = await vscode.commands.executeCommand(
    "vscode.executeInlayHintProvider",
    doc.uri,
    new vscode.Range(0, 0, 0, 15),
  );
  assert.ok(hints.some((h) => h.label === ": bigint"));
  console.log("Clickbox VS Code smoke passed");
  if (process.env.CLICKBOX_TEST_RESULT)
    require("node:fs").writeFileSync(
      process.env.CLICKBOX_TEST_RESULT,
      "passed",
    );
};
