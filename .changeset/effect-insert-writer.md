---
"clickbox": minor
---

The batching insert writer works with Effect. `db.writer(insertEvents, { onBatchFailed })` returns a scoped writer that sends its remaining rows when the scope closes. `onBatchFailed` returns an Effect that can use services, and `add`, `write`, `flush` and `close` fail with typed errors.
