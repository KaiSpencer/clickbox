import { inject, pageview } from "@vercel/analytics";
import { injectSpeedInsights } from "@vercel/speed-insights";

const guides = document.querySelectorAll("article");
inject({ disableAutoTrack: guides.length > 0 });
injectSpeedInsights();

if (guides.length) {
  // The docs router switches articles without changing the pathname.
  let previous;
  function trackGuide() {
    const guide = document.querySelector("article:not([hidden])");
    if (!guide || guide === previous) return;
    previous = guide;
    pageview({ path: "/docs/" + guide.id });
  }
  trackGuide();
  window.addEventListener("hashchange", trackGuide);
}
