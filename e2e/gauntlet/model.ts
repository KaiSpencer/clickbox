// What seed.sql inserts, computed again without ClickHouse. The tests compare
// queries, views and backfills with this instead of with another query.
export type Bet = {
  readonly id: bigint;
  readonly player: number;
  /** Units of 10^-20, the scale of the column. */
  readonly stake: bigint;
  readonly faces: readonly number[];
  readonly mood: "bust" | "it's fine" | "🤑";
  readonly tag: string;
  /** Whole seconds since 1970. Every bet is 123456789 ns into its second. */
  readonly second: number;
  readonly seat: number;
};

const start = Date.UTC(2024, 1, 28, 18, 14, 59) / 1000;
export const bet = (n: number): Bet => ({
  id: BigInt(n),
  player: n % 20,
  stake: (BigInt(n) * 10n ** 20n) / 7n,
  faces: Array.from({ length: 1 + (n % 4) }, (_, i) => ((n + i) % 20) + 1),
  mood: (["bust", "it's fine", "🤑"] as const)[n % 3]!,
  tag: "k" + (n % 5),
  second: start + n * 37 * 60,
  seat: n % 100,
});
export const bets = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => bet(from + i));

// Player 19 is deleted by a later version of the row.
export const players = Array.from({ length: 20 }, (_, id) => ({
  id,
  group: (["whale", "shrimp", null] as const)[id % 3]!,
  name: "p🎲\\'" + id,
}));

export const decimal = (units: bigint, scale = 20) => {
  const digits = units.toString().padStart(scale + 1, "0");
  return digits.slice(0, -scale) + "." + digits.slice(-scale);
};
export const sum = (values: Iterable<bigint>) => {
  let total = 0n;
  for (const value of values) total += value;
  return total;
};
export const day = (b: Bet) =>
  new Date(b.second * 1000).toISOString().slice(0, 10);
export const hour = (b: Bet) =>
  new Date(b.second * 1000).toISOString().slice(0, 13) + ":00:00Z";
export const groupBy = <K>(all: readonly Bet[], key: (b: Bet) => K) => {
  const groups = new Map<K, Bet[]>();
  for (const b of all) {
    const group = groups.get(key(b));
    if (group) group.push(b);
    else groups.set(key(b), [b]);
  }
  return groups;
};
