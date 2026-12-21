import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Deterministic Clickbox projects for the migration benchmark. The same tier
// always produces byte-identical files: no clock, no Math.random.
export type Tier = {
  tables: number;
  columns: number;
  statements: number;
  batches: number;
};
export const tiers = {
  small: { tables: 100, columns: 5_000, statements: 300, batches: 100 },
  medium: { tables: 500, columns: 25_000, statements: 2_000, batches: 1_000 },
  large: {
    tables: 2_000,
    columns: 100_000,
    statements: 10_000,
    batches: 10_000,
  },
} satisfies Record<string, Tier>;
// Separate shapes: one very wide table, and one long column-only history.
export const shapes = ["wide", "add-columns"] as const;
export type Shape = keyof typeof tiers | (typeof shapes)[number];

// mulberry32: small, fast and reproducible across Node versions.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Column = { name: string; type: string; default?: string };
type Table = {
  name: string;
  engine: "MergeTree" | "Memory";
  keys: Set<string>;
  storage: string;
  columns: Column[];
  next: number;
  // Views reject column DDL on their source and destination.
  frozen: boolean;
};

// A realistic mix of column types the runner and adopt accept.
const types: [string, number][] = [
  ["String", 18],
  ["UInt64", 10],
  ["UInt32", 10],
  ["LowCardinality(String)", 8],
  ["Nullable(String)", 6],
  ["Float64", 6],
  ["DateTime", 6],
  ["Int64", 5],
  ["UInt8", 5],
  ["Date", 4],
  ["Decimal(18, 4)", 4],
  ["DateTime64(3)", 4],
  ["Bool", 3],
  ["UUID", 3],
  ["Int32", 3],
  ["Nullable(UInt64)", 2],
  ["Array(String)", 2],
  ["Map(String, UInt64)", 1],
];
const weight = types.reduce((sum, [, w]) => sum + w, 0);

const pad = (n: number, width = 4) => String(n).padStart(width, "0");
const declaration = (c: Column) =>
  c.name + " " + c.type + (c.default ? " DEFAULT " + c.default : "");
const create = (t: Table) =>
  "CREATE TABLE " +
  t.name +
  " (" +
  t.columns.map(declaration).join(", ") +
  ") ENGINE = " +
  t.storage;
const keyColumns: Column[] = [
  { name: "id", type: "UInt64" },
  { name: "account_id", type: "UInt64" },
  { name: "created_at", type: "DateTime" },
];
const seed = (t: Table, offset = 0) =>
  "INSERT INTO " +
  t.name +
  " (id, account_id, created_at) VALUES " +
  [1, 2, 3]
    .map(
      (i) => `(${offset + i}, ${(offset + i) % 5}, '2024-01-0${i} 00:00:00')`,
    )
    .join(", ");

export type Project = {
  root: string;
  migrations: string;
  shape: Shape;
  tables: string[];
  views: string[];
  columns: number;
  statements: number;
  // The view a backfill job copies through, with its batch count.
  backfill?: { view: string; source: string; destination: string };
  batches: number;
  // A one-column change to the desired schema for generate --preview.
  change: { file: string; sql: string };
  // A destructive follow-up migration for plan and apply on an applied target.
  risky: string;
  schema: Record<string, string>;
};

class Builder {
  next = random(0x5eed);
  tables = new Map<string, Table>();
  views: { name: string; sql: string }[] = [];
  statements: string[] = [];
  pick<T>(items: readonly T[]) {
    return items[Math.floor(this.next() * items.length)]!;
  }
  type() {
    let roll = this.next() * weight;
    for (const [type, w] of types) if ((roll -= w) < 0) return type;
    return "String";
  }
  column(t: Table): Column {
    const type = this.type();
    const name = "col_" + pad(t.next++);
    const roll = this.next();
    return type === "String" && roll < 0.1
      ? { name, type, default: "'unknown'" }
      : type === "UInt32" && roll < 0.1
        ? { name, type, default: "0" }
        : { name, type };
  }
  table(name: string, width: number, memory = false) {
    const roll = this.next();
    const storage = memory
      ? "Memory"
      : roll < 0.4
        ? "MergeTree ORDER BY (account_id, id)"
        : roll < 0.7
          ? "MergeTree PARTITION BY toYYYYMM(created_at) ORDER BY (account_id, created_at, id)"
          : "MergeTree ORDER BY id";
    const t: Table = {
      name,
      engine: memory ? "Memory" : "MergeTree",
      keys: new Set(keyColumns.map((c) => c.name)),
      storage,
      columns: [...keyColumns],
      next: 1,
      frozen: false,
    };
    // Every table has a String and a UInt32 column for MODIFY COLUMN.
    t.columns.push({ name: "col_" + pad(t.next++), type: "String" });
    t.columns.push({ name: "col_" + pad(t.next++), type: "UInt32" });
    while (t.columns.length < width) t.columns.push(this.column(t));
    this.tables.set(name, t);
    this.statements.push(create(t));
    return t;
  }
  // One evolution step on a table that is not read by a view.
  evolve(t: Table, op: "add" | "modify" | "rename" | "drop") {
    const free = t.columns.filter((c) => !t.keys.has(c.name));
    const alter = "ALTER TABLE " + t.name + " ";
    if (op === "modify") {
      const widen = free.filter((c) => c.type === "UInt32" && !c.default);
      if (widen.length && t.engine === "MergeTree") {
        const c = this.pick(widen);
        c.type = "UInt64";
        return this.statements.push(
          alter + "MODIFY COLUMN " + c.name + " UInt64",
        );
      }
      const c = this.pick(free.filter((c) => c.type === "String"));
      c.default = "'n/a'";
      return this.statements.push(
        alter + "MODIFY COLUMN " + c.name + " String DEFAULT 'n/a'",
      );
    }
    if (op === "rename") {
      const c = this.pick(free);
      const to = "col_" + pad(t.next++);
      this.statements.push(alter + "RENAME COLUMN " + c.name + " TO " + to);
      c.name = to;
      return;
    }
    if (op === "drop") {
      // Keep a String column for later default changes.
      const keep = free.find((c) => c.type === "String");
      const c = this.pick(free.filter((c) => c !== keep));
      t.columns.splice(t.columns.indexOf(c), 1);
      return this.statements.push(alter + "DROP COLUMN " + c.name);
    }
    const c = this.column(t);
    t.columns.push(c);
    this.statements.push(alter + "ADD COLUMN " + declaration(c));
  }
}

