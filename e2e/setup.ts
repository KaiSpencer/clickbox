import { execFileSync } from "node:child_process";

export default function setup() {
  if (process.env.CLICKBOX_E2E_URL !== undefined) return;
  try {
    execFileSync(
      "docker",
      ["compose", "-f", "compose.yaml", "up", "-d", "--wait", "clickhouse"],
      {
        cwd: import.meta.dirname,
        stdio: "inherit",
      },
    );
  } catch (cause) {
    throw new Error(
      "Start Docker with Compose or set CLICKBOX_E2E_URL to a disposable server.",
      { cause },
    );
  }
}
