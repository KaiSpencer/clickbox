import { bench, fixture } from "clickbox/bench";
import funnel from "../queries/analytics/funnel.sql";
import retention from "../queries/analytics/retention.sql";
import sessions from "../queries/analytics/sessions.sql";
import invoice from "../queries/billing/invoice.sql";
import daily from "../queries/billing/daily-usage.sql";
import consumers from "../queries/billing/top-consumers.sql";
import latency from "../queries/observability/latency-percentiles.sql";
import traces from "../queries/observability/slow-traces.sql";
import errors from "../queries/observability/error-rate.sql";

const workspace = { workspaceId: 1n };
const period = { accountId: 1n, start: "2026-01-01", end: "2026-01-04" };
const prod = { environment: "prod" };
export default [
  fixture("activity", "activity.sql"),
  fixture("usage_events", "usage.sql"),
  fixture("spans", "spans.sql"),
  bench("Analytics · Funnel", funnel, workspace),
  bench("Analytics · Retention", retention, workspace),
  bench("Analytics · Sessions", sessions, workspace),
  bench("Billing · Invoice", invoice, period),
  bench("Billing · Daily usage", daily, period),
  bench("Billing · Top consumers", consumers, { accountId: 1n, limit: 10 }),
  bench("Observability · Latency", latency, prod),
  bench("Observability · Slow traces", traces, { ...prod, thresholdMs: 450 }),
  bench("Observability · Error rate", errors, prod),
];