// Group statements into migration directories of 1 to 15 statements, with
// deterministic timestamps one minute apart.
function writeHistory(
  root: string,
  statements: string[],
  next: () => number,
  size?: number,
) {
  const migrations = join(root, "migrations");
  mkdirSync(migrations, { recursive: true });
  writeFileSync(
    join(migrations, ".clickbox.json"),
    JSON.stringify({ id: "5eed0000-0000-4000-8000-000000000001" }, null, 2) +
      "\n",
  );
  const start = Date.UTC(2024, 0, 1);
  const dirs: { dir: string; statements: string[] }[] = [];
  for (let i = 0, n = 0; i < statements.length; n++) {
    const count = size ?? 1 + Math.floor(next() * 15);
    const stamp = new Date(start + n * 60_000)
      .toISOString()
      .replace(/\D/g, "")
      .slice(0, 14);
    const dir = stamp + "_m" + pad(n, 5);
    dirs.push({ dir, statements: statements.slice(i, i + count) });
    i += count;
  }
  for (const { dir, statements } of dirs) {
    mkdirSync(join(migrations, dir));
    writeFileSync(
      join(migrations, dir, "migration.sql"),
      statements.join(";\n\n") + ";\n",
    );
  }
  return { migrations, dirs };
}

function writeSchema(root: string, b: Builder) {
  const dir = join(root, "schema");
  mkdirSync(dir, { recursive: true });
  const schema: Record<string, string> = {};
  for (const t of b.tables.values()) schema[t.name] = create(t) + ";\n";
  for (const v of b.views) schema[v.name] = v.sql + ";\n";
  for (const [name, sql] of Object.entries(schema))
    writeFileSync(join(dir, name + ".sql"), sql);
  return schema;
}

function writeQueries(root: string, b: Builder) {
  const dir = join(root, "queries");
  mkdirSync(dir, { recursive: true });
  const names = [...b.tables.values()]
    .filter((t) => !t.name.startsWith("agg_"))
    .map((t) => t.name);
  // Twenty application queries spread over the schema.
  for (let i = 0; i < Math.min(20, names.length); i++) {
    const name = names[Math.floor((i * names.length) / 20)]!;
    writeFileSync(
      join(dir, "q" + pad(i, 2) + "_" + name + ".sql"),
      `SELECT id, account_id, created_at FROM ${name} WHERE account_id = {account:UInt64} ORDER BY id LIMIT 10\n`,
    );
  }
}

