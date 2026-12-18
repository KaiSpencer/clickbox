// Register before the SQL loader so transitive imports and lazy loads count too.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      /^(?:effect(?:\/|$)|@effect\/|@clickbox\/effect(?:\/|$))/.test(specifier)
    )
      throw new Error("Effect import in Promise path: " + specifier);
    return nextResolve(specifier, context);
  },
});
