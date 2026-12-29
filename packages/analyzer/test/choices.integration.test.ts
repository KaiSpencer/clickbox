import { expect, layer } from "@effect/vitest";
import { AnalysisEngine, Database, DatabaseError } from "@clickbox/core";
import { Effect } from "effect";
import { diagnostic } from "../src/diagnostics.ts";
import { analyze } from "../src/index.ts";

const sort = "{sort:Enum('newest', 'oldest', 'largest')}";
const bools = (n: number) =>
  Array.from({ length: n }, (_, i) => `if({b${i}:Bool}, id, 0)`).join(", ");

layer(Database.chdb, { excludeTestServices: true })(
  "values that decide a branch",
  (it) => {
    const setup = Effect.gen(function* () {
      const db = yield* Database;
      yield* db.command(
        `CREATE TABLE IF NOT EXISTS orders (
          id UInt64, name String, amount Decimal(9, 2), day Date, at DateTime,
          note Nullable(String), ref UUID, ip IPv4, sizes Array(UInt8)
        ) ENGINE = MergeTree ORDER BY id`,
      );
      const calls: Record<string, string | null>[] = [];
      const check = (
        sql: string,
        samples: Record<string, string> = {},
        shorten = false,
      ) => {
        calls.length = 0;
        return analyze(sql).pipe(
          Effect.provideService(AnalysisEngine, {
            samples,
            rows: (query, bindings, http) => {
              calls.push(bindings);
              const rows = db.rows(query, bindings, http);
              // As the HTTP client does.
              return shorten
                ? rows.pipe(
                    Effect.mapError(
                      ({ operation, reason, cause }) =>
                        new DatabaseError({
                          operation,
                          reason,
                          cause: Error(
                            String(cause).replace(/^.*Exception: /s, ""),
                          ),
                        }),
                    ),
                  )
                : rows;
            },
          }),
        );
      };
      const fails = (sql: string, samples?: Record<string, string>) =>
        check(sql, samples).pipe(Effect.flip, Effect.map(diagnostic));
      return { calls, check, fails };
    });

    it.effect("names the values that cause a mistake", () =>
      Effect.gen(function* () {
        const { fails } = yield* setup;
        for (const [sql, message] of [
          [
            `SELECT id FROM orders ORDER BY if(${sort} = 'oldest', att, 0)`,
            'UNKNOWN_IDENTIFIER att when sort is "oldest"',
          ],
          // The value that analysis uses first is no different.
          [
            `SELECT id FROM orders ORDER BY if(${sort} = 'newest', att, 0)`,
            'UNKNOWN_IDENTIFIER att when sort is "newest"',
          ],
          [
            `WITH ${sort} AS by, {up:Bool} AS up SELECT id FROM orders ORDER BY if(by = 'largest' AND up, total, id)`,
            'UNKNOWN_IDENTIFIER total when sort is "largest" and up is true',
          ],
          [
            "WITH {up:Bool} AS a, NOT a AS b SELECT id FROM orders ORDER BY b ? id : nope",
            "UNKNOWN_IDENTIFIER nope when up is true",
          ],
          [
            "SELECT id FROM orders WHERE CASE WHEN {all:Bool} THEN 1 ELSE nope = 1 END",
            "UNKNOWN_IDENTIFIER nope when all is false",
          ],
          [
            "SELECT id FROM orders ORDER BY multiIf({a:Bool}, id, {b:Bool}, nope, 0)",
            "UNKNOWN_IDENTIFIER nope when a is false and b is true",
          ],
          [
            "SELECT id FROM orders ORDER BY if({a:Bool}, if({b:Bool}, nope, id), id)",
            "UNKNOWN_IDENTIFIER nope when a is true and b is true",
          ],
          [
            "SELECT id FROM orders ORDER BY if({a:Nullable(Bool)} IS NULL, nope, id)",
            "UNKNOWN_IDENTIFIER nope when a is null",
          ],
          [
            "WITH flags AS (SELECT {a:Bool} AS f) SELECT id FROM orders ORDER BY if((SELECT f FROM flags), nope, id)",
            "UNKNOWN_IDENTIFIER nope when a is true",
          ],
          [
            "SELECT if({a:Bool}, name, 'all') AS k, count() AS n FROM orders",
            "NOT_AN_AGGREGATE when a is true",
          ],
          [
            "SELECT CASE WHEN NOT {b:Bool} THEN 1 WHEN nope THEN 2 ELSE 3 END AS x",
            "UNKNOWN_IDENTIFIER nope when b is true",
          ],
          [
            "WITH x -> if(x, nope, 0) AS f SELECT f({b:Bool}) AS y",
            "UNKNOWN_IDENTIFIER nope when b is true",
          ],
          [
            "WITH {p:Enum('a', 'b', 'c')} AS k SELECT if(k = 'a', 1, tupleElement(CAST((1, 2), 'Tuple(a UInt8, b UInt8)'), toString(k))) AS x",
            'BAD_ARGUMENTS when p is "c"',
          ],
          [
            "WITH x -> if(x, nope, 0) AS f, f AS g SELECT g({b:Bool}) AS y",
            "UNKNOWN_IDENTIFIER nope when b is true",
          ],
          [
            "SELECT if({b:Bool}, (SELECT number FROM numbers(2)), 0) AS x",
            "INCORRECT_RESULT_OF_SCALAR_SUBQUERY when b is true",
          ],
          [
            "SELECT if({raw:Bool}, id, sum(id) OVER wnd) AS x FROM orders WHERE id >= {min:UInt64} WINDOW win AS (ORDER BY day)",
            "BAD_ARGUMENTS when raw is false",
          ],
          [
            "SELECT if({raw:Bool}, id, sum(id) OVER wnd) AS x FROM orders WHERE if({raw:Bool}, 1, id >= {min:UInt64}) WINDOW win AS (ORDER BY day)",
            "BAD_ARGUMENTS when raw is false",
          ],
          [
            "SELECT 1 AS x WHERE if({b:Bool}, toDate('x') = today(), 1) LIMIT {n:UInt8}",
            "CANNOT_PARSE_DATE when b is true",
          ],
          [
            "SELECT id FROM orders WHERE multiIf({s:Enum('a', 'b', 'c')} IN ('a', 'b'), id = {x:UInt8}, NOT ({b:Nullable(Bool)} IS NULL), toDate('x') = day, 1)",
            'CANNOT_PARSE_DATE when s is "c" and b is false',
          ],
          [
            "SELECT if({b:Bool}, arrayReduce('smm', sizes), 0) AS x FROM orders",
            "UNKNOWN_AGGREGATE_FUNCTION when b is true",
          ],
          [
            "SELECT id FROM orders WHERE if({b:Bool}, id IN (SELECT id, day FROM orders), 1)",
            "NUMBER_OF_COLUMNS_DOESNT_MATCH when b is true",
          ],
          [
            "SELECT if({b:Bool}, base64Decode('!'), 'a') AS x",
            "INCORRECT_DATA when b is true",
          ],
          [
            "SELECT toDate(if({b:Bool}, 'bad', '2025-01-01')) AS x",
            "CANNOT_PARSE_DATE when b is true",
          ],
          [
            "SELECT if({b:Bool}, today(), toDate('x')) AS x",
            "CANNOT_PARSE_DATE when b is false",
          ],
          [
            "SELECT 1 AS x WHERE if({b:Bool}, 1 + [1], {s:String} = 'ok')",
            "ILLEGAL_TYPE_OF_ARGUMENT when b is true",
          ],
          [
            "SELECT id FROM orders WHERE if({a:Bool}, id = {n:String} AND nope, 1)",
            "UNKNOWN_IDENTIFIER nope when a is true",
          ],
          [
            "SELECT id FROM orders WHERE if({a:Bool}, nofunction(id), 1)",
            "UNKNOWN_FUNCTION when a is true",
          ],
          [
            "SELECT id FROM orders WHERE if({a:Bool}, id + sizes, 1)",
            "ILLEGAL_TYPE_OF_ARGUMENT when a is true",
          ],
          [
            "SELECT id FROM orders WHERE if({a:Bool}, name = {n:String} AND nope, 1)",
            "UNKNOWN_IDENTIFIER nope when a is true",
          ],
        ] as const)
          expect(yield* fails(sql), sql).toEqual({ code: "CB1003", message });
      }),
    );

    it.effect("does not blame the values for other mistakes", () =>
      Effect.gen(function* () {
        const { fails } = yield* setup;
        expect(
          yield* fails(
            "SELECT nope FROM orders WHERE if({a:Bool}, id = 1, id = 2)",
          ),
        ).toEqual({ code: "CB1003", message: "UNKNOWN_IDENTIFIER nope" });
        // Each branch has a mistake of its own.
        expect(
          yield* fails("SELECT if({b:Bool}, foo, bar) AS x FROM orders"),
        ).toEqual({
          code: "CB1003",
          message: expect.stringMatching(
            /^UNKNOWN_IDENTIFIER (foo when b is true|bar when b is false)$/,
          ),
        });
      }),
    );

    it.effect("names an unknown column only if it needs no quotes", () =>
      Effect.gen(function* () {
        const { fails } = yield* setup;
        for (const [name, shown] of [
          ["nope", " nope"],
          ["o.nope", " o.nope"],
          ["`1234`", ""],
          ["o.`1234`", ""],
          ["`foo..bar`", ""],
          ["`foo bar`", ""],
          ["`a\\\\b`", ""],
          ["o.`a\\\\b`", ""],
          ["`foo' cannot be bar`", ""],
          ["o.`foo' cannot be bar`", ""],
          ["o.`foo`` bar`", ""],
        ]) {
          expect(yield* fails(`SELECT ${name} FROM orders o`), name).toEqual({
            code: "CB1003",
            message: "UNKNOWN_IDENTIFIER" + shown,
          });
          expect(
            yield* fails(`SELECT if({b:Bool}, ${name}, 1) AS x FROM orders o`),
            name,
          ).toEqual({
            code: "CB1003",
            message: `UNKNOWN_IDENTIFIER${shown} when b is true`,
          });
        }
        // A name that can't be shown is still a mistake.
        expect(
          yield* fails(
            "WITH JSONExtract({filters:String}, 'Tuple(status String)') AS f SELECT o.id, 1 AS `foo' cannot be bar` FROM orders o WHERE toString(o.id) = f.status ORDER BY if({b:Bool}, o.miss, o.id)",
          ),
        ).toEqual({
          code: "CB1003",
          message: "UNKNOWN_IDENTIFIER when b is true",
        });
      }),
    );

    it.effect("never reports a query that is correct for real values", () =>
      Effect.gen(function* () {
        const { check, fails } = yield* setup;
        for (const [branch, first] of [
          ["id = {x:String}", true],
          ["amount = {x:String}", true],
          ["day = {x:String}", true],
          ["at >= {x:String}", true],
          ["ref = {x:String}", true],
          ["ip = {x:String}", true],
          ["toDate({x:String}) = day", true],
          ["id = {x:String}::UInt64", true],
          ["dateTrunc({x:String}, day) = day", false],
          ["toStartOfInterval(at, INTERVAL 1 DAY, {x:String}) = at", true],
          ["JSONExtract(name, 'a', {x:String}) = 1", true],
          ["match(name, {x:String})", true],
          ["CAST(1, concat('UInt', {x:String})) = 1", true],
          ["CAST(1, concat('UInt', {n:UInt8})) = 1", true],
          [
            "notEmpty(JSONExtract(name, concat('Array(', {x:String}, ')')))",
            true,
          ],
          [
            "has(sizes, 1) AND id = {x:String} AND toStartOfInterval(at, INTERVAL 1 DAY, {y:String}) = at",
            false,
          ],
          ["intDiv(id, {n:UInt8}) = 1", true],
          ["sizes[{n:UInt8}] = 1", true],
          ["substring(name, {n:UInt8}) = 'a'", true],
          ["id IN {ids:Array(UInt64)}", true],
          ["(SELECT id FROM orders WHERE id = {n:UInt8}) = 1", true],
          ["id > splitByChar(':', {x:String})[2]", false],
          ["id > JSONExtractString({x:String}, 'min_id')", false],
          ["id > {m:Map(String, String)}['min_id']", false],
          ["note IS NULL", true],
          ["day >= toDate(concat(toString({year:UInt16}), '-01-01'))", false],
          [
            "toStartOfInterval(at, INTERVAL dateDiff('second', {from:DateTime}, {to:DateTime}) SECOND) = at",
            false,
          ],
        ] as const)
          for (const sql of [
            `SELECT id FROM orders WHERE if({on:Bool}, ${branch}, 1)`,
            // The value that analysis uses first is as safe as the others.
            ...(first
              ? [`SELECT id FROM orders WHERE if({off:Bool}, 1, ${branch})`]
              : []),
            `SELECT id FROM orders WHERE CASE WHEN {on:Bool} THEN ${branch} ELSE 1 END`,
            `WITH {on:Bool} AS yes, ${branch} AS found SELECT id FROM orders WHERE yes ? found : 1`,
          ]) {
            const result = yield* check(sql);
            expect(result, sql).toMatchObject({ row: { id: "UInt64" } });
            expect(result, sql).toMatchObject({ dynamic: undefined });
          }
        for (const sql of [
          "SELECT id FROM orders WHERE intDiv(100, {n:UInt8} + if({b:Bool}, 0, 1)) = 1",
          "WITH if({b:Bool}, 0, 1) AS extra SELECT id FROM orders WHERE intDiv(100, {n:UInt8} + extra) = 1",
          "SELECT CASE WHEN NOT {b:Bool} THEN 'all' WHEN day >= toDate({x:String}) THEN 'new' ELSE 'old' END AS c FROM orders",
          "SELECT id FROM orders WHERE if(ifNull({b:Nullable(Bool)}, true), day >= toDate({x:String}), 1)",
          "SELECT id FROM orders WHERE if(coalesce({b:Nullable(Bool)}, true), day >= toDate({x:String}), 1)",
          "SELECT if({b:Bool}, arrayReduce({x:String}, sizes), 0) AS n FROM orders",
          "WITH {x:String} AS ref, id = ref AS found SELECT id FROM orders WHERE if({b:Bool}, found, 1)",
        ])
          yield* check(sql);
        yield* check(
          "SELECT day, count() AS n FROM orders GROUP BY day ORDER BY day WITH FILL STEP if({custom:Bool}, {days:UInt32}, 1)",
        );
        for (const sql of [
          "SELECT id FROM orders WHERE if({b:Bool}, JSONExtract('{}', 'ok', {type:String}), 1)",
          "SELECT id FROM orders ORDER BY id WITH FILL FROM if({b:Bool}, 1, 0) TO {last:UInt64}",
          "SELECT sum(id) OVER (ORDER BY id ROWS BETWEEN if({b:Bool}, 1, 5) FOLLOWING AND {last:UInt64} FOLLOWING) AS n FROM orders",
        ])
          yield* check(sql);
        // Two samples of one type must not stay equal.
        for (const [type, difference] of [
          ["DateTime", "dateDiff('second', {start:DateTime}, {end:DateTime})"],
          ["Date", "dateDiff('month', {start:Date}, {end:Date})"],
          ["Month", "dateDiff('day', toStartOfMonth({on:Date}), {on:Date})"],
          ["Same", "{ratio:Float64} - {ratio:Float64}"],
          ["UInt64", "{end:UInt64} - {start:UInt64}"],
        ] as const)
          yield* check(
            `SELECT (SELECT intDiv(count(), ${difference}) FROM orders HAVING if({${type}:Bool}, 1, count() > 0)) AS rate`,
          );
        // The branch that isn't chosen doesn't excuse a mistake.
        for (const condition of [
          "ifNull({archived:Nullable(Bool)}, false)",
          "coalesce({archived:Nullable(Bool)}, false)",
          "if({archived:Bool}, true, false)",
          "toString({archived:Bool}) = 'true'",
        ])
          for (const other of [
            "id > {cursor:UInt64}",
            "day > toDate({since:String})",
          ])
            expect(
              yield* fails(
                `SELECT id FROM orders WHERE if(${condition}, day >= toDate('bad'), ${other})`,
              ),
            ).toEqual({
              code: "CB1003",
              message: "CANNOT_PARSE_DATE when archived is true",
            });
        // Neither does a parameter elsewhere in the query.
        for (const other of [
          "name = {status:Enum('open','closed')}",
          "{all:Bool}",
          "has({names:Array(String)}, name)",
          "day > {since:Nullable(Date)}",
        ])
          expect(
            yield* fails(
              `SELECT id FROM orders WHERE if({archived:Bool}, day >= toDate('bad'), 1) AND ${other}`,
            ),
          ).toEqual({
            code: "CB1003",
            message: "CANNOT_PARSE_DATE when archived is true",
          });
        // A named lambda decides, and the time since midnight is not 0.
        for (const divisor of [
          "dateDiff('minute', toStartOfDay({at:DateTime}), {at:DateTime})",
          "{ratio:Float64} - {ratio:Float64}",
        ])
          yield* check(
            `WITH n -> if({b:Bool}, 1, n > 0) AS visible SELECT (SELECT intDiv(count(), ${divisor}) FROM orders HAVING visible(count())) AS rate`,
          );
        // The type that a sample names has no such field.
        const extracted = (field: string) =>
          `WITH JSONExtract(name, {schema:String}) AS event SELECT id FROM orders WHERE if({b:Bool}, ${field} = 'failed', 1) ORDER BY id`;
        yield* check(extracted("event.status"));
        for (const event of [
          "JSONExtract(name, concat('Tuple(', {fields:String}, ')'))",
          "CAST((1, 'a'), concat('Tuple(id UInt8, ', {fields:String}, ')'))",
          "JSONExtractCaseInsensitive(name, 'event', {schema:String})",
          "JSONExtract(name, concat('Tuple(', arrayStringConcat({fields:Array(String)}, ', '), ')'))",
          "JSONExtractKeysAndValues(name, {schema:String})[1].2",
          "accurateCastOrNull((1, 'a'), {schema:String})",
          "tupleElement(CAST((day, tuple(name)), 'Tuple(day Date, request Tuple(status String))'), {key:String})",
          "arrayElement([tuple(name)::Tuple(status String)], {i:UInt8})",
        ])
          yield* check(
            `WITH ${event} AS event SELECT id FROM orders WHERE if({b:Bool}, event.status = 'failed', 1)`,
          );
        const keyed =
          "WITH JSONExtract(name, {key:String}, 'Tuple(status String)') AS event ";
        for (const shorten of [false, true])
          expect(
            yield* check(
              keyed +
                "SELECT id FROM orders WHERE event.status = 'failed' AND if({b:Bool}, nope, 1)",
              {},
              shorten,
            ).pipe(Effect.flip, Effect.map(diagnostic)),
          ).toMatchObject({
            message: "UNKNOWN_IDENTIFIER nope when b is true",
          });
        // Nor does anything decide the columns of a table.
        for (const from of [
          "orders AS o",
          "(SELECT * FROM orders WHERE name = {n:String}) AS o",
        ])
          for (const shorten of [false, true])
            expect(
              yield* check(
                `WITH JSONExtract({filters:String}, 'Tuple(status String)') AS f SELECT o.id FROM ${from} WHERE o.name = f.status ORDER BY if({b:Bool}, o.dya, o.id)`,
                {},
                shorten,
              ).pipe(Effect.flip, Effect.map(diagnostic)),
            ).toMatchObject({
              message: "UNKNOWN_IDENTIFIER o.dya when b is true",
            });
        for (const sql of [
          "WITH JSONExtract(name, {schema:String}) AS payload, payload.details AS event SELECT id FROM orders WHERE if({b:Bool}, event.status = 'x', 1)",
          "WITH JSONExtract(name, {schema:String}) AS payload, payload.status AS event SELECT id FROM orders WHERE if({b:Bool}, event = 'x', 1)",
          "WITH JSONExtract(name, {schema:String}) AS `users' events` SELECT id FROM orders WHERE if({b:Bool}, `users' events`.status = 'x', 1)",
          "WITH parsed(id, event) AS (SELECT id, JSONExtract(name, concat('Tuple(id UInt8', {fields:String}, ')')) FROM orders) SELECT id FROM parsed WHERE if({b:Bool}, event.status = 'x', 1)",
          "WITH page(id, cursor) AS (SELECT id, {after:String} FROM orders) SELECT id FROM page WHERE if({b:Bool}, id > toUInt64(splitByChar(':', cursor)[2]), 1)",
          "WITH page(id, n, d, cursor) AS (SELECT * FROM (SELECT id, name, day, {after:String} FROM orders)) SELECT id FROM page WHERE if({b:Bool}, id > toUInt64(splitByChar(':', cursor)[2]), 1)",
          "SELECT id FROM (SELECT id, {after:String} FROM orders) AS page(id, cursor) WHERE if({b:Bool}, id > toUInt64(splitByChar(':', cursor)[2]), 1)",
          "SELECT id FROM (SELECT id, 'a:1' AS cursor FROM orders UNION ALL SELECT id, {after:String} FROM orders) WHERE if({b:Bool}, id > toUInt64(splitByChar(':', cursor)[2]), 1)",
          "WITH JSONExtract(name, {schema:String}) AS `user`` events` SELECT id FROM orders WHERE if({b:Bool}, `user`` events`.status = 'x', 1)",
          "WITH preview AS (SELECT * REPLACE ({config:String} AS name) FROM orders) SELECT id FROM preview WHERE if({b:Bool}, id > toUInt64(JSONExtractString(name, 'min_id')), 1)",
          "WITH preview AS (SELECT * REPLACE (JSONExtract(name, concat('Tuple(id UInt8', {more:String}, ')')) AS name) FROM orders) SELECT id FROM preview WHERE if({b:Bool}, name.status = 'x', 1)",
          "WITH JSONExtract(name, {schema:String}) AS payload, payload AS a, a AS event SELECT id FROM orders WHERE if({b:Bool}, event.status = 'x', 1)",
          "WITH JSONExtract(name, {schema:String}) AS `parsed event` SELECT id FROM orders WHERE if({b:Bool}, `parsed event`.status = 'x', 1)",
          "WITH JSONExtract(name, {schema:String}) AS `it's.an event` SELECT id FROM orders WHERE if({b:Bool}, `it's.an event`.status = 'x', 1)",
          "SELECT id FROM orders WHERE if({b:Bool}, arrayExists(`an event` -> `an event`.status = 'x', JSONExtract(name, {type:String})), 1)",
          "SELECT id FROM orders WHERE if({b:Bool}, arrayExists(e -> e.status = 'x', JSONExtract(name, {type:String})), 1)",
          "SELECT id FROM (SELECT id, JSONExtract(name, concat('Tuple(id UInt8', {more:String}, ')')) AS event FROM orders) AS o WHERE if({b:Bool}, o.event.status = 'x', 1)",
          "WITH (SELECT JSONExtract(max(name), concat('Tuple(id UInt8', {more:String}, ')')) FROM orders) AS event SELECT id FROM orders WHERE if({b:Bool}, event.status = 'x', 1)",
          "WITH CAST(tuple(if({b:Bool}, 3, 1)), 'Tuple(part UInt8)') AS cfg SELECT id FROM orders WHERE id > toUInt64(splitByChar(':', concat('0:', {cursor:String}))[cfg.part])",
        ])
          for (const shorten of [false, true]) yield* check(sql, {}, shorten);
        // A key doesn't decide the type of another value.
        expect(
          yield* fails(
            keyed +
              "SELECT JSONExtract(name, if({details:Bool}, 'JSON(a UInt64)', 'String')) AS data FROM orders WHERE event.status = 'failed'",
          ),
        ).toMatchObject({
          message: expect.stringContaining("when details is true"),
        });
        // A name without a dot is not a field.
        expect(
          yield* fails(
            "WITH JSONExtract(name, {schema:String}) AS event SELECT id FROM orders WHERE if({b:Bool}, toString(event) = nope, 1)",
          ),
        ).toMatchObject({ message: "UNKNOWN_IDENTIFIER nope when b is true" });
        // Without field names, this is a type that Clickbox can't read.
        expect(
          yield* check(
            "SELECT JSONExtract(name, if({details:Bool}, concat('Tuple(', arrayStringConcat({fields:Array(String)}, ', '), ')'), 'String')) AS data FROM orders",
          ),
        ).toMatchObject({ dynamic: true });
        // A type in the other branch doesn't excuse a mistake.
        expect(
          yield* fails(
            "SELECT id FROM orders WHERE if({byDate:Bool}, day >= toDate('bad'), JSONExtract(name, 'status', coalesce(nullIf({type:String}, ''), 'String')) = 'failed')",
          ),
        ).toMatchObject({
          message: "CANNOT_PARSE_DATE when byDate is true",
        });
        // A key is not a type.
        expect(
          yield* fails(
            "SELECT id FROM orders WHERE if({b:Bool}, JSONExtract(name, {key:String}, 'String') = nope, 1)",
          ),
        ).toMatchObject({ message: "UNKNOWN_IDENTIFIER nope when b is true" });
        const schema = "Tuple(status String)";
        yield* check(extracted("event.status"), { schema });
        expect(yield* fails(extracted("event.state"), { schema })).toEqual({
          code: "CB1003",
          message: "UNKNOWN_IDENTIFIER event.state when b is true",
        });
        // A choice decides in a subquery without an if().
        yield* check(
          "WITH {b:Bool} AS show SELECT if(show, 'all', 'active') AS label, (SELECT intDiv(count(), toHour({closes:DateTime}) - toHour({opens:DateTime})) FROM orders HAVING show OR count() > 0) AS rate",
        );
        yield* check(
          "SELECT if({b:Bool}, 1, 0) AS x, (SELECT intDiv(count(), {ratio:Float64} - {ratio:Float64}) FROM numbers(toUInt8({b:Bool})) GROUP BY number) AS rate",
        );
        // A column of the subquery has the name of an alias outside it.
        yield* check(
          "WITH {b:Bool} AS active SELECT id FROM orders WHERE if(active, id IN (SELECT id FROM (SELECT id, id = 1 AS active FROM orders) WHERE if(active, 1, id > toUInt64(splitByChar(':', {cursor:String})[2]))), 1)",
        );
        // ClickHouse also reads the number of an Enum name.
        yield* check(
          "SELECT id FROM orders WHERE if({page:Enum8('next'=1,'first'=2)} = 'first', 1, id > toUInt64(splitByChar(':', {cursor:String})[2]))",
          { page: "2" },
        );
        yield* check(
          "SELECT id FROM orders WHERE if(toString(if({a:Bool}, 1, 0)) = '1', id > toUInt64(splitByChar(':', {cursor:String})[2]), 1)",
        );
        // A wrong sample is still an error.
        const sorted =
          "SELECT id FROM orders ORDER BY if({sort:Enum('newest','oldest')} = 'oldest', id, 0)";
        yield* check(sorted, { sort: "oldest" });
        expect(yield* fails(sorted, { sort: "newst" })).toMatchObject({
          message: "UNKNOWN_ELEMENT_OF_ENUM",
        });
        expect(
          yield* fails("SELECT id FROM orders WHERE if({b:Bool}, 1, 0)", {
            b: "maybe",
          }),
        ).toMatchObject({ message: "CANNOT_PARSE_BOOL" });
        // An Enum can have a name that is also a type.
        expect(
          yield* fails(
            "SELECT if({p:Enum('String','Bool')} = 'String', toDate('bad') = day AND id = {n:UInt64}, 1) AS x FROM orders",
          ),
        ).toMatchObject({ message: 'CANNOT_PARSE_DATE when p is "String"' });
        // The combination with the project's own sample is the usual one, also
        // when its name stands for others that the query treats alike.
        for (const page of ["next", "prev"])
          expect(
            yield* fails(
              "SELECT id FROM orders WHERE if({page:Enum('first','next','prev')} = 'first', 1, id > {cursor:UInt64} AND day >= toDate('bad'))",
              { page },
            ),
          ).toEqual({
            code: "CB1003",
            message: `CANNOT_PARSE_DATE when page is "${page}"`,
          });
        // Another name for the alias still counts two of the four names.
        yield* check(
          "WITH {p:Enum('a','b','c','d')} AS raw, raw AS s SELECT id FROM orders WHERE if({b1:Bool}, 1, 0) OR if({b2:Bool}, 1, 0) OR if({b3:Bool}, 1, 0) OR if({b4:Bool}, 1, 0) OR if({b5:Bool}, 1, 0) ORDER BY if(s = 'a', id, 0)",
        );
        // A sample and a mistake can fail in the same way.
        expect(
          yield* fails(
            "SELECT id FROM orders WHERE if({archived:Bool}, day >= toDate('bad'), day < toDate({since:String}))",
          ),
        ).toEqual({
          code: "CB1003",
          message: "CANNOT_PARSE_DATE when archived is true",
        });
        // This one is about `since`, and not about `b`.
        expect(
          yield* fails(
            "SELECT id FROM orders WHERE day >= toDate({since:String}) AND if({b:Bool}, id > {cursor:UInt64}, 1)",
          ),
        ).toMatchObject({ message: "CANNOT_PARSE_DATE" });
        for (const firstPage of ["1", "true", "TRUE"])
          yield* check(
            "SELECT id FROM orders WHERE if({firstPage:Bool}, 1, id > toUInt64(splitByChar(':', {cursor:String})[2]))",
            { firstPage },
          );
        // With a sample that should work, the failure is a real one.
        const text =
          "SELECT id FROM orders WHERE if({on:Bool}, id = {x:String}, 1)";
        yield* check(text, { x: "42" });
        expect(yield* fails(text, { x: "abc" })).toEqual({
          code: "CB1003",
          message: "TYPE_MISMATCH when on is true",
        });
        expect(
          yield* fails(
            "SELECT id FROM orders WHERE if({on:Bool}, toDate('x') = day, 1)",
          ),
        ).toEqual({
          code: "CB1003",
          message: "CANNOT_PARSE_DATE when on is true",
        });
      }),
    );

    it.effect("only tries values that can make a difference", () =>
      Effect.gen(function* () {
        const { calls, check } = yield* setup;
        const seen = Effect.fn(function* (
          sql: string,
          samples?: Record<string, string>,
        ) {
          yield* check(sql, samples);
          return calls.map(({ p }) => p).toSorted();
        });
        const from = "SELECT id FROM orders ORDER BY ";
        const p = "{p:Enum('a', 'b', 'c', 'd')}";
        for (const sql of [
          `SELECT id FROM orders WHERE {p:Bool} OR id = 1`,
          `SELECT id FROM orders WHERE name = ${p}`,
          // ClickHouse checks every branch of this form.
          `${from}CASE ${p} WHEN 'a' THEN id ELSE 0 END`,
        ])
          expect((yield* seen(sql)).length, sql).toBe(1);
        expect(yield* seen(`${from}if(${p} = 'c', id, 0)`)).toEqual(["a", "c"]);
        expect(yield* seen(`${from}if(${p} IN ('a', 'b'), id, 0)`)).toEqual([
          "a",
          "b",
          "c",
        ]);
        expect(
          yield* seen(
            `WITH ${p} AS s ${from}if(s = 'a', id, 0), if(s != 'd', id, 0)`,
          ),
        ).toEqual(["a", "b", "d"]);
        expect(yield* seen(`${from}if(name = ${p}, id, 0)`)).toEqual([
          "a",
          "b",
          "c",
          "d",
        ]);
        expect(
          yield* seen(`${from}if({p:Nullable(Enum('a', 'b'))} = 'a', id, 0)`),
        ).toEqual(["a", "b", null]);
        expect(
          yield* seen(
            `WITH ${p} AS s SELECT s ${from.slice(9)}if(s = 'c', id, 0)`,
          ),
        ).toEqual(["a", "b", "c", "d"]);
        // A sample does not add a value or hide the others.
        expect(
          yield* seen(`${from}if({p:Bool}, id, 0)`, { p: "TRUE" }),
        ).toEqual(["0", "1"]);
        expect(yield* seen(`${from}if(${p} = 'c', id, 0)`, { p: "c" })).toEqual(
          ["a", "c"],
        );
      }),
    );

    it.effect("checks the result of every value", () =>
      Effect.gen(function* () {
        const { fails } = yield* setup;
        for (const [condition, value] of [
          ["{b:Bool}", true],
          ["NOT {b:Bool}", false],
        ] as const) {
          const error = yield* fails(
            `SELECT CAST('{}', if(${condition}, 'JSON(a UInt64)', 'String')) AS x`,
          );
          expect(error.code).toBe("CB1002");
          expect(error.message).toContain("Unsupported ClickHouse type: JSON");
          expect(error.message).toContain(`when b is ${value}`);
        }
        // The first sample for `id` fails before there is a result.
        const { message } = yield* fails(
          "SELECT JSONExtract(name, if({b:Bool}, 'JSON(a UInt64)', 'String')) AS x FROM orders WHERE if({b:Bool}, id = {id:String}, 1)",
        );
        expect(message).toContain("when b is true");
      }),
    );

    it.effect("follows names once, and not into a lambda that hides them", () =>
      Effect.gen(function* () {
        const { calls, check } = yield* setup;
        yield* check(
          "WITH {status:Enum('a', 'b')} AS status SELECT arrayMap(status -> if(status = '', 'none', status), ['x']) AS r, name FROM orders WHERE name = status",
        );
        expect(calls.length).toBe(1);
        // Every branch declares an alias that could stand for the others.
        yield* check(
          Array(40)
            .fill("SELECT n.number AS number FROM numbers(1) AS n")
            .join(" UNION ALL "),
        );
        expect(calls.length).toBe(1);
      }),
    );

    it.effect("checks up to 64 combinations and refuses more", () =>
      Effect.gen(function* () {
        const { calls, check, fails } = yield* setup;
        yield* check(`SELECT id FROM orders ORDER BY ${bools(6)}`);
        expect(calls.length).toBe(64);
        expect(
          yield* fails(
            `SELECT id FROM orders ORDER BY ${bools(6)}, ${bools(7)}`,
          ),
        ).toEqual({
          code: "CB1002",
          message:
            "Too many combinations to check: the values of b0, b1, b2, b3, b4, b5, b6 choose branches of if, multiIf or CASE in 128 ways, and the limit is 64. Use fewer of these parameters or names in one query",
        });
        expect(calls).toEqual([]);
      }),
    );

    it.effect("fails when a check could not run", () =>
      Effect.gen(function* () {
        for (const reason of [undefined, "ACCESS_DENIED"]) {
          const error = yield* analyze(
            "SELECT id FROM orders ORDER BY if({a:Bool}, id, 0)",
          ).pipe(
            Effect.provideService(AnalysisEngine, {
              rows: (_, { a }) =>
                a === "0"
                  ? Effect.succeed([{ name: "id", type: "UInt64" }])
                  : Effect.fail(
                      new DatabaseError({
                        operation: "query",
                        cause: "",
                        reason,
                      }),
                    ),
            }),
            Effect.flip,
          );
          expect(diagnostic(error).code).toBe("CB3002");
        }
      }),
    );
  },
);
