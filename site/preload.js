import { runtimeFile, runtimeFiles } from "./runtime-cache.js";

function warmPlayground() {
  if (document.visibilityState !== "visible") return;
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
