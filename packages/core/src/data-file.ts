import * as Effect from "effect/Effect";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { DatabaseError } from "./database.ts";

// Apart from the entry point, which also runs in a browser.
/** Read a data file while it is sent, because it can be large. */
export const withFile = <A, E, R>(
  file: string,
  use: (values: Readable) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.callback<Readable, DatabaseError>((resume) => {
      const values = createReadStream(file);
      values.once("open", () => resume(Effect.succeed(values)));
      // Keep this listener. Without one an error would end the process.
      values.on("error", (cause) =>
        resume(
          Effect.fail(
            // Nothing was sent, so the outcome is known.
            new DatabaseError({ operation: "open", cause, reason: "FILE" }),
          ),
        ),
      );
      return Effect.sync(() => values.destroy());
    }),
    use,
    (values) => Effect.sync(() => values.destroy()),
  );
