import { spawnSync } from "node:child_process";
import { join } from "node:path";

// A disposable ClickHouse, separate from the one that the E2E tests share.
export class Server {
  private readonly port = process.env.CLICKBOX_RECORDINGS_PORT ?? "18130";
  readonly url = `http://default:clickbox@127.0.0.1:${this.port}/clickbox_test`;
  private compose(...args: string[]) {
    const result = spawnSync(
      "docker",
      [
        "compose",
        "-p",
        "clickbox-recordings",
        "-f",
        join(import.meta.dirname, "../../e2e/compose.yaml"),
        ...args,
      ],
      {
        env: { ...process.env, CLICKBOX_E2E_PORT: this.port },
        encoding: "utf8",
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(result.stderr);
  }
  start() {
    this.stop();
    this.compose("up", "-d", "--wait", "clickhouse");
  }
  stop() {
    this.compose("down", "-v");
  }
  async query(sql: string) {
    const { origin } = new URL(this.url);
    const response = await fetch(origin + "/?database=clickbox_test", {
      method: "POST",
      headers: {
        "X-ClickHouse-User": "default",
        "X-ClickHouse-Key": "clickbox",
      },
      body: sql,
    });
    const text = await response.text();
    if (!response.ok) throw Error(text);
    return text.trim();
  }
}
