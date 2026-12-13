//! Minimal embedded SQL migration runner.
//!
//! DESIGN.md §7.2 calls for `refinery` migrations, but refinery 0.9's
//! `rusqlite` feature pins a `rusqlite`/`libsqlite3-sys` chain (~0.23-0.39)
//! that conflicts with the current bundled `rusqlite` 0.40 this crate needs
//! (see crates/flownote-core/Cargo.toml history). Rather than pull in an
//! old SQLite bundle to satisfy refinery, this module gives the same
//! guarantee — versioned, idempotent, embedded SQL migrations applied in
//! order and tracked in a table — without the extra dependency. Revisit if
//! refinery ships a release compatible with rusqlite 0.40+.

use rusqlite::Connection;

/// One embedded migration: a monotonically increasing version, a human name
/// (for the applied-migrations log), and its SQL body.
struct Migration {
    version: i64,
    name: &'static str,
    sql: &'static str,
}

/// Add new migrations here, in ascending version order. Never edit or
/// reorder an existing entry once it has shipped — add a new one instead.
const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, name: "init", sql: include_str!("../migrations/V1__init.sql") },
    Migration {
        version: 2,
        name: "folders_and_segment_content",
        sql: include_str!("../migrations/V2__folders_and_segment_content.sql"),
    },
    Migration {
        version: 3,
        name: "blocks_fts_sync",
        sql: include_str!("../migrations/V3__blocks_fts_sync.sql"),
    },
    Migration {
        version: 4,
        name: "page_ink_layer",
        sql: include_str!("../migrations/V4__page_ink_layer.sql"),
    },
    Migration {
        version: 5,
        name: "dictionary_words",
        sql: include_str!("../migrations/V5__dictionary_words.sql"),
    },
    Migration {
        version: 6,
        name: "attachments",
        sql: include_str!("../migrations/V6__attachments.sql"),
    },
    Migration {
        version: 7,
        name: "ai_providers",
        sql: include_str!("../migrations/V7__ai_providers.sql"),
    },
    Migration { version: 8, name: "sync", sql: include_str!("../migrations/V8__sync.sql") },
    Migration {
        version: 9,
        name: "sync_outbox_triggers",
        sql: include_str!("../migrations/V9__sync_outbox_triggers.sql"),
    },
    Migration { version: 10, name: "sync_engine", sql: include_str!("../migrations/V10__sync_engine.sql") },
    Migration {
        version: 11,
        name: "page_background",
        sql: include_str!("../migrations/V11__page_background.sql"),
    },
    Migration { version: 12, name: "sync_compaction", sql: include_str!("../migrations/V12__sync_compaction.sql") },
    Migration { version: 13, name: "table_templates", sql: include_str!("../migrations/V13__table_templates.sql") },
    Migration { version: 14, name: "sync_templates", sql: include_str!("../migrations/V14__sync_templates.sql") },
    Migration { version: 15, name: "sync_blob_orphans", sql: include_str!("../migrations/V15__sync_blob_orphans.sql") },
];

