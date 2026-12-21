import { Effect } from "effect";
import { it } from "@effect/vitest";
import { expect } from "vitest";
import { parseStages, publish, releaseOrder } from "./stages.ts";

const core = {
  packageName: "clickbox",
  version: "1.0.0",
  tag: "latest",
  status: "staged",
  id: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
};
const cli = {
  ...core,
  packageName: "clickbox-cli",
  id: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb",
};

it("only offers pending ClickBox stages, with the library first", () => {
  expect(
    parseStages(
      JSON.stringify([
        cli,
        { ...core, packageName: "other" },
        core,
        { ...cli, status: "expired" },
      ]),
    ),
  ).toEqual([core, cli]);
  expect(() =>
    parseStages(JSON.stringify([{ ...core, id: "--help" }])),
  ).toThrow();
});

it("keeps every selected stage and publishes the highest version last per package", () => {
  const older = { ...cli, version: "0.2.0" };
  const newer = { ...cli, version: "0.10.0" };
  const candidate = { ...cli, version: "0.10.0-rc.1", tag: "next" };
  expect(releaseOrder([newer, core, older, candidate])).toEqual([
    core,
    older,
    candidate,
    newer,
  ]);
  expect(releaseOrder([older])).toEqual([older]);
});

it.effect("reads an OTP per approval and stops at the first failure", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const services = {
      otp: Effect.sync(() => {
        calls.push("otp");
        return "fake";
      }),
      approve: (stage: typeof core, code: string) =>
        Effect.suspend(() => {
          calls.push(stage.packageName + " " + code);
          return stage === cli ? Effect.fail(new Error("failed")) : Effect.void;
        }),
    };
    yield* publish([], services);
    expect(calls).toEqual([]);
    const error = yield* Effect.flip(
      publish([core, cli, { ...core, tag: "next" }], services),
    );
    expect(error.message).toBe("failed");
    expect(calls).toEqual(["otp", "clickbox fake", "otp", "clickbox-cli fake"]);
  }),
);
