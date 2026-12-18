import { platform } from "@clickbox/core/platform";
import {
  openProject,
  MapperOptions,
  migrationDirectory,
  closeProject,
  engineFor,
} from "@clickbox/analyzer/project";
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
    options: Schema.optional(MapperOptions),
    protocolVersion: Schema.optional(Schema.Number),
    content: Schema.optional(Schema.String),
  }),
});
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Request),
);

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
      const file = params.configFileName ?? "tsconfig.json";
      const config = yield* openProject(
        key,
        migrationDirectory(file, params.options),
      );
      return { ...config, optionDiagnostics: [] };
    }
    case "closeProject":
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
          const reason = String("cause" in error ? error.cause : error);
          const messageText = "Clickbox analysis failed: " + reason;
          const span =
            "start" in error && "length" in error
              ? error
              : { start: 0, length: Buffer.byteLength(sql) };
          return Effect.succeed({
            extension: ".ts",
            text: [
              'import type { Query } from "clickbox";',
              "export type Row = never; export type Params = never;",
              "declare const query: Query<{readonly " +
                JSON.stringify(messageText) +
                ":never},Row>;",
              "export default query;",
            ].join("\n"),
            mappings: [],
            diagnostics: [
              {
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

// TypeScript frames JSON-RPC messages by byte length, independent of stdin chunks.
function frames() {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) =>
    Effect.try(() => {
      buffer = Buffer.concat([buffer, chunk]);
      const messages: string[] = [];
      while (true) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) break;
        const size = Number(
          /Content-Length:\s*(\d+)/i.exec(
            buffer.toString("ascii", 0, end),
          )?.[1],
        );
        if (!Number.isSafeInteger(size)) throw Error("Invalid content length");
        const next = end + 4 + size;
        if (next > buffer.length) break;
        messages.push(buffer.toString("utf8", end + 4, next));
        buffer = buffer.subarray(next);
      }
      return messages;
    });
}
const serve = Stream.fromAsyncIterable(process.stdin, (error) => error).pipe(
  Stream.mapEffect(frames()),
  Stream.flatMap((messages) => Stream.fromIterable(messages)),
  Stream.mapEffect((text) => decodeRequest(text)),
  Stream.runForEach(
    Effect.fn("Mapper.respond")(function* (request) {
      const payload = yield* dispatch(request).pipe(
        Effect.match({
          onSuccess: (result) => ({ result }),
          onFailure: (message) => ({ error: { code: -32603, message } }),
        }),
      );
      const json = JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        ...payload,
      });
      process.stdout.write(
        "Content-Length: " + Buffer.byteLength(json) + "\r\n\r\n" + json,
      );
    }),
  ),
);
const program = Effect.scoped(serve).pipe(Effect.provide(platform));
const directory = process.env.CLICKBOX_TRACE_DIR;
const tracer = directory
  ? (await import("./profile.ts")).mapperTracer(directory)
  : undefined;
await Effect.runPromise(tracer ? Effect.withTracer(program, tracer) : program);
