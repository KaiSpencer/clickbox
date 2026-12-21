import { runtimeFile, runtimeFiles } from "./src/services/RuntimeCache.ts";

// Phones and tablets would download about 35 MB they may never use. Only
// Chromium has navigator.connection, and iPadOS reports a Mac user agent.
const device = navigator as Navigator & {
  userAgentData?: { mobile: boolean };
  connection?: { saveData?: boolean; effectiveType?: string };
};
function mobile() {
  return (
    device.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)) ||
    matchMedia("(pointer: coarse)").matches
  );
}

function warmPlayground() {
  if (document.visibilityState !== "visible" || mobile()) return;
  const connection = device.connection;
  if (
    connection?.saveData ||
    ["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "")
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

function schedule() {
  if (typeof window.requestIdleCallback === "function")
    requestIdleCallback(warmPlayground, { timeout: 2500 });
  else setTimeout(warmPlayground, 500);
}
if (document.readyState === "complete") schedule();
else window.addEventListener("load", schedule, { once: true });
