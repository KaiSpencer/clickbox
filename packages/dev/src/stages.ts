import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Console, Effect, Schema } from "effect";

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
const npm = [
  "--registry=https://registry.npmjs.org/",
  "--logs-max=0",
  "--fetch-retries=0",
];

export const list = Effect.tryPromise({
  try: async () =>
    parseStages(
      (
        await execute("npm", ["stage", "list", "--json", ...npm], {
          maxBuffer: 8 * 1024 * 1024,
        })
      ).stdout,
    ),
  catch: () =>
    new Error("Cannot list stages. Check npm stage list --json and npm login."),
});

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

export const validateSelection = (selected: readonly Stage[]) => {
  const tags = new Set<string>();
  for (const stage of selected) {
    const key = stage.packageName + "@" + stage.tag;
    if (tags.has(key))
      return Effect.fail(
        new Error("Choose only one version for " + key + " per run."),
      );
    tags.add(key);
  }
  return Effect.void;
};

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
