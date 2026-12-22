import { Effect } from "effect";
import { it, expect } from "@effect/vitest";
import { recordedIdentities, tableIds } from "./schema.ts";
import type { MigrationSteps } from "./source.ts";

it.effect("follows both UUIDs through a swap, recorded or not", () =>
  Effect.gen(function* () {
    const step = { digest: "digest", sql: "", target: "events" };
    const steps: MigrationSteps = [
      { ...step, kind: "create", path: "a" },
      { ...step, kind: "create", target: "events_new", path: "b" },
      { ...step, kind: "exchangeTables", to: "events_new", path: "c" },
      {
        ...step,
        kind: "renameTable",
        target: "events_new",
        to: "z",
        path: "d",
      },
    ];
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const created = (path: string, name: string, uuid: string) => ({
      phase: "succeeded" as const,
      path,
      digest: step.digest,
      attempt: crypto.randomUUID(),
      table_ids: tableIds([{ name, uuid }]),
    });
    const events = [created("a", "events", a), created("b", "events_new", b)];
    expect(yield* recordedIdentities(steps.slice(0, 3), events)).toEqual(
      new Map([
        ["events", b],
        ["events_new", a],
      ]),
    );
    expect(yield* recordedIdentities(steps, events)).toEqual(
      new Map([
        ["events", b],
        ["z", a],
      ]),
    );
    // A table created before UUIDs were recorded.
    expect(
      yield* recordedIdentities(steps.slice(0, 3), events.slice(1)),
    ).toEqual(new Map([["events", b]]));
  }),
);

it.effect("tracks UUIDs through a rename, drop and reuse of a name", () =>
  Effect.gen(function* () {
    const step = { digest: "digest", sql: "", target: "events" };
    const create = { ...step, kind: "create", path: "a" } as const;
    const steps: MigrationSteps = [
      create,
      { ...step, kind: "renameTable", to: "archive", path: "b" },
      { ...create, path: "c" },
      { ...step, kind: "dropTable", target: "archive", path: "d" },
    ];
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    const events = [b, a].map((uuid) => ({
      phase: "succeeded" as const,
      path: uuid === a ? "a" : "c",
      digest: step.digest,
      attempt: crypto.randomUUID(),
      table_ids: tableIds([{ name: "events", uuid }]),
    }));
    expect(yield* recordedIdentities(steps.slice(0, 3), events)).toEqual(
      new Map([
        ["archive", a],
        ["events", b],
      ]),
    );
    expect(yield* recordedIdentities(steps, events)).toEqual(
      new Map([["events", b]]),
    );
    expect(yield* recordedIdentities(steps, [])).toEqual(new Map());
    expect(
      tableIds([
        { name: "events", uuid: "00000000-0000-0000-0000-000000000000" },
      ]),
    ).toBe("[]");
  }),
);

it.effect("knows no UUID of a table while a view replaces it", () =>
  Effect.gen(function* () {
    const step = { digest: "digest", sql: "" };
    const view = {
      ...step,
      kind: "view",
      target: "v",
      destination: "t",
      refresh: true,
      replaces: true,
    } as const;
    const drop = { ...step, kind: "dropView", target: "v" } as const;
    const steps: MigrationSteps = [
      { ...step, kind: "create", target: "t", path: "a" },
      { ...view, path: "b" },
      { ...drop, path: "c" },
      { ...view, path: "d" },
    ];
    const [created, released] = [crypto.randomUUID(), crypto.randomUUID()];
    const event = (path: string, uuid: string) => ({
      phase: "succeeded" as const,
      path,
      digest: step.digest,
      attempt: crypto.randomUUID(),
      table_ids: tableIds([{ name: "t", uuid }]),
    });
    const events = [event("c", released), event("a", created)];
    const known = (count: number) =>
      Effect.map(recordedIdentities(steps.slice(0, count), events), (ids) =>
        ids.get("t"),
      );
    expect(yield* known(1)).toBe(created);
    expect(yield* known(2)).toBeUndefined();
    expect(yield* known(3)).toBe(released);
    expect(yield* known(4)).toBeUndefined();
    // Without the event, the old UUID must not come back.
    expect(
      yield* recordedIdentities(steps.slice(0, 3), [event("a", created)]),
    ).toEqual(new Map());
    // One event can accept both statements, or a single one.
    const dir = "20261222000000_accept_drift";
    const statement = (n: number) => `${dir}/migration.sql#0000000${n}`;
    for (const [path, dropped] of [
      [
        dir,
        [
          { ...drop, path: statement(1) },
          { ...step, kind: "create", target: "u", path: statement(2) },
        ],
      ],
      [dir + "/migration.sql", [{ ...drop, path: dir + "/migration.sql" }]],
    ] as const)
      expect(
        (yield* recordedIdentities(
          [...steps.slice(0, 2), ...dropped],
          [
            event("a", created),
            { ...event(path, released), phase: "accepted" },
          ],
        )).get("t"),
      ).toBe(released);
    // An append view leaves the table as it is.
    const { replaces: _, ...appends } = view;
    expect(
      (yield* recordedIdentities(
        [steps[0]!, { ...appends, path: "b" }],
        events,
      )).get("t"),
    ).toBe(created);
  }),
);
