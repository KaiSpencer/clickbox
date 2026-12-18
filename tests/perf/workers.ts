// Four forks kept compiler and editor startup off the same worker while
// bounding concurrent native chDB sessions on the integration suite.
export const workers = Number(process.env.CLICKBOX_TEST_WORKERS ?? 4);
if (!Number.isSafeInteger(workers) || workers < 1)
  throw Error("CLICKBOX_TEST_WORKERS must be a positive integer");
