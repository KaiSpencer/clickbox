---
"clickbox-cli": minor
---

Refuse to change a self-hosted database that uses the `Replicated` engine and has more than one replica. Clickbox creates plain tables, so their rows and the migration history existed on only one replica, without an error. This also applies if only the journal is in such a database. If Clickbox cannot count the replicas, it refuses too, so the deploying account now needs `SELECT` on `system.database_replicas` for such a database, even with one replica. Read-only commands still work and print a warning, as does a database with one replica. The [migration reference](https://clickbox.dev/docs/migration-reference#replicated-databases) explains how to check for split rows and return to one replica. ClickHouse Cloud is not affected.
