// Type-checked and run inside the test's temporary project. The exact Row types
// below prove what the mapper inferred, and the model proves the values.
import assert from "node:assert/strict";
import { createClient } from "@clickhouse/client";
import insertBet from "./commands/bet.sql";
import insertBets, { type Row as NewBet } from "./commands/bets.sql";
import asof from "./queries/asof.sql";
import everything, { type Row as Everything } from "./queries/everything.sql";
import shapes, { type Row as Shape } from "./queries/shapes.sql";
import timeline, { type Row as Hour } from "./queries/timeline.sql";
import { bets, decimal, groupBy, hour, players, sum } from "./model.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type Differing<A, B> = {
  [K in keyof A | keyof B]: K extends keyof A & keyof B
    ? Equal<A[K], B[K]> extends true
      ? never
      : K
    : K;
}[keyof A | keyof B];
type Expected = {
  readonly player: number;
  readonly "naïve 🎲 name": string;
  readonly group: string | null;
  readonly "count()": bigint;
  readonly total: string;
  readonly luck: number | null;
  readonly tower: ReadonlyArray<readonly [bigint, number]>;
  readonly moods: ReadonlyArray<readonly [string, bigint]>;
  readonly spread: ReadonlyArray<bigint>;
  readonly words: ReadonlyArray<string>;
  readonly newest: readonly [bigint, string];
  readonly richest: bigint;
  readonly seat: number;
  readonly decoy: string;
  readonly previous: string;
  readonly rolled: bigint;
};
const differing: Differing<Everything, Expected>[] = [];
differing satisfies never[];
true satisfies Equal<
  Hour["faces"],
  readonly [ReadonlyArray<number>, ReadonlyArray<bigint>]
>;
true satisfies Equal<Hour["latest"], readonly [string, ReadonlyArray<number>]>;
true satisfies Equal<Shape["wallet"], bigint>;
true satisfies Equal<Shape["anything"], unknown>;
true satisfies Equal<Shape["spot"], readonly [number, number]>;
true satisfies Equal<
  Shape["moons.craters"],
  ReadonlyArray<ReadonlyArray<number>>
>;

