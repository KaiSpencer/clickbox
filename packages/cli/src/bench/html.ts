import * as Html from "@effect/ui/html/Html";
import * as HtmlServer from "@effect/ui/html/HtmlServer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Report } from "./engine.ts";
import type { Summary } from "./report.ts";
export const render = (r: Report, items: Summary) =>
  Effect.gen(function* () {
    const ReportPage = Html.component({
      name: "Report",
      model: Schema.Null,
      message: Schema.Never,
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.main.children(
          h.small.children(
            "CLICKBOX   /   LOCAL RUN     ·     CLICKHOUSE " + r.version,
          ),
          h.h1.children(r.base ? r.base + " → " + r.head : "Benchmark"),
          h.p.children(
            !r.base
              ? "Current workload"
              : r.cases.some((c) => c.changed)
                ? "Outputs differ. Review correctness before considering performance."
                : "All compared outputs match. New and performance-only queries are excluded.",
          ),
          h.p.children(
            r.loads.reduce((sum, x) => sum + x.count, 0) +
              " fixture rows · " +
              r.runs +
              " runs · medians after warmup",
          ),
          ...items.map((s) =>
            h.section.children(
              h.h2.children(
                s.title,
                (["Regression", "Results changed"].includes(s.status)
                  ? h.strong
                  : h.span
                ).children(s.status),
              ),
              h.div.children(
                h.table.children(
                  h.thead.children(
                    h.tr.children(
                      ...["Metric", "Base", "Candidate", "Change"].map((x) =>
                        h.th.children(x),
                      ),
                    ),
                  ),
                  h.tbody.children(
                    ...s.metrics.map((row) =>
                      h.tr.children(...row.map((x) => h.td.children(x))),
                    ),
                  ),
                ),
              ),
              h.details.children(
                h.summary.children(
                  s.status === "Observed"
                    ? "Measurement notes"
                    : "SQL and execution plans",
                ),
                h.pre.children(s.detail),
              ),
            ),
          ),
          h.p.children(
            "Local observations only. Lower latency can hide higher write costs. Check results before interpreting speed.",
          ),
        ),
    });
    const page = yield* HtmlServer.renderToHtml(
      ReportPage,
      {},
      { static: true },
    );
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clickbox · Local comparison</title><style>
 *{box-sizing:border-box}body{background:#f6f7f4;color:#182d2b;font:15px system-ui;margin:0}main{max-width:920px;margin:6vh auto;padding:0 4vw}small,span,summary{color:#006755;font:600 13px monospace}h1{font-size:clamp(24px,5vw,40px);letter-spacing:-.04em;overflow-wrap:anywhere;margin:14px 0}p{color:#56615e}section{margin:26px 0;background:white;border:1px solid #d5ded8;border-radius:12px;overflow:auto;padding:20px}h2{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;font:600 16px monospace;margin:0 0 18px}strong{font:600 13px monospace;color:#922816;background:#ffede5;padding:6px 10px;border-radius:5px}span{background:#ecf4ef;padding:6px 10px;border-radius:5px}div{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}td,th{text-align:right;padding:9px;border-bottom:1px solid #e6ebe9;white-space:nowrap}th{color:#56615e;font-size:13px}td:first-child,th:first-child{text-align:left}summary{cursor:pointer;margin-top:16px}pre{overflow:auto;line-height:1.6}</style>${page.html}</html>`;
  });
