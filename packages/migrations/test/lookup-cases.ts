// Shared by the embedded replay and the server tests. Both must agree on which
// statements need the rows of a dictionary.
export const setup = [
  "CREATE TABLE src (id UInt64, name String) ENGINE=MergeTree ORDER BY id",
  "CREATE TABLE t (id UInt64, code String, n UInt64, ids Array(UInt64), fixed UInt64 DEFAULT 1, same UInt64 ALIAS 1, stored UInt64 MATERIALIZED cityHash64(code)) ENGINE=MergeTree ORDER BY id",
];
export const seed =
  "INSERT INTO t (id, code, n) VALUES (1, '1', 1), (2, '2', 2)";

const get = (key: string) => `dictGet('d', 'name', ${key})`;
const add = (expression: string, then = "") =>
  `ALTER TABLE t ADD COLUMN x String DEFAULT ${expression}${then}`;
const view = (expression: string, from = "t") =>
  `CREATE VIEW v AS SELECT ${expression} AS x FROM ${from}`;
// Every function that Clickbox accepts.
const forms = (key: string, fallback: string) => [
  get(key),
  `dictGetString('d', 'name', ${key})`,
  `dictGetOrDefault('d', 'name', ${key}, ${fallback})`,
  `ifNull(dictGetOrNull('d', 'name', ${key}), '')`,
  `toString(dictHas('d', ${key}))`,
];

export const accepted = [
  ...forms("id", "code").flatMap((form) => [add(form), view(form)]),
  ...[
    "stored",
    "rand64()",
    "cityHash64(code)",
    "if(id = 1, id, fixed)",
    "coalesce(id, 1)",
  ]
    .map(get)
    .flatMap((form) => [add(form), view(form)]),
  // The default needs a row, so ClickHouse waits.
  add("dictGetOrDefault('d', 'name', 1, code)"),
  add(get("id"), ", ADD COLUMN y UInt64 DEFAULT 1"),
  view(get("fixed")),
  view("arrayMap(i -> dictGet('d', 'name', i), ids)"),
  view(get("s.k"), "(SELECT id AS k FROM t) AS s"),
  // Only DESCRIBE runs this one early.
  view(get("s.k"), "(SELECT 1 AS k) AS s"),
  "CREATE VIEW v AS SELECT dictGet('d', 'name', id) AS id FROM t",
];

export const refused = [
  ...forms("1", "''").flatMap((form) => [add(form), view(form)]),
  ...["same", "if(1, 1, id)"]
    .map(get)
    .flatMap((form) => [add(form), view(form)]),
  // The key is always NULL.
  view(get("toUInt64(concat(code, NULL))")),
  add(get("fixed")),
  add(get("n"), ", MODIFY COLUMN n UInt64 DEFAULT 1"),
  add(get("k"), ", RENAME COLUMN fixed TO k"),
  add(get("k.a"), ", ADD COLUMN k Tuple(a UInt64) DEFAULT tuple(1)"),
  "CREATE VIEW v AS WITH i -> 1::UInt64 AS toUInt64 SELECT dictGet('d', 'name', toUInt64(id)) AS x FROM t",
];
