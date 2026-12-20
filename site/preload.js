import { runtimeFile, runtimeFiles } from "./runtime-cache.js";

// Phones and tablets would download about 35 MB they may never use. Only
// Chromium has navigator.connection, and iPadOS reports a Mac user agent.
function mobile() {
  return (
    navigator.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)) ||
    matchMedia("(pointer: coarse)").matches
  );
}

function warmPlayground() {
  if (document.visibilityState !== "visible" || mobile()) return;
  const connection = navigator.connection;
  if (
    connection?.saveData ||
    ["slow-2g", "2g", "3g"].includes(connection?.effectiveType)
  )
    return;
  for (const href of ["/playground/", "/worker.js"]) {
    const link = document.createElement("link");
    link.rel = "prefetch";
    link.href = href;
    document.head.append(link);
  }
  for (const url of runtimeFiles) void runtimeFile(url, true).catch(() => {});
}

window.addEventListener(
  "load",
  () => {
    if (window.requestIdleCallback)
      requestIdleCallback(warmPlayground, { timeout: 2500 });
    else setTimeout(warmPlayground, 500);
  },
  { once: true },
);
