---
"clickbox-cli": patch
---

Replay each migration history once per command instead of once per check, so `migrate apply`, `migrate plan`, `schema push`, `schema accept` and `schema restore` finish sooner. Live definitions, table identities and the journal are still read again before and after every apply. Commands also start faster and check the server version without delaying the first request.
