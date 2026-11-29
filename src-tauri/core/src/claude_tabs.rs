//! The Claude tabs Claude Code's VS Code extension remembers for a workspace.
//!
//! After a window reload VS Code revives only the visible tab of each editor
//! group; the other Claude tabs have no `claude` process (so no entry in
//! `sessions/`, see [`crate::live_sessions`]) until they are clicked. The
//! extension therefore keeps its own record of the conversations its tabs
//! show, `panelTabSessions`, in the workspace state VS Code stores in
//! `<workspaceStorage>/<workspace hash>/state.vscdb`: an SQLite database whose
//! table `ItemTable` maps a key to a value, here
//! `Anthropic.claude-code` to a JSON object like
//!
//! ```text
//! {"panelTabSessions": [{"sessionId": "<uuid>", "title": "…", "fullEditor": false}, …], …}
//! ```
//!
//! holding a tab for each of its live conversations and for each tab that has
//! not started yet. The record is private to Claude Code and VS Code writes it
//! on its own schedule, so it can lag a little behind the tabs, and it may
//! change shape: this is best effort, and anything unexpected is reported as an
//! error so the caller can fall back on what it knows without it.
//!
//! The database is opened read-only, only that one value is read, and only the
//! conversation IDs and the tab titles are returned. Nothing is written.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::Duration;

use rusqlite::types::Value as Sql;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::error::{AppError, AppResult};

/// The only file this reads: VS Code's workspace state.
const STATE_DB: &str = "state.vscdb";
const KEY: &str = "Anthropic.claude-code";
/// Larger than any record seen (tens of kilobytes); a bigger one is not read.
const MAX_VALUE: usize = 16 * 1024 * 1024;
const MAX_TABS: usize = 512;
/// How long to wait for VS Code to finish a write.
const BUSY: Duration = Duration::from_millis(500);

/// A tab Claude Code remembers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RememberedTab {
    pub session_id: Uuid,
    /// The tab's title, as VS Code shows it. Not unique.
    pub title: String,
}

