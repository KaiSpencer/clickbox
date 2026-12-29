import { setTimeout } from "node:timers/promises";
import { Project } from "../project.ts";
import { Server } from "../server.ts";
import { Stage } from "../stage.ts";

const months = [1, 2, 3, 4, 5, 6].map((month) => `2025-0${month}`);
const total = 60_000_000;
const view = `CREATE MATERIALIZED VIEW
  daily_counts_mv TO daily_counts AS
SELECT day, count() AS n
FROM events
GROUP BY day`;

type Status = { batches: { phase: string; attempt?: string }[] };

// Stop a backfill partway, then resume it.
export async function backfill() {
  const server = new Server();
  try {
    server.start();
    return await record(server);
  } finally {
    server.stop();
  }
}

async function record(server: Server) {
  const project = new Project(
    "backfill",
    {
      "schema/events.sql": `CREATE TABLE events (id UInt64, day Date)
ENGINE = MergeTree PARTITION BY toYYYYMM(day) ORDER BY id`,
      "schema/daily_counts.sql": `CREATE TABLE daily_counts (day Date, n UInt64)
ENGINE = MergeTree ORDER BY day`,
      "package.json": JSON.stringify({ type: "module" }),
      "tsconfig.json": JSON.stringify({
        contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
      }),
    },
    server.url,
  );
  project.clickbox(["migrate", "init"]);
  project.clickbox(["migrate", "generate", "tables"]);
  project.clickbox(["migrate", "apply"]);
  await server.query(`INSERT INTO events
SELECT number, toDate('2025-01-01') + number % 181 FROM numbers(${total})`);
  // The view arrives after the rows, so it has seen none of them.
  project.write("schema/daily_counts_mv.sql", view);
  project.clickbox(["migrate", "generate", "view"]);
  project.clickbox(["migrate", "apply"]);
  const job = "daily_counts";
  project.clickbox(
    `backfill create ${job} --view daily_counts_mv --from 2025-01-01 --to 2025-07-01 --strategy partition`.split(
      " ",
    ),
  );

  const status = () =>
    JSON.parse(
      project.clickbox(["backfill", "status", job, "--json"]).join("\n"),
    ) as Status;
  const verified = ({ batches }: Status) =>
    batches.filter(({ phase }) => phase === "verified");
  // The job copies one month at a time, in order. This is what the table held
  // after a number of them.
  const counted = async (done: number) =>
    Number(
      await server.query(
        `SELECT sum(n) FROM daily_counts WHERE day < toDate('2025-01-01') + INTERVAL ${done} MONTH`,
      ),
    );
  const show = async (done: number, copying: boolean) => {
    const rows = (await counted(done)).toLocaleString("en-US");
    stage.state.right = {
      file: `daily_counts: ${rows} of ${total.toLocaleString("en-US")} events`,
      code: "",
      batches: months.map((label, i) => ({
        label,
        state:
          i < done ? "verified" : i === done && copying ? "copying" : "waiting",
      })),
    };
  };

  const stage = new Stage({
    step: 1,
    caption: "A new view misses the rows you already had",
    focus: "left",
    left: { file: "schema/daily_counts_mv.sql", code: view },
    right: { file: "", code: "" },
    terminal: [{ text: "", kind: "command" }],
  });
  if (await counted(6)) throw Error("The view must start empty");
  await show(0, false);
  stage.hold(3000);

  stage.say(2, "Fill them in, one month at a time");
  stage.state.terminal.length = 0;
  const run = ["backfill", "run", job, "--ingestion-paused"];
  stage.command("npx clickbox " + run.join(" "));
  const running = project.start(run);
  while (
    Number(await server.query("SELECT uniq(toYYYYMM(day)) FROM daily_counts")) <
    2
  ) {
    if (running.child.exitCode !== null) throw Error("The backfill ended");
    await setTimeout(20);
  }
  running.child.kill("SIGINT");
  const [code, output] = await running.finished;
  const stopped = verified(status());
  const done = stopped.length;
  if (code !== 130 || output || done < 2 || done > 4)
    throw Error(`Stopped after ${done} batches with ${code}\n${output}`);
  stage.state.focus = "right";
  for (let i = 0; i < done; i++) {
    await show(i, true);
    // Ctrl+C lets the batch that is being copied finish.
    if (i === done - 1) {
      stage.hold(500);
      stage.say(3, "Stop it partway");
      stage.print({ text: "^C", kind: "error" });
    }
    stage.hold(900);
  }
  await show(done, false);
  stage.hold(2000);

  stage.say(4, "Resume where it stopped");
  const resume = ["backfill", "resume", job, "--ingestion-paused"];
  stage.command("npx clickbox " + resume.join(" "));
  const lines = project.clickbox(resume);
  const finished = verified(status());
  if (
    finished.length !== months.length ||
    stopped.some(({ attempt }, i) => attempt !== finished[i]!.attempt)
  )
    throw Error("Resuming must keep the finished batches");
  if ((await counted(6)) !== total) throw Error("The counts must be complete");
  stage.state.focus = "right";
  for (let i = done; i < months.length; i++) {
    await show(i, true);
    stage.hold(800);
  }
  await show(months.length, false);
  stage.print(...lines.map((text) => ({ text, kind: "ok" as const })));
  stage.say(0, "Every row counted once, and checked");
  stage.hold(3800);
  return stage.frames;
}
