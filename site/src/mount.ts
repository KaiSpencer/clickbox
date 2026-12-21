import { Effect, Scope, Exit } from "effect";
export const mount = <A>(task: Effect.Effect<A, never, Scope.Scope>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      window.addEventListener("pagehide", (event) => {
        if (!event.persisted) Effect.runFork(Scope.close(scope, Exit.void));
      });
      return yield* Scope.provide(task, scope);
    }),
  );