function tierProject(root: string, shape: keyof typeof tiers): Project {
  const tier = tiers[shape];
  const b = new Builder();
  const views = Math.round(tier.tables / 10);
  const base = tier.tables - views;
  const creates = tier.tables + views;
  const seeds = base;
  const evolution = tier.statements - creates - seeds;
  if (evolution < 0) throw Error("Statement budget below the schema size");
  const ops: ("add" | "modify" | "rename" | "drop")[] = [];
  const counts = {
    modify: Math.round(evolution * 0.1),
    rename: Math.round(evolution * 0.08),
    drop: Math.round(evolution * 0.07),
  };
  for (const [op, n] of Object.entries(counts))
    for (let i = 0; i < n; i++) ops.push(op as "modify" | "rename" | "drop");
  while (ops.length < evolution) ops.push("add");
  // Fisher-Yates with the seeded generator.
  for (let i = ops.length - 1; i > 0; i--) {
    const j = Math.floor(b.next() * (i + 1));
    [ops[i], ops[j]] = [ops[j]!, ops[i]!];
  }
  const net = ops.filter((o) => o === "add").length - counts.drop;
  // Columns at creation: total minus 2 per view destination and net DDL.
  const budget = tier.columns - 2 * views - net;
  const weights = Array.from({ length: base }, () => 10 + b.next() * 90);
  const scale = budget / weights.reduce((a, w) => a + w, 0);
  const widths = weights.map((w) => Math.max(8, Math.floor(w * scale)));
  for (
    let i = 0, rest = budget - widths.reduce((a, w) => a + w, 0);
    rest !== 0;
    i = (i + 1) % base
  ) {
    const step = Math.sign(rest);
    if (widths[i]! + step >= 8) {
      widths[i]! += step;
      rest -= step;
    }
  }
  // Interleave evolution with creation. Statement k of the evolution runs
  // after creation chunk at[k], on a random table created before it.
  const at = ops.map(() => Math.floor(Math.sqrt(b.next()) * base));
  const byChunk = Map.groupBy(ops.keys(), (k) => at[k]!);
  const viewEvery = (base - 1) / views;
  let made = 0;
  const evolvable: Table[] = [];
  let backfill: Project["backfill"];
  for (let i = 0; i < base; i++) {
    const memory = i % 25 === 24;
    const t = b.table("tbl_" + pad(i + 1), widths[i]!, memory);
    b.statements.push(seed(t));
    if (
      made < views &&
      i + 1 >= Math.round((made + 1) * viewEvery) &&
      !memory
    ) {
      made++;
      t.frozen = true;
      const dest: Table = {
        name: "agg_" + pad(made),
        engine: "MergeTree",
        keys: new Set(["account_id"]),
        storage: "MergeTree ORDER BY account_id",
        columns: [
          { name: "account_id", type: "UInt64" },
          { name: "n", type: "UInt64" },
        ],
        next: 1,
        frozen: true,
      };
      b.tables.set(dest.name, dest);
      b.statements.push(create(dest));
      const view = {
        name: "mv_" + pad(made),
        sql: `CREATE MATERIALIZED VIEW mv_${pad(made)} TO ${dest.name} AS SELECT account_id, count() AS n FROM ${t.name} GROUP BY account_id`,
      };
      b.views.push(view);
      b.statements.push(view.sql);
      // Seeds precede the view, so every destination starts empty.
      backfill ??= { view: view.name, source: t.name, destination: dest.name };
    } else if (!memory) evolvable.push(t);
    for (const k of byChunk.get(i) ?? [])
      b.evolve(b.pick(evolvable.length ? evolvable : [t]), ops[k]!);
  }
  if (made !== views) throw Error("Expected " + views + " views");
  const { migrations } = writeHistory(root, b.statements, b.next);
  const schema = writeSchema(root, b);
  writeQueries(root, b);
  const target = evolvable[0]!;
  return {
    risky: `ALTER TABLE ${target.name} DROP COLUMN ${target.columns.at(-1)!.name}`,
    root,
    migrations,
    shape,
    tables: [...b.tables.keys()],
    views: b.views.map((v) => v.name),
    columns: [...b.tables.values()].reduce((a, t) => a + t.columns.length, 0),
    statements: b.statements.length,
    backfill,
    batches: tier.batches,
    change: {
      file: join(root, "schema", target.name + ".sql"),
      sql: schema[target.name]!.replace(
        /\) ENGINE = /,
        ", bench_change String) ENGINE = ",
      ),
    },
    schema,
  };
}

function shapeProject(root: string, shape: (typeof shapes)[number]): Project {
  const b = new Builder();
  const wide = shape === "wide";
  const t = b.table("tbl_0001", wide ? 2_000 : 3);
  b.statements.push(seed(t));
  if (!wide) for (let i = 0; i < 5_000; i++) b.evolve(t, "add");
  const { migrations } = writeHistory(
    root,
    b.statements,
    b.next,
    wide ? undefined : 10,
  );
  const schema = writeSchema(root, b);
  writeQueries(root, b);
  return {
    risky: `ALTER TABLE ${t.name} DROP COLUMN ${t.columns.at(-1)!.name}`,
    root,
    migrations,
    shape,
    tables: [t.name],
    views: [],
    columns: t.columns.length,
    statements: b.statements.length,
    batches: 0,
    change: {
      file: join(root, "schema", t.name + ".sql"),
      sql: schema[t.name]!.replace(
        /\) ENGINE = /,
        ", bench_change String) ENGINE = ",
      ),
    },
    schema,
  };
}

export function generate(root: string, shape: Shape): Project {
  mkdirSync(root, { recursive: true });
  return shape in tiers
    ? tierProject(root, shape as keyof typeof tiers)
    : shapeProject(root, shape as (typeof shapes)[number]);
}

// Write a project for inspection: node tests/perf/schema-gen.ts medium <dir>
if (import.meta.main) {
  const [shape, dir] = process.argv.slice(2);
  if (!shape || !dir || !(shape in tiers || shapes.includes(shape as never)))
    throw Error(
      "Usage: node tests/perf/schema-gen.ts <" +
        [...Object.keys(tiers), ...shapes].join("|") +
        "> <directory>",
    );
  const { schema: _, ...project } = generate(dir, shape as Shape);
  console.log(JSON.stringify(project, null, 2));
}
