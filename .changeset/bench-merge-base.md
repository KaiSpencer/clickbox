---
"clickbox-cli": patch
---

Compare pull request benchmarks with the commit the branch started from. `clickbox bench` used the latest commit on the base branch, so changes made there after branching showed up as regressions or improvements. In a shallow clone it now stops and asks for the full history. `--compare` works as before.
