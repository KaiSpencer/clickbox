let worker,
  sequence = 0;
const pending = new Map();
window.demoRequest = (payload) =>
  new Promise((resolve, reject) => {
    if (!worker) {
      worker = new Worker("/worker.js", { type: "module" });
      worker.ready = new Promise((ready) =>
        worker.addEventListener("message", () => ready(), { once: true }),
      );
      worker.onmessage = ({ data: { id, value, status } }) => {
        if (status) return window.engineStatus?.(status);
        pending.get(id)?.resolve(value);
        pending.delete(id);
      };
      worker.onerror = (event) => {
        console.error(event.message, event.filename, event.lineno);
        for (const { reject } of pending.values())
          reject(Error("Editor unavailable"));
        pending.clear();
        worker.terminate();
        worker = null;
      };
    }
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    worker.ready.then(() => worker?.postMessage({ id, ...payload }));
  });
