---
"clickbox": minor
"clickbox-cli": minor
---

Return `JSON` columns with limits or `SKIP`, such as `JSON(max_dynamic_paths = 8, SKIP debug)`, from queries. They have the type `unknown`, like plain `JSON`. A column with typed paths, such as `JSON(user.id UInt64)`, still needs a projection.
