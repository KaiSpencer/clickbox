import { inject, pageview } from "@vercel/analytics";
import { injectSpeedInsights } from "@vercel/speed-insights";

inject({ disableAutoTrack: true });
injectSpeedInsights();

let previous;
export function track(path) {
  if (path === previous) return;
  previous = path;
  pageview({ path });
}
