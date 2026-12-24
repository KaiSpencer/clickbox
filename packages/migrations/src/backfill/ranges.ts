import * as Schema from "effect/Schema";
import { fault } from "../changes.ts";

const identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_]\w*$/));
export const timeZone = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][\w+/-]*$/),
);
// The definitions that `create` checked. Not part of a job's revision.
export const checkedDefinitions = Schema.Struct({
  source: Schema.String,
  destination: Schema.String,
  view: Schema.String,
});
export type Checked = typeof checkedDefinitions.Type;
export const configV2 = Schema.Struct({
  version: Schema.Literal(2),
  source: identifier,
  destination: identifier,
  requires: Schema.optional(Schema.String),
  range: Schema.Union([
    Schema.Struct({
      column: identifier,
      type: Schema.Literal("UInt64"),
      from: Schema.Int,
      to: Schema.Int,
    }),
    // Days of a DateTime, as toDate(column) or toDate(column, 'zone').
    Schema.Struct({
      column: identifier,
      type: Schema.Literal("Date"),
      toDate: Schema.Union([Schema.Literal(true), timeZone]),
      from: Schema.String,
      to: Schema.String,
    }),
    Schema.Struct({
      column: identifier,
      type: Schema.Literals(["Date", "DateTime"]),
      from: Schema.String,
      to: Schema.String,
    }),
  ]),
  strategy: Schema.Literals(["partition", "range"]),
  batchSize: Schema.optional(
    Schema.Union([
      Schema.Int,
      Schema.Struct({
        unit: Schema.Literals(["hour", "day", "month"]),
        count: Schema.Int,
      }),
    ]),
  ),
  concurrency: Schema.optional(Schema.Int),
  // The WHERE of the view. Only `create` writes it, together with `checked`.
  filter: Schema.optional(Schema.String),
  checked: Schema.optional(checkedDefinitions),
});
export type Spec = Omit<typeof configV2.Type, "checked">;
type Range = Spec["range"];
export type Partition = "toYYYYMM" | "toYYYYMMDD" | "toDate" | "Date";
export type Batch = { from: string; to: string; partition?: string };

function instant(type: Range["type"], value: string | number) {
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? value : NaN;
  const date = value.slice(0, 10);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(date).toJSON()?.slice(0, 10) !== date)
    return NaN;
  if (type === "Date")
    return /^\d{4}-\d\d-\d\d$/.test(value) && ms / 86400000 <= 65535 ? ms : NaN;
  return /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-]\d\d:\d\d)$/.test(
    value,
  ) && ms / 1000 <= 4294967295
    ? ms
    : NaN;
}
function format(type: Range["type"], n: number) {
  if (type === "UInt64") return String(n);
  const iso = new Date(n).toISOString();
  return type === "Date" ? iso.slice(0, 10) : iso.replace(".000Z", "Z");
}
export function params(type: Range["type"], { from, to }: Batch) {
  return type === "DateTime"
    ? {
        from: String(Date.parse(from) / 1000),
        to: String(Date.parse(to) / 1000),
      }
    : { from, to };
}
export const dayOf = (column: string, zone: true | string) =>
  "toDate(" + column + (zone === true ? "" : ", '" + zone + "'") + ")";
export const daysOf = (range: Range) =>
  "toDate" in range ? range.toDate : undefined;
// A range of days filters by the expression that the job groups by. Every group
// then lies in one batch, in any time zone.
export const predicate = (range: Range) => {
  const zone = daysOf(range);
  return bounds(
    range.type,
    zone === undefined ? range.column : dayOf(range.column, zone),
  );
};
// What a job reads: its range, and the filter of its view.
export const filtered = (range: string, filter: string | undefined) =>
  filter === undefined ? range : `(${range}) AND (${filter})`;
export function bounds(type: Range["type"], key: string) {
  const bind = (name: string) =>
    type === "DateTime"
      ? "toDateTime({" + name + ":UInt32}, 'UTC')"
      : "{" + name + ":" + type + "}";
  return key + " >= " + bind("from") + " AND " + key + " < " + bind("to");
}
export function intervals(spec: Spec, partition?: Partition) {
  const {
    range: { type, from, to },
    strategy,
    batchSize: size,
    concurrency = 1,
  } = spec;
  const start = instant(type, from),
    end = instant(type, to);
  const invalid = (reason: string) => fault(spec.source, reason);
  if (spec.source === spec.destination || !(start >= 0 && end > start))
    throw invalid(
      "Use distinct tables and an increasing half-open range. Use YYYY-MM-DD for Date or ISO timestamps with seconds and an explicit UTC offset for DateTime.",
    );
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw invalid("Concurrency must be between 1 and 8.");
  const aligned = strategy === "partition";
  if (aligned && (size !== undefined || !partition || type === "UInt64"))
    throw invalid(
      "Partition batching requires a supported calendar key and no batchSize. Use range for other keys.",
    );
  const unit = aligned
    ? partition === "toYYYYMM"
      ? "month"
      : "day"
    : typeof size === "object"
      ? size.unit
      : undefined;
  const count = aligned ? 1 : typeof size === "object" ? size.count : size;
  if (
    !count ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    (type === "UInt64"
      ? !!unit
      : type === "Date"
        ? unit !== "day" && unit !== "month"
        : unit !== "hour" && unit !== "day" && !aligned)
  )
    throw invalid(
      "Provide a positive integer batchSize for UInt64, day/month for Date or hour/day for DateTime.",
    );
  const batches: Batch[] = [];
  for (let n = start; n < end;) {
    if (batches.length === 10000) throw invalid("Use at most 10,000 batches.");
    let next: number;
    if (unit === "month") {
      const d = new Date(n);
      next = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth() + Math.min(count, 10000),
        1,
      );
    } else if (unit) {
      const width = unit === "hour" ? 3600000 : 86400000;
      next = (aligned ? Math.floor(n / width) * width : n) + width * count;
    } else next = n + count;
    next = Math.min(end, next);
    const lower = format(type, n),
      upper = format(type, next);
    const day = lower.slice(0, 10);
    const key =
      partition === "toYYYYMM"
        ? day.slice(0, 7).replace("-", "")
        : partition === "toYYYYMMDD"
          ? day.replaceAll("-", "")
          : day;
    batches.push({
      from: lower,
      to: upper,
      ...(aligned ? { partition: key } : {}),
    });
    n = next;
  }
  return {
    batches,
    full: { from: format(type, start), to: format(type, end) },
  };
}
