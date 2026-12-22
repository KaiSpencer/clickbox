---
"clickbox": minor
---

Bulk inserts have a batching writer. `insertEvents.writer(client, { onBatchFailed })` collects rows from many calls and sends them by row count, size or age. `add` waits until rows are buffered, `write` until ClickHouse confirms them, and both wait when the buffer is full. A failed batch is reported with its rows and never sent again. Batches run in the `AsyncLocalStorage` context where the writer was created, never in that of one request.
