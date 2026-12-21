import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { migrationStatements } from "@clickbox/core/lexer";

// Real CREATE TABLE statements, by file. See LICENSES.md for their origin.
export const statements = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files = (yield* fs.readDirectory(import.meta.dirname)).filter((f) =>
    f.endsWith(".sql"),
  );
  return yield* Effect.forEach(files.sort(), (file) =>
    fs.readFileString(join(import.meta.dirname, file)).pipe(
      Effect.flatMap(migrationStatements),
      Effect.map((sql) => ({ file, sql })),
    ),
  );
});
