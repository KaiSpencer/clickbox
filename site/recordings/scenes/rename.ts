import { Project } from "../project.ts";
import { Stage } from "../stage.ts";

const schema = `CREATE TABLE events
(
    id UInt64,
    workspace_id UInt64,
    name String,
    created_at DateTime
)
ENGINE = MergeTree
ORDER BY (workspace_id, id)`;
const query = `SELECT id, name
FROM events
WHERE workspace_id = {workspaceId:UInt64}
ORDER BY id DESC
LIMIT 20`;
const app = `import recent from "./queries/recent.sql";
import { client } from "./client.ts";

const rows = await recent.run(client, {
  workspaceId: 42n,
});
for (const row of rows) {
  console.log(row.name);
}`;

// Rename a column and follow the change to the query and its caller.
export async function rename() {
  const project = new Project("rename", {
    "schema/events.sql": schema,
    "queries/recent.sql": query,
    "app.ts": app,
    "client.ts": `import { createClient } from "@clickhouse/client";
export const client = createClient();
`,
    "package.json": JSON.stringify({ type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        strict: true,
        module: "nodenext",
        target: "esnext",
        allowImportingTsExtensions: true,
        types: ["node"],
      },
      contentMappers: [{ package: "clickbox-cli", extensions: [".sql"] }],
      include: ["*.ts", "queries/**/*.sql"],
    }),
  });
  project.clickbox(["migrate", "init"]);
  project.clickbox(["migrate", "generate", "initial"]);
  project.clickbox(["check"]);
  if (project.problems().length) throw Error("The project must start clean");

  const stage = new Stage({
    step: 1,
    caption: "Rename a column in your schema",
    focus: "left",
    left: { file: "schema/events.sql", code: schema },
    right: { file: "app.ts", code: app },
    terminal: [{ text: "", kind: "command" }],
  });
  const { left, right, terminal } = stage.state;
  stage.hold(1400);
  stage.edit("left", "name", "title");
  project.write(left.file, left.code);
  stage.hold(900);

  stage.say(2, "Clickbox writes the migration");
  terminal.length = 0;
  const generate = ["migrate", "generate", "rename_title"];
  stage.command("npx clickbox " + generate.join(" "));
  const { asked, lines } = await project.ask(
    generate,
    /Rename .* to which column\?.*: /,
    "title",
  );
  stage.print({ text: asked });
  stage.hold(1100);
  stage.type("title", 70);
  stage.hold(300);
  stage.print(
    ...lines.map((text) => ({
      text,
      kind: text.startsWith("Created") ? ("dim" as const) : ("ok" as const),
    })),
  );
  stage.hold(2000);

  stage.say(3, "It finds the query you broke");
  stage.command("npx clickbox check");
  stage.print(
    ...project
      .clickbox(["check"], 1)
      .map((text) => ({ text, kind: "error" as const })),
  );
  stage.hold(1500);
  Object.assign(left, { file: "queries/recent.sql", code: query });
  delete left.selection;
  stage.state.focus = "left";
  stage.hold(700);
  stage.edit("left", "name", "title");
  project.write(left.file, left.code);
  stage.hold(400);

  stage.say(4, "TypeScript finds the code that used it");
  const [problem, ...others] = project.problems();
  if (problem?.file !== "app.ts" || others.length)
    throw Error("Expected one error in app.ts");
  right.problem = problem;
  stage.hold(2200);
  stage.edit("right", "row.name", "row.title");
  project.write(right.file, right.code);
  if (project.problems().length) throw Error("The project must end clean");
  stage.hold(700);

  stage.command("npx clickbox check");
  stage.print(
    ...project.clickbox(["check"]).map((text) => ({
      text,
      kind: "ok" as const,
    })),
  );
  stage.say(0, "Schema, SQL and TypeScript agree again");
  stage.hold(3000);
  return stage.frames;
}
