---
"clickbox-cli": patch
---

Continue one schema replay through a whole command instead of starting again for each check, so uncached `migrate plan`, `migrate apply`, `schema push`, `schema accept` and `schema restore` finish sooner. The live target is still read again before and after every apply. Commands also start faster and check the server version without delaying the first request.
