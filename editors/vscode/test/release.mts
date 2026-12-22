// Install a packaged extension in a clean VS Code profile, next to a packed or
// published CLI, and check the editor features in a new project.
//   node editors/vscode/test/release.mts <file.vsix> <npm spec for clickbox-cli>
// Uses CODE, or downloads VS Code on Linux arm64.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Update both together from
// https://update.code.visualstudio.com/api/versions/<version>/linux-arm64/stable
const version = "1.151.1";
const hash = "29b3a13fb1e730602330c96406a97a3afb57f95c9ec5d20e9fb59acd4b639404";

const [vsix, cli, ...rest] = process.argv.slice(2);
if (!vsix || !cli || rest.length)
  throw Error("Expected a .vsix file and a clickbox-cli spec");

// VS Code and the npm packages run here, so keep the publishing credentials of
// the release job away from them.
for (const key of Object.keys(process.env))
  if (
    /^(ACTIONS_|GITHUB_TOKEN|ELECTRON_RUN_AS_NODE|CLICKBOX_|VSCODE_)/.test(key)
  )
    delete process.env[key];

// Electron's socket path has a length limit, which the macOS default can exceed.
const temp = realpathSync(
  mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "cbx-")),
);
async function download() {
  if (process.platform !== "linux" || process.arch !== "arm64") return "code";
  const response = await fetch(
    "https://update.code.visualstudio.com/" + version + "/linux-arm64/stable",
  );
  if (!response.ok) throw Error("VS Code download failed " + response.status);
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(data).digest("hex") !== hash)
    throw Error("VS Code download does not match its hash");
  writeFileSync(join(temp, "code.tgz"), data);
  mkdirSync(join(temp, "code"));
  execFileSync(
    "tar",
    ["xzf", "code.tgz", "-C", "code", "--strip-components=1"],
    {
      cwd: temp,
    },
  );
  return join(temp, "code/bin/code");
}

try {
  const code = process.env.CODE ?? (await download());
  const project = join(temp, "project");
  const write = (path: string, text: string) => {
    mkdirSync(join(project, path, ".."), { recursive: true });
    writeFileSync(join(project, path), text);
  };
  write("package.json", '{ "private": true }');
  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", cli],
    {
      cwd: project,
      stdio: "inherit",
    },
  );
  execFileSync(join(project, "node_modules/.bin/clickbox"), ["init"], {
    cwd: project,
  });
  write(
    "migrations/20261218090000_create_events/migration.sql",
    "CREATE TABLE events (id UInt64, workspace_id UInt64, name String) ENGINE = MergeTree ORDER BY (workspace_id, name);\n",
  );
  write(
    "queries/fast.sql",
    "SELECT id, name FROM events\nWHERE workspace_id = {workspaceId:UInt64}\n",
  );
  write(
    "queries/slow.sql",
    "SELECT name FROM events WHERE lower(name) = 'signup'\n",
  );

  const profile = [
    "--user-data-dir=" + join(temp, "user"),
    "--extensions-dir=" + join(temp, "extensions"),
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
  ];
  execFileSync(code, [...profile, "--install-extension", resolve(vsix)], {
    stdio: "inherit",
  });
  const result = join(temp, "result");
  const driver = join(import.meta.dirname, "release");
  const run = spawnSync(
    code,
    [
      ...profile,
      "--new-window",
      "--wait",
      "--disable-workspace-trust",
      "--disable-updates",
      "--skip-welcome",
      "--skip-release-notes",
      "--extensionDevelopmentPath=" + driver,
      "--extensionTestsPath=" + join(driver, "index.cjs"),
      project,
    ],
    {
      encoding: "utf8",
      timeout: 180_000,
      env: {
        ...process.env,
        CLICKBOX_TEST_RESULT: result,
        CLICKBOX_TEST_VERSION: JSON.parse(
          readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
        ).version,
      },
    },
  );
  const text = existsSync(result) ? readFileSync(result, "utf8") : "";
  console.log(text);
  if (run.status !== 0 || !text.endsWith("passed\n")) {
    console.log(
      run.status,
      run.signal,
      run.stdout,
      run.stderr,
      run.error ?? "",
    );
    throw Error("The extension smoke test failed");
  }
} finally {
  // The window outlives the command if the test timed out.
  spawnSync("pkill", ["-f", temp]);
  rmSync(temp, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}