/// Applies every migration in `MIGRATIONS` newer than the connection's
/// current schema version, each inside its own transaction. Safe to call on
/// every startup — a fully migrated database is a no-op.
pub fn run(conn: &mut Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
            version    INTEGER PRIMARY KEY,
            name       TEXT NOT NULL,
            applied_at INTEGER NOT NULL DEFAULT (unixepoch())
        )",
    )?;

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM _migrations",
        [],
        |row| row.get(0),
    )?;

    for migration in MIGRATIONS.iter().filter(|m| m.version > current) {
        let tx = conn.transaction()?;
        tx.execute_batch(migration.sql)?;
        tx.execute(
            "INSERT INTO _migrations (version, name) VALUES (?1, ?2)",
            (migration.version, migration.name),
        )?;
        tx.commit()?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn applies_all_migrations_and_creates_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        run(&mut conn).unwrap();

        let expected_tables = [
            "pages",
            "segments",
            "blocks",
            "blocks_fts",
            "plugins",
            "plugin_storage",
            "folders",
            "dictionary_words",
            "attachments",
            "ai_providers",
            "sync_settings",
            "crdt_docs",
            "sync_outbox",
            "sync_peers",
            "sync_quarantine",
            "table_templates",
        ];
        for table in expected_tables {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "expected table `{table}` to exist after migrating");
        }

        let applied: i64 = conn
            .query_row("SELECT MAX(version) FROM _migrations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(applied, 15);
    }

    #[test]
    fn is_idempotent_on_an_already_migrated_connection() {
        let mut conn = Connection::open_in_memory().unwrap();
        run(&mut conn).unwrap();
        // Re-running against an already-migrated connection must not error
        // (no CREATE TABLE re-execution, no duplicate _migrations rows).
        run(&mut conn).unwrap();

        let applied_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM _migrations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(applied_count, MIGRATIONS.len() as i64);
    }

    /// The `sync_outbox` doc ids queued, in order.
    fn queued(conn: &Connection) -> Vec<String> {
        conn.prepare("SELECT doc_id FROM sync_outbox ORDER BY doc_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    /// Migrates a fresh database up to (and including) `version`.
    fn migrate_to(conn: &mut Connection, version: i64) {
        conn.execute_batch("CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL DEFAULT (unixepoch()))").unwrap();
        for m in MIGRATIONS.iter().filter(|m| m.version <= version) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute("INSERT INTO _migrations (version, name) VALUES (?1, ?2)", (m.version, m.name)).unwrap();
        }
    }

    // #47 AC1: every insert, update (including a rename) and delete on
    // table_templates queues the 'templates' document, once.
    #[test]
    fn table_template_writes_queue_the_templates_document() {
        let mut conn = Connection::open_in_memory().unwrap();
        run(&mut conn).unwrap();
        assert!(queued(&conn).is_empty(), "a fresh database without templates queues nothing");

        for sql in [
            "INSERT INTO table_templates (name, table_json) VALUES ('Budget', '{}')",
            "UPDATE table_templates SET table_json = '{\"x\":1}' WHERE name = 'budget'",
            "UPDATE table_templates SET name = 'Costs' WHERE name = 'Budget'",
            "DELETE FROM table_templates WHERE name = 'Costs'",
        ] {
            conn.execute("DELETE FROM sync_outbox", []).unwrap();
            conn.execute(sql, []).unwrap();
            assert_eq!(queued(&conn), vec!["templates"], "after `{sql}`");
        }

        // Already queued: a second write doesn't fail or duplicate it.
        conn.execute("INSERT INTO table_templates (name, table_json) VALUES ('A', '{}')", []).unwrap();
        conn.execute("INSERT INTO table_templates (name, table_json) VALUES ('B', '{}')", []).unwrap();
        assert_eq!(queued(&conn), vec!["templates"]);
    }

    // #47 AC2: a device that already had templates before V14 queues them once.
    #[test]
    fn upgrading_with_existing_templates_queues_them_once() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 13);
        conn.execute("INSERT INTO table_templates (name, table_json) VALUES ('Budget', '{}')", []).unwrap();
        assert!(queued(&conn).is_empty(), "V13 has no trigger");
        run(&mut conn).unwrap();
        assert_eq!(queued(&conn), vec!["templates"]);
    }

    // #47 AC2: …and one without templates doesn't.
    #[test]
    fn upgrading_without_templates_queues_nothing() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 13);
        run(&mut conn).unwrap();
        assert!(queued(&conn).is_empty());
    }

    // #52 AC1, AC2: the orphan table and the last-check column.
    #[test]
    fn v15_adds_blob_orphans_and_the_last_check_time() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_to(&mut conn, 14);
        run(&mut conn).unwrap();
        conn.execute("INSERT INTO sync_blob_orphans (sha256, since) VALUES ('abc', 5)", []).unwrap();
        assert!(conn.execute("INSERT INTO sync_blob_orphans (sha256, since) VALUES ('abc', 6)", []).is_err(), "one row per blob");
        assert!(conn.execute("INSERT INTO sync_blob_orphans (sha256) VALUES ('def')", []).is_err(), "since is required");
        let columns: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('sync_settings')")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(columns.iter().any(|c| c == "blobs_gc_at"), "{columns:?}");
        crate::crdt::device_id(&conn).unwrap(); // creates this device's settings row
        let gc_at: Option<i64> = conn.query_row("SELECT blobs_gc_at FROM sync_settings WHERE id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(gc_at, None, "never checked yet");
    }
}
