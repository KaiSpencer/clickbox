---
"clickbox-cli": minor
---

Correct replicated tables with `schema restore` and `schema push`, from any server. After each statement, they wait until every replica has the change, and stop before the next one if a replica does not. The approval also covers the set of replicas, so preview again after adding or removing a server. With `--confirm`, both need `SELECT` on `system.zookeeper`. If one of them stops halfway, the message says how many statements ran on every server and how to check each server.
