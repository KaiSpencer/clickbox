import { inject, pageview } from "@vercel/analytics";

const guides = document.querySelectorAll("article");
inject({ disableAutoTrack: guides.length > 0 });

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
