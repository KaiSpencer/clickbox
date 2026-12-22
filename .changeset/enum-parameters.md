---
"clickbox": minor
"clickbox-cli": minor
---

Accept `Enum`, `Enum8` and `Enum16` query parameters, such as `{status:Enum('open', 'closed')}`. The parameter's type is a union of the names, and any other value is refused before a request is sent. Values match by name, even when the column numbers its names differently. Upgrade both packages together. A use that depends on the number, such as `<` or `CAST(… AS Int8)`, is reported as an error, and so is a name that is a whole number, such as `'1'`. Inserts still refuse `Enum`.
