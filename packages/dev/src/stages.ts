import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { Console, Data, Effect, Schema } from "effect";

import semver from "semver";

const Stage = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  packageName: Schema.String,
  version: Schema.String,
  tag: Schema.String,
  status: Schema.String,
});
export type Stage = typeof Stage.Type;
const decode = Schema.decodeUnknownSync(Schema.Array(Stage));
const packages = ["clickbox", "clickbox-cli"];

export function parseStages(json: string) {
  return decode(JSON.parse(json))
    .filter((s) => s.status === "staged" && packages.includes(s.packageName))
    .sort(
      (a, b) =>
        packages.indexOf(a.packageName) - packages.indexOf(b.packageName),
    );
}

export const label = (s: Stage) => `${s.packageName}@${s.version} → ${s.tag}`;

const execute = promisify(execFile);
const registry = "--registry=https://registry.npmjs.org/";
const npm = [registry, "--logs-max=0", "--fetch-retries=0"];

export class LoginRequired extends Data.TaggedError("LoginRequired")<{
  readonly message: string;
}> {}

/** Reads npm's `--json` error output, which goes to stdout when a command fails. */
export function listError(cause: unknown) {
  try {
    const { error } = JSON.parse((cause as { stdout: string }).stdout);
    if (error.code === "E401" || error.code === "ENEEDAUTH")
      return new LoginRequired({
        message: "npm login is missing or expired. Run npm login and retry.",
      });
  } catch {
    // Not an npm JSON error, so report the general failure.
  }
  return new Error("Cannot list stages. Check npm stage list --json.");
}

const list = Effect.tryPromise({
  try: async () =>
    parseStages(
      (
        await execute("npm", ["stage", "list", "--json", ...npm], {
          maxBuffer: 8 * 1024 * 1024,
        })
      ).stdout,
    ),
  catch: listError,
});

// npm owns the terminal here so it can show its prompts and open the browser.
const login = Effect.tryPromise({
  try: async () => {
    const child = spawn("npm", ["login", registry, "--logs-max=0"], {
      stdio: "inherit",
    });
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error();
  },
  catch: () => new Error("npm login did not complete."),
});

/** Lists stages, logging in at most once if npm rejects the session. */
export const listWithLogin = (
  interactive: boolean,
  services: {
    list: Effect.Effect<Stage[], Error>;
    login: Effect.Effect<void, Error>;
  } = { list, login },
) =>
  services.list.pipe(
    Effect.catch((error) =>
      interactive && error instanceof LoginRequired
        ? Console.log("npm login is missing or expired. Logging in.").pipe(
            Effect.andThen(services.login),
            Effect.andThen(services.list),
          )
        : Effect.fail(error),
    ),
  );

export const otp = Effect.tryPromise({
  try: async () => {
    const item = process.env.CLICKBOX_NPM_ITEM || "npmjs.com";
    const code = (
      await execute("op", ["item", "get", item, "--otp"])
    ).stdout.trim();
    if (!/^\d{6}$/.test(code)) throw new Error();
    return code;
  },
  catch: () =>
    new Error(
      "Cannot read npm OTP. Check 1Password CLI access and CLICKBOX_NPM_ITEM.",
    ),
});

const approve = (stage: Stage, code: string) =>
  Effect.tryPromise({
    try: async () => {
      await execute("npm", ["stage", "approve", stage.id, ...npm], {
        env: { ...process.env, npm_config_otp: code },
      });
    },
    catch: () =>
      new Error(
        `Could not confirm publication of ${label(stage)}. Check npm stage list and the registry before retrying.`,
      ),
  });

export const releaseOrder = (selected: readonly Stage[]) =>
  selected.toSorted(
    (a, b) =>
      packages.indexOf(a.packageName) - packages.indexOf(b.packageName) ||
      semver.compare(a.version, b.version),
  );

export const publish = (
  selected: readonly Stage[],
  services = { otp, approve },
) =>
  Effect.forEach(
    selected,
    (stage) =>
      Effect.gen(function* () {
        const code = yield* services.otp;
        yield* services.approve(stage, code);
        yield* Console.log(`Published ${label(stage)}`);
      }),
    { concurrency: 1, discard: true },
  );
