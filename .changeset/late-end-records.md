---
"clickbox-cli": patch
---

Fix a migration history that stayed blocked after `clickbox migrate resolve`. This happened if the journal record of the original `migrate apply` arrived later than the one of `migrate resolve`, or if two people resolved the same attempt at the same time.

If another command ends the attempt first, `clickbox migrate resolve` now stops and records nothing more.
