import { Effect, FileSystem } from "effect";
import { join } from "node:path";
import { migrationStatements } from "@clickbox/core/lexer";

const read = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const files = (yield* fs.readDirectory(directory)).filter((f) =>
      f.endsWith(".sql"),
    );
    return yield* Effect.forEach(files.sort(), (file) =>
      fs.readFileString(join(directory, file)).pipe(
        Effect.flatMap(migrationStatements),
        Effect.map((sql) => ({ file, sql })),
      ),
    );
  });

// Real CREATE TABLE statements, by file. See LICENSES.md for their origin.
export const statements = read(import.meta.dirname);

// Real materialized views with the tables they need. Files reuse names, so each
// one needs its own database.
export const views = read(join(import.meta.dirname, "views"));
