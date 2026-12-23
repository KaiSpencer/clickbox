---
"clickbox-cli": patch
---

Accept ordinary views that return a `Tuple` with named fields, such as `Tuple(id UInt64, name String)`. Clickbox refused such a view, because it read the type that its query returns as another type.