#[derive(Deserialize)]
struct Record {
    #[serde(default, rename = "panelTabSessions")]
    tabs: Option<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tab {
    session_id: String,
    #[serde(default)]
    title: String,
}

fn unreadable(what: &str) -> AppError {
    AppError::NotFound(format!("Claude Code's record of its tabs ({what})"))
}

/// The tabs Claude Code remembers in the workspace state `state_db`, in the
/// order it keeps them, without duplicates. `Err` when the record cannot be
/// read (no such file, locked, another shape); an empty record is `Ok`.
pub fn remembered_tabs(state_db: &Path) -> AppResult<Vec<RememberedTab>> {
    if !state_db.is_absolute() || state_db.file_name().is_none_or(|n| n != STATE_DB) {
        return Err(AppError::invalid(
            "The state file must be an absolute path to a state.vscdb",
        ));
    }
    // A real file of this user, not a link that leads somewhere else.
    let meta = fs::symlink_metadata(state_db).map_err(|_| unreadable("no state file"))?;
    // SAFETY: getuid has no preconditions.
    if !meta.is_file() || meta.uid() != unsafe { libc::getuid() } {
        return Err(unreadable("not a file of this user"));
    }
    let conn = Connection::open_with_flags(
        state_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(BUSY)?;
    let value = conn
        .query_row("SELECT value FROM ItemTable WHERE key = ?1", [KEY], |row| {
            row.get::<_, Sql>(0)
        })
        .optional()?;
    // VS Code stores text; a blob is read the same way.
    let bytes = match value {
        Some(Sql::Text(text)) => text.into_bytes(),
        Some(Sql::Blob(bytes)) => bytes,
        _ => return Err(unreadable("no record")),
    };
    if bytes.len() > MAX_VALUE {
        return Err(unreadable("too large"));
    }
    let record: Record =
        serde_json::from_slice(&bytes).map_err(|_| unreadable("unexpected format"))?;
    let mut found: Vec<RememberedTab> = Vec::new();
    for value in record.tabs.unwrap_or_default().into_iter().take(MAX_TABS) {
        // One entry that does not fit is skipped, not the whole record.
        let Ok(tab) = serde_json::from_value::<Tab>(value) else {
            continue;
        };
        let Ok(session_id) = Uuid::parse_str(&tab.session_id) else {
            continue;
        };
        if found.iter().all(|t| t.session_id != session_id) {
            found.push(RememberedTab {
                session_id,
                title: tab.title,
            });
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const A: &str = "5b1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d10";
    const B: &str = "9c1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d11";

    /// A workspace state database like VS Code's, with synthetic content.
    fn state(dir: &Path, rows: &[(&str, Sql)]) -> std::path::PathBuf {
        let path = dir.join(STATE_DB);
        let conn = Connection::open(&path).unwrap();
        conn.execute(
            "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
            [],
        )
        .unwrap();
        for (key, value) in rows {
            conn.execute(
                "INSERT INTO ItemTable (key, value) VALUES (?1, ?2)",
                rusqlite::params![key, value],
            )
            .unwrap();
        }
        path
    }

    fn record(value: Value) -> Sql {
        Sql::Text(value.to_string())
    }

    #[test]
    fn reads_the_tabs_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let db = state(
            tmp.path(),
            &[
                ("workbench.view.extension.x.state", Sql::Text("{}".into())),
                (
                    KEY,
                    record(json!({
                        "lastActivationSessionId": "x",
                        "panelTabSessions": [
                            {"sessionId": A, "title": "Fix the build", "fullEditor": false},
                            {"sessionId": B, "title": "Claude Code", "inferred": true},
                            // Repeated, malformed and foreign entries are skipped.
                            {"sessionId": A, "title": "again"},
                            {"sessionId": "not-a-uuid", "title": "x"},
                            {"title": "no id"},
                            "text",
                            {"sessionId": A.to_uppercase(), "title": "upper"},
                        ],
                        "storedStartupConfig": {"commands": [1, 2, 3]},
                    })),
                ),
            ],
        );
        let tabs = remembered_tabs(&db).unwrap();
        assert_eq!(
            tabs,
            vec![
                RememberedTab {
                    session_id: Uuid::parse_str(A).unwrap(),
                    title: "Fix the build".into()
                },
                RememberedTab {
                    session_id: Uuid::parse_str(B).unwrap(),
                    title: "Claude Code".into()
                },
            ]
        );
    }

    #[test]
    fn reads_a_blob_and_an_empty_record() {
        let tmp = tempfile::tempdir().unwrap();
        let blob = state(
            tmp.path(),
            &[(
                KEY,
                Sql::Blob(
                    json!({"panelTabSessions": [{"sessionId": A, "title": "t"}]})
                        .to_string()
                        .into_bytes(),
                ),
            )],
        );
        assert_eq!(remembered_tabs(&blob).unwrap().len(), 1);

        for empty in [
            json!({}),
            json!({"panelTabSessions": null}),
            json!({"panelTabSessions": []}),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let db = state(dir.path(), &[(KEY, record(empty))]);
            assert!(remembered_tabs(&db).unwrap().is_empty());
        }
    }

    #[test]
    fn reports_what_it_cannot_read() {
        let tmp = tempfile::tempdir().unwrap();
        // No such file, and no record in it.
        assert!(matches!(
            remembered_tabs(&tmp.path().join(STATE_DB)),
            Err(AppError::NotFound(_))
        ));
        let none = state(tmp.path(), &[("other", Sql::Text("{}".into()))]);
        assert!(matches!(remembered_tabs(&none), Err(AppError::NotFound(_))));

        for (name, value) in [
            ("text", Sql::Text("not json".into())),
            ("array", record(json!([1, 2]))),
            ("tabs", record(json!({"panelTabSessions": "x"}))),
            ("integer", Sql::Integer(3)),
            ("null", Sql::Null),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let db = state(dir.path(), &[(KEY, value)]);
            assert!(remembered_tabs(&db).is_err(), "{name}");
        }

        // Not an SQLite database.
        let dir = tempfile::tempdir().unwrap();
        let junk = dir.path().join(STATE_DB);
        fs::write(&junk, "this is not a database, just text").unwrap();
        assert!(remembered_tabs(&junk).is_err());
    }

    #[test]
    fn reads_only_state_files_and_never_follows_links() {
        let tmp = tempfile::tempdir().unwrap();
        let db = state(
            tmp.path(),
            &[(KEY, record(json!({"panelTabSessions": [{"sessionId": A}]})))],
        );
        // Another name, or a relative path, is refused.
        let renamed = tmp.path().join("other.db");
        fs::copy(&db, &renamed).unwrap();
        assert!(matches!(
            remembered_tabs(&renamed),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            remembered_tabs(Path::new("state.vscdb")),
            Err(AppError::InvalidInput(_))
        ));
        // A link to a state file is not followed.
        let linked = tempfile::tempdir().unwrap();
        let link = linked.path().join(STATE_DB);
        std::os::unix::fs::symlink(&db, &link).unwrap();
        assert!(remembered_tabs(&link).is_err());
        assert_eq!(remembered_tabs(&db).unwrap().len(), 1);
        // A directory of that name is not a file.
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(STATE_DB)).unwrap();
        assert!(remembered_tabs(&dir.path().join(STATE_DB)).is_err());
    }

    #[test]
    fn leaves_the_database_as_it_was() {
        let tmp = tempfile::tempdir().unwrap();
        let db = state(
            tmp.path(),
            &[(KEY, record(json!({"panelTabSessions": [{"sessionId": A}]})))],
        );
        let before = fs::read(&db).unwrap();
        remembered_tabs(&db).unwrap();
        assert_eq!(fs::read(&db).unwrap(), before);
        // Nor does reading leave a journal or any other file next to it.
        let names: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, vec![STATE_DB.to_string()]);
    }
}
