---
"clickbox": minor
---

Bulk inserts accept `{ asyncInsert: true }`, which lets ClickHouse group small requests from many callers into fewer parts. The call still waits until the rows are flushed, and equal rows from separate calls are all kept. The third argument of `insert()` is now an options object with `asyncInsert` and `signal`; passing an `AbortSignal` on its own still works. With Effect, pass the option as the third argument of `db.insert`.
