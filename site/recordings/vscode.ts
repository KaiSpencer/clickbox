import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, type Page } from "playwright";
import { Project } from "./project.ts";

export type Shot = { step: number; caption: string; png: Buffer; ms: number };
export const editorSize = { width: 820, height: 280 };

const root = join(import.meta.dirname, "../..");
const app =
  process.env.CLICKBOX_VSCODE ??
  "/Applications/Visual Studio Code.app/Contents/MacOS/Code";

const schema = `CREATE TABLE events
(
    id UInt64,
    workspace_id UInt64,
    title String,
    created_at DateTime
)
ENGINE = MergeTree
ORDER BY (workspace_id, id)`;
const query = `SELECT id
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id DESC
`;

// Records the extension in the installed VS Code, with a profile of its own.
export async function vscode(theme: string): Promise<Shot[]> {
  // The path of the profile's socket must be short.
  const profile = mkdtempSync(join(tmpdir(), "cb-"));
  try {
    return await open(theme, profile);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

async function open(theme: string, profile: string) {
  const settings = {
    "workbench.colorTheme": theme === "dark" ? "Dark Modern" : "Light Modern",
    "workbench.startupEditor": "none",
    "workbench.activityBar.location": "hidden",
    "workbench.statusBar.visible": false,
    "workbench.secondarySideBar.defaultVisibility": "hidden",
    "workbench.layoutControl.enabled": false,
    "workbench.editor.editorActionsLocation": "hidden",
    "window.titleBarStyle": "native",
    "window.commandCenter": false,
    "breadcrumbs.enabled": false,
    "chat.disableAIFeatures": true,
    "editor.cursorBlinking": "solid",
    "editor.fontSize": 15,
    "editor.lineHeight": 26,
    "editor.minimap.enabled": false,
    "editor.overviewRulerBorder": false,
    "editor.overviewRulerLanes": 0,
    "editor.hideCursorInOverviewRuler": true,
    "editor.wordWrap": "on",
    "editor.scrollbar.vertical": "hidden",
    "editor.renderLineHighlight": "none",
    "editor.guides.indentation": false,
    "editor.hover.delay": 100,
    "editor.wordBasedSuggestions": "off",
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoCheckUpdates": false,
    "git.enabled": false,
  };
  mkdirSync(join(profile, "user-data/User"), { recursive: true });
  writeFileSync(
    join(profile, "user-data/User/settings.json"),
    JSON.stringify(settings),
  );
  const project = new Project("vscode-" + theme, {
    "schema/events.sql": schema,
    "queries/recent.sql": query,
    "package.json": JSON.stringify({ type: "module" }),
    "tsconfig.json": JSON.stringify({
      contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
      include: ["queries/**/*.sql"],
    }),
  });
  project.clickbox(["migrate", "init"]);
  project.clickbox(["migrate", "generate", "initial"]);
  mkdirSync(join(project.root, "node_modules"));
  symlinkSync(
    join(root, "packages/cli"),
    join(project.root, "node_modules/clickbox-cli"),
  );
  // A portable VS Code ignores --user-data-dir. This makes it use the same
  // folder instead of your profile. Its other variables could also select yours.
  const env: Record<string, string> = { VSCODE_PORTABLE: profile };
  for (const [name, value] of Object.entries(process.env))
    if (
      value &&
      !name.toUpperCase().startsWith("VSCODE_") &&
      name !== "ELECTRON_RUN_AS_NODE" &&
      name !== "CLICKBOX_URL"
    )
      env[name] = value;
  const code = await _electron.launch({
    executablePath: app,
    env,
    args: [
      "--user-data-dir=" + join(profile, "user-data"),
      "--extensions-dir=" + join(profile, "extensions"),
      "--extensionDevelopmentPath=" + join(root, "editors/vscode"),
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      project.root,
      join(project.root, "queries/recent.sql"),
    ],
  });
  try {
    const page = await code.firstWindow();
    await code.evaluate(({ BrowserWindow }, { width, height }) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(width, height);
    }, editorSize);
    page.setDefaultTimeout(15_000);
    return await record(page).catch(async (error) => {
      // Shows what VS Code looked like when a step did not work.
      await page.screenshot({ path: join(project.root, "failed.png") });
      throw error;
    });
  } finally {
    await code.close();
  }
}

async function record(page: Page) {
  const shots: Shot[] = [];
  let step = 1;
  let caption = "";
  const say = (text: string) => {
    if (caption) step++;
    caption = text;
  };
  const hold = async (ms: number) => {
    shots.push({ step, caption, ms, png: await page.screenshot() });
  };
  const shown = (selector: string, text: string | RegExp) =>
    page.locator(selector, { hasText: text }).first().waitFor();
  const type = async (text: string) => {
    for (const character of text) {
      await page.keyboard.type(character);
      await page.waitForTimeout(60);
      await hold(90);
    }
  };
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  await page.locator(".monaco-editor .view-line").first().waitFor();
  await page.keyboard.press(mod + "+b");
  // The type beside a field shows that the server has read the schema.
  await shown(".view-line", /:\sbigint/);
  await page.locator(".view-line").first().click();
  await page.keyboard.press("End");
  say("Complete columns from your schema");
  await hold(1200);
  await type(", ti");
  await shown(".suggest-widget .monaco-list-row", "title");
  await page.waitForTimeout(400);
  await hold(1500);
  await page.keyboard.press("Enter");
  await shown(".view-line", /title.*:\sstring/);
  await hold(1400);

  say("Hover over SELECT to see the TypeScript row");
  await page
    .locator(".view-line span", { hasText: /^SELECT$/ })
    .first()
    .hover();
  await shown(".monaco-hover", "bigint");
  await page.waitForTimeout(400);
  await hold(2600);
  await page.keyboard.press("Escape");
  await page.mouse.move(700, 380);

  say("Fix a misspelled column");
  await page.locator(".view-line").first().click();
  await page.keyboard.press("End");
  for (let i = 0; i < 2; i++) await page.keyboard.press("Backspace");
  await page.keyboard.type("el");
  // Suggestions would cover the quick fix.
  await shown(".suggest-widget.visible .monaco-list-row", "title");
  await page.keyboard.press("Escape");
  await page.locator(".suggest-widget.visible").waitFor({ state: "detached" });
  await page.locator(".squiggly-error").first().waitFor();
  await hold(1300);
  await page.keyboard.press(mod + "+.");
  await shown(".action-widget", "title");
  await page.waitForTimeout(400);
  await hold(1700);
  await page.keyboard.press("Enter");
  await page.locator(".squiggly-error").first().waitFor({ state: "detached" });
  await shown(".view-line", /title.*:\sstring/);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await hold(1300);

  say("Jump to the migration that created a table");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await hold(500);
  await page.keyboard.press("F12");
  await shown(".tab.active", "migration.sql");
  await page.waitForTimeout(500);
  await hold(3000);
  return shots;
}
