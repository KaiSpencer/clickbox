import { subscribe, unsubscribe } from "./membership.ts";
import { platform } from "@clickbox/core/platform";
import {
  Projects,
  isSource,
  migrationDirectory,
  rootsFor,
  openProject,
  rejectProject,
  closeProject,
  engineFor,
  sourceError,
} from "@clickbox/analyzer/project";
import { diagnostic } from "@clickbox/analyzer/diagnostics";
import {
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { queryModule } from "./editor.ts";
import { analyze } from "@clickbox/analyzer";
const Request = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  method: Schema.String,
  params: Schema.Struct({
    configFileName: Schema.optional(Schema.String),
    projectHandle: Schema.optional(Schema.String),
    // Accept any source here so a mistyped value gets its own diagnostic
    // instead of failing every request.
    options: Schema.optional(
      Schema.Struct({
        migrations: Schema.optional(Schema.String),
        source: Schema.optional(Schema.Unknown),
      }),
    ),
    protocolVersion: Schema.optional(Schema.Number),
    content: Schema.optional(Schema.String),
  }),
});
const decodeRequest = Schema.decodeUnknownEffect(Request);

const dispatch = Effect.fn("Mapper.dispatch")(function* ({
  method,
  params,
}: typeof Request.Type) {
  const key = params.projectHandle ?? "";
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params.protocolVersion ?? 1,
        positionEncoding: "utf-8",
        diagnosticSource: "clickbox",
      };
    case "openProject": {
      const source = params.options?.source;
      const migrations = params.options?.migrations;
      if (source !== undefined && !isSource(source)) {
        unsubscribe(key);
        const config = yield* rejectProject(key, "tsconfig.json", sourceError);
        return {
          ...config,
          optionDiagnostics: [
            { path: ["source"], messageText: sourceError, code: 1 },
          ],
        };
      }
      if (source !== "desired") unsubscribe(key);
      // Without a marker the project still opens. Only new and removed
      // definition files go unnoticed until the next change.
      const marker =
        source === "desired"
          ? subscribe(
              key,
              rootsFor(
                migrationDirectory(params.configFileName ?? "tsconfig.json", {
                  migrations,
                }),
                "desired",
              ),
            )
          : undefined;
      const config = yield* openProject(
        key,
        params.configFileName ?? "tsconfig.json",
        migrations ?? "migrations",
        source,
      );
      if (marker) config.watchedFiles.push(marker);
      return { ...config, optionDiagnostics: [] };
    }
    case "closeProject":
      unsubscribe(key);
      yield* closeProject(key);
      return {};
    case "transform": {
      const sql = params.content ?? "";
      const analysis = Effect.gen(function* () {
        const context = yield* engineFor(key);
        return yield* analyze(sql).pipe(Effect.provideContext(context));
      });
      return yield* analysis.pipe(
        Effect.flatMap((result) => queryModule(sql, result)),
        Effect.catch((error) => {
          const issue = diagnostic(error);
          const messageText = "Clickbox analysis failed: " + issue.message;
          const span = issue.span ?? {
            start: 0,
            length: Buffer.byteLength(sql),
          };
          return Effect.succeed({
            extension: ".ts",
            text: [
              'import type { Query } from "clickbox";',
              "export type Row = never; export type Params = never;",
              "declare const query: Query<never,Row>;",
              "export default query;",
            ].join("\n"),
            mappings: [],
            diagnostics: [
              {
                // Preserve the TypeScript mapper protocol diagnostic identifier.
                code: 1,
                messageText,
                start: span.start,
                length: span.length,
              },
            ],
          });
        }),
      );
    }
    default:
      return yield* Effect.fail("Unsupported method: " + method);
  }
});

// Let the transport own framing and UTF-8. Dispatch serially because chDB
// permits one live project per process.
const writer = new StreamMessageWriter(process.stdout);
const serve = Stream.callback<unknown, Error>((queue) =>
  Effect.gen(function* () {
    const reader = new StreamMessageReader(process.stdin);
    reader.onError((error) => Queue.failCauseUnsafe(queue, Cause.fail(error)));
    reader.onClose(() => Queue.endUnsafe(queue));
    const subscription = reader.listen((message) =>
      Queue.offerUnsafe(queue, message),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscription.dispose();
        reader.dispose();
        writer.dispose();
      }),
    );
  }),
).pipe(
  Stream.runForEach(
    Effect.fn("Mapper.respond")(function* (message) {
      const decoded = yield* Effect.result(decodeRequest(message));
      if (decoded._tag === "Failure") {
        const id =
          message && typeof message === "object" && "id" in message
            ? message.id
            : null;
        const response = {
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: "Invalid request" },
        };
        yield* Effect.tryPromise(() => writer.write(response));
        return;
      }
      const request = decoded.success;
      // One failed request must not end the process and with it every
      // other project the compiler has open.
      const payload = yield* dispatch(request).pipe(
        Effect.match({
          onSuccess: (result) => ({ result }),
          onFailure: (message) => ({ error: { code: -32603, message } }),
        }),
        Effect.catchDefect(() =>
          Effect.succeed({
            error: { code: -32603, message: "Clickbox request failed" },
          }),
        ),
      );
      const response = { jsonrpc: "2.0", id: request.id, ...payload };
      yield* Effect.tryPromise(() => writer.write(response));
    }),
  ),
);
const program = Effect.scoped(serve).pipe(
  Effect.provide([platform, Projects.layer]),
);
const directory = process.env.CLICKBOX_TRACE_DIR;
const tracer = directory
  ? (await import("./profile.ts")).mapperTracer(directory)
  : undefined;
await Effect.runPromise(tracer ? Effect.withTracer(program, tracer) : program);
