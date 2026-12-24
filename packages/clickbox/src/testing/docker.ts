import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export const image =
  "clickhouse/clickhouse-server:26.8@sha256:c6b206e985659854706fa3b3f2d2c65811f0992401e759b409c569f2ac01715a";

const exec = promisify(execFile);
async function docker(...args: string[]) {
  try {
    return (await exec("docker", args)).stdout.trim();
  } catch (cause) {
    throw new Error(
      "Clickbox needs a running local Docker daemon. docker " +
        args[0] +
        " failed: " +
        (cause as { stderr?: string }).stderr,
      { cause },
    );
  }
}

export async function startContainer() {
  const password = randomUUID();
  const id = await docker(
    "run",
    "--rm",
    "-d",
    "--label",
    "clickbox.disposable=true",
    "-p",
    "127.0.0.1::8123",
    "-e",
    "CLICKHOUSE_PASSWORD=" + password,
    image,
  );
  const close = async () => {
    await docker("rm", "-f", id);
  };
  try {
    for (let i = 0; i < 60; i++) {
      const address = await docker("port", id, "8123/tcp");
      if (!/^127\.0\.0\.1:\d+$/.test(address)) {
        await delay(300);
        continue;
      }
      const url = "http://" + address;
      const response = await fetch(url + "/ping", {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (response?.ok && (await response.text()).trim() === "Ok.")
        return { url, password, close };
      await delay(300);
    }
    throw Error("Timed out waiting for ClickHouse container " + id);
  } catch (error) {
    await close();
    throw error;
  }
}
