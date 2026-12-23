import type { Report, Sample } from "./engine.ts";
import type { Options } from "../config.ts";

export function median(a: number[]) {
  const s = a.toSorted((a, b) => a - b);
  return (
    (s[Math.floor(a.length / 2)]! + s[Math.floor((a.length - 1) / 2)]!) / 2
  );
}
export const fmt = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: 1 });
function delta(a: number, b: number) {
  if (a === b) return "—";
  if (!a) return "new";
  const value = (b / a - 1) * 100;
  return Math.abs(value) < 0.05
    ? "<0.1%"
    : (value > 0 ? "+" : "") + fmt(value) + "%";
}
export function verdict(
  base: Sample[],
  head: Sample[],
  thresholds: Options["thresholds"] = {},
) {
  const directions: Partial<
    Record<keyof Sample, "Regression" | "Improvement">
  > = {};
  if (!base.length)
    return { regression: false, status: "Measured", directions };
  const signals = new Set<string>();
  let noisy = false;
  for (const [key, min, limit] of [
    ["ms", 5, thresholds.duration],
    ["rows", 8192, thresholds.rowsRead],
    ["bytes", 65536, undefined],
    ["memory", 1048576, thresholds.memory],
  ] as const) {
    const ratio = parseFloat(limit ?? "25%") / 100;
    const signs = base.map((b, i) => {
      const diff = head[i]![key] - b[key];
      return Math.abs(diff) >= Math.max(min, b[key] * ratio)
        ? Math.sign(diff)
        : 0;
    });
    for (const sign of [1, -1]) {
      const share = signs.filter((v) => v === sign).length / base.length;
      if (share >= 0.9) {
        const direction = sign === 1 ? "Regression" : "Improvement";
        directions[key] = direction;
        signals.add(direction);
      } else if (share >= 0.5) noisy = true;
    }
  }
  return {
    directions,
    regression: signals.has("Regression"),
    status:
      signals.size > 1
        ? "Trade-off"
        : ([...signals][0] ?? (noisy ? "Inconclusive" : "Stable")),
  };
}
export function summary(r: Report, options: Options) {
  const metric = (name: string, a: number, b: number) =>
    [
      name,
      r.base && Number.isFinite(a) ? fmt(a) : "—",
      fmt(b),
      r.base && Number.isFinite(a) ? delta(a, b) : "—",
    ] as const;
  const cases = r.cases.map((c) => {
    const check = verdict(c.baseline, c.candidate, options.thresholds);
    const regression = check.regression;
    const status = c.added
      ? "New"
      : c.changed
        ? "Results changed"
        : check.status;
    const metrics = (["ms", "rows", "bytes", "memory", "marks"] as const).map(
      (k, i) =>
        metric(
          [
            "Duration (ms)",
            "Rows read",
            "Bytes read",
            "Peak memory (B)",
            "Marks",
          ][i]!,
          median(c.baseline.map((x) => x[k])),
          median(c.candidate.map((x) => x[k])),
        ),
    );
    return {
      title: c.name,
      directions: check.directions,
      status,
      regression,
      metrics,
      detail:
        (r.base
          ? "BASELINE\n" + c.sql.baseline + "\n" + c.plans.baseline + "\n\n"
          : "") +
        "CANDIDATE\n" +
        c.sql.candidate +
        "\n" +
        c.plans.candidate,
    };
  });
  return [
    ...cases,
    {
      title: "Ingestion and storage",
      status: "Observed",
      regression: false,
      metrics: [
        ...r.loads.map((l) =>
          metric(l.table + " rows/s", median(l.baseline), median(l.candidate)),
        ),
        metric("Active bytes on disk", r.sizes.baseline, r.sizes.candidate),
      ],
      detail:
        "Insert throughput includes fixture generation. Storage is sampled before merges necessarily settle.",
    },
  ];
}
export type Summary = ReturnType<typeof summary>;
const safe = (s: string) =>
  s.replace(/[^\p{L}\p{N} .,:;'"()%+=*·_/-]/gu, " ").slice(0, 90);
// GitHub turns addresses, commits and references such as ABC-12 into links even
// without markup, but not in code.
const code = (s: string) => "`" + safe(s) + "`";
export function markdown(r: Report, items: Summary) {
  const cases = items.slice(0, -1),
    load = items.at(-1)!;
  const icons: Record<string, string> = {
    New: "🔵",
    "Results changed": "🟡",
    Regression: "🔴",
    Improvement: "🟢",
    "Trade-off": "🟠",
    Inconclusive: "⚪",
  };
  const count = (status: string) =>
    cases.filter((c) => c.status === status).length;
  const lines = [
    !r.base
      ? "**Current workload**"
      : `**${cases.filter((c) => c.regression).length} regressions** · ${count("Improvement")} improvements · ${count("Results changed")} result changes · ${count("Inconclusive")} inconclusive`,
    "",
    `ClickHouse ${r.version} · ${r.runs} runs after ${r.warmup} warmups · ${fmt(r.loads.reduce((s, x) => s + x.count, 0))} fixture rows`,
    "",
    "| Benchmark | Base | Current | Time Δ | Read rows Δ | Verdict |",
    "|:--|--:|--:|--:|--:|:--|",
  ];
  const ordered = cases.toSorted(
    (a, b) => Number(!!icons[b.status]) - Number(!!icons[a.status]),
  );
  for (const c of ordered.slice(0, 60)) {
    const [, a, b, d] = c.metrics[0]!;
    lines.push(
      `| ${icons[c.status] ?? "✓"} ${code(c.title)} | ${a === "—" ? a : a + " ms"} | ${b} ms | ${d} | ${c.metrics[1]![3]} | ${c.status} |`,
    );
  }
  if (cases.length > 60)
    lines.push("", `Showing 60 of ${cases.length} benchmarks.`);
  for (const c of [
    ...ordered.filter((c) => icons[c.status]).slice(0, 8),
    load,
  ]) {
    lines.push(
      "",
      `<details><summary>${c === load ? c.title : "<code>" + safe(c.title) + "</code>"} · ${c.status}</summary>`,
      "",
      "| Metric | Base | Current | Change |",
      "|:--|--:|--:|--:|",
      ...c.metrics.slice(0, 25).map(
        ([k, ...v]) =>
          // Only the load has names in this column.
          "| " + [c === load ? code(k) : k, ...v].join(" | ") + " |",
      ),
      "",
      "</details>",
    );
  }
  return lines.join("\n");
}