const client = createClient({ url: process.env.CLICKBOX_URL! });
const all = bets(0, 2000);
try {
  const chosen = all.filter((b) => b.player >= 1 && b.player <= 5);
  const params = {
    depth: 5,
    since: "2024-01-01",
    players: [1, 2, 3, 4, 5],
    tags: ["k0", "k1", "k2", "k3", "k4"],
    floor: "0",
    top: 3,
  };
  const rows = await everything.run(client, params);
  const totals = [...groupBy(chosen, (b) => b.player)]
    .map(([player, own]) => ({ player, own, total: sum(own.map(stake)) }))
    .sort((a, b) => (a.total < b.total ? 1 : -1));
  assert.deepEqual(
    rows.map((r) => [r.rolled, r.player, r.total]),
    [
      ...totals.slice(0, 3).map((t) => [0n, t.player, decimal(t.total)]),
      [1n, 0, decimal(sum(chosen.map(stake)))],
      ...totals.slice(0, 2).map((t) => [1n, t.player, decimal(t.total)]),
    ],
  );
  const [first] = rows;
  const [best, second] = totals;
  const own = best!.own;
  const pips = BigInt(own[0]!.faces.reduce((a, b) => a + b));
  const mood = (name: string) => own.filter((b) => b.mood === name).length;
  assert.deepEqual(first, {
    player: best!.player,
    "naïve 🎲 name": players[best!.player]!.name,
    group: players[best!.player]!.group,
    "count()": BigInt(own.length),
    total: decimal(best!.total),
    luck: mood("🤑") / mood("bust"),
    tower: [
      [1n, 1],
      [2n, 2],
      [6n, 3],
      [24n, 4],
      [120n, 5],
    ],
    moods: [
      ["bust", BigInt(mood("bust"))],
      ["it's fine", BigInt(mood("it's fine"))],
      ["🤑", BigInt(mood("🤑"))],
    ],
    // Every bet by one player has the same dice.
    spread: [pips, pips],
    words: ["from"],
    newest: [own.at(-1)!.id, "0.0000000000"],
    richest: 2n ** 256n - 1n - own[0]!.id,
    seat: Math.max(...own.map((b) => b.seat)),
    decoy: "{not:UInt8} -- a parameter /* or a comment */",
    previous: decimal(second!.total),
    rolled: 0n,
  });
  assert.deepEqual(
    await Array.fromAsync(everything.stream(client, params)),
    rows,
  );

  const hours = groupBy(all, hour);
  const until = "2024-03-01T00:00:00Z";
  const seen = await timeline.run(client, { until, n: 1000 });
  assert.ok(seen.length > 20);
  let running = 0n;
  for (const row of seen) {
    const group = hours.get(row.hour)!;
    running += BigInt(group.length);
    const last = group.at(-1)!;
    assert.equal(
      row.gamblers,
      BigInt(new Set(group.map((b) => b.player)).size),
    );
    assert.deepEqual(row.latest, ["from", last.faces]);
    if (row.hour < "2024-02-29T18") assert.equal(row.day_bets, running);
    const faces = new Map<number, bigint>();
    for (const face of group.flatMap((b) => b.faces))
      faces.set(face, (faces.get(face) ?? 0n) + BigInt((face % 6) + 1));
    const keys = [...faces.keys()].sort((a, b) => a - b);
    assert.deepEqual(row.faces, [keys, keys.map((k) => faces.get(k)!)]);
  }

  const shaped = await shapes.run(client, { below: 3n });
  assert.equal(shaped.length, 6);
  assert.deepEqual(
    shaped.map((r) => [r.id, r.moon, r.crater, r.kind, r.b, r.spot]),
    [
      [0n, "Io", [1, 2], "String", 0n, [0, 0]],
      [0n, "Europa", [], "String", 0n, [0, 0]],
      [1n, "Io", [1, 2], "UInt64", 1n, [1, -1]],
      [1n, "Europa", [], "UInt64", 1n, [1, -1]],
      [2n, "Io", [1, 2], "Array(Float64)", 2n, [2, -2]],
      [2n, "Europa", [], "Array(Float64)", 2n, [2, -2]],
    ],
  );
  assert.deepEqual(shaped[2]!.tags, [["k1", [null, "v'"]]]);
  assert.equal(shaped[2]!.wallet, 2n ** 256n - 2n);
  assert.equal(shaped[2]!.nonce, "00FF".repeat(8));
  assert.equal(shaped[2]!.anything, 1n);
  assert.equal(shaped[2]!["pips²"], 25n);

  // The 20 bets with no earlier bet by the same player tie for first place.
  const alone = await asof.run(client, { id: 60n });
  assert.deepEqual(
    alone.map((r) => r.id).sort((a, b) => Number(a - b)),
    // The bet that follows bet 0 has 0 as its real predecessor.
    bets(0, 21).map((b) => b.id),
  );

  // Values at the edge of their types, on both write paths.
  const edge = {
    id: 2n ** 64n - 1n,
    player: 2 ** 32 - 1,
    at: "2262-04-11T23:47:16.854775807Z",
    stake: "9".repeat(56) + "." + "9".repeat(20),
    dice: [{ face: 20, odds: "-" + "9".repeat(28) + "." + "9".repeat(10) }],
    select: "'; DROP TABLE bets; -- 🎲\0\n\\",
  };
  await insertBet.execute(client, edge);
  const bulk = [
    { ...edge, id: 2n ** 64n - 2n, at: "1970-01-01T00:00:00.000000001Z" },
  ] satisfies readonly NewBet[];
  await insertBets.insert(client, bulk);
  // The server enforces its own CHECK, and Clickbox reports the refusal.
  await assert.rejects(insertBets.insert(client, [{ ...bulk[0]!, dice: [] }]));
  // Clickbox refuses this one before it sends anything.
  await assert.rejects(
    insertBet.execute(client, { ...edge, stake: "1" + "0".repeat(56) }),
    { _tag: "InvalidParameter" },
  );
} finally {
  await client.close();
}

function stake(b: { readonly stake: bigint }) {
  return b.stake;
}
