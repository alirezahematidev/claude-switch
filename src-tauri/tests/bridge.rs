//! The editor extension's socket: only its own methods, only for the current
//! user, and only copies into signed-in accounts.

mod support;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use claude_switch_lib::editor_bridge::{BridgeUi, EditorBridge, PROTOCOL};
use serde_json::{json, Value};
use support::*;

const CONVERSATION: &str = "5b1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d10";

#[derive(Default)]
struct RecordingUi(Mutex<Vec<Option<String>>>);

impl BridgeUi for RecordingUi {
    fn show(&self, account_id: Option<String>) {
        self.0.lock().unwrap().push(account_id);
    }
}

/// Socket paths are limited to 104 bytes, so tests use a short folder.
fn socket_dir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("csb")
        .tempdir_in("/tmp")
        .unwrap()
}

fn start(app: &TestApp, dir: &Path) -> (EditorBridge, Arc<RecordingUi>) {
    let ui = Arc::new(RecordingUi::default());
    let bridge = EditorBridge::start(
        app.core.clone(),
        ui.clone(),
        dir.join("s.sock"),
        "9.9.9".into(),
    )
    .unwrap();
    (bridge, ui)
}

fn call(path: &Path, request: &str) -> Value {
    let mut stream = UnixStream::connect(path).unwrap();
    // The server may answer and close before reading an oversized request.
    let _ = writeln!(stream, "{request}");
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap()
}

fn method(path: &Path, method: &str, params: Value) -> Value {
    call(
        path,
        &json!({ "id": 7, "method": method, "params": params }).to_string(),
    )
}

fn error_kind(response: &Value) -> &str {
    response["error"]["kind"].as_str().unwrap_or("none")
}

#[test]
fn lists_accounts_and_hands_a_conversation_over() {
    let app = TestApp::new();
    let a = app.signed_in_account("Work");
    let b = app.signed_in_account("Personal");
    let project = app.project_dir("not-registered");
    let source = write_transcript(&app.profile_dir(&a), &project, CONVERSATION, "{}\n");
    let sockets = socket_dir();
    let (bridge, _) = start(&app, sockets.path());

    let status = method(bridge.path(), "status", json!({}));
    assert_eq!(status["id"], 7);
    assert_eq!(
        status["result"],
        json!({ "appVersion": "9.9.9", "protocol": PROTOCOL })
    );

    let accounts = method(bridge.path(), "accounts", json!({}));
    let list = accounts["result"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["name"], "Work");
    assert_eq!(list[0]["signedIn"], true);
    assert_eq!(list[0]["status"], "Signed in");
    assert_eq!(list[0]["detail"], "work@example.com");
    assert_eq!(
        list[0]["configDir"],
        app.profile_dir(&a).display().to_string()
    );

    // Any folder works, registered as a project or not.
    let dir = project.display().to_string();
    let conversations = method(bridge.path(), "conversations", json!({ "directory": dir }));
    assert_eq!(
        conversations["result"][0]["sessionId"], CONVERSATION,
        "{conversations}"
    );
    assert_eq!(conversations["result"][0]["accountId"], a.as_str());

    let handed = method(
        bridge.path(),
        "continue",
        json!({ "directory": dir, "sessionId": CONVERSATION, "fromAccountId": a, "toAccountId": b }),
    );
    assert_eq!(handed["result"], json!({ "copied": true }), "{handed}");
    let copy = app
        .profile_dir(&b)
        .join("projects")
        .join(claude_switch_lib::transcripts::folder_name(&project).unwrap())
        .join(format!("{CONVERSATION}.jsonl"));
    assert_eq!(fs::read_to_string(copy).unwrap(), "{}\n");
    assert_eq!(fs::read_to_string(source).unwrap(), "{}\n");

    let again = method(
        bridge.path(),
        "continue",
        json!({ "directory": dir, "sessionId": CONVERSATION, "fromAccountId": a, "toAccountId": b }),
    );
    assert_eq!(again["result"], json!({ "copied": false }));
    bridge.close();
}

#[test]
fn accounts_that_duplicate_another_are_not_signed_in() {
    let app = TestApp::new();
    let first = app.signed_in_account_as("Personal", "me@x.example");
    let second = app.signed_in_account_as("Work", "work@x.example");
    fs::write(app.profile_dir(&second).join("mock-email"), "Me@x.example").unwrap();
    app.core.refresh_auth_status(&second).unwrap();
    let sockets = socket_dir();
    let (bridge, _) = start(&app, sockets.path());

    let accounts = method(bridge.path(), "accounts", json!({}));
    let list = accounts["result"].as_array().unwrap();
    assert_eq!(list[0]["id"], first.as_str());
    assert_eq!(list[0]["signedIn"], true);
    assert_eq!(list[1]["id"], second.as_str());
    assert_eq!(list[1]["signedIn"], false, "{accounts}");
    assert_eq!(list[1]["status"], "Duplicate account");

    // Nothing is handed to it.
    let project = app.project_dir("site");
    write_transcript(&app.profile_dir(&first), &project, CONVERSATION, "{}\n");
    let handed = method(
        bridge.path(),
        "continue",
        json!({ "directory": project, "sessionId": CONVERSATION, "fromAccountId": first, "toAccountId": second }),
    );
    assert_eq!(error_kind(&handed), "authRequired");
    bridge.close();
}

#[test]
fn hands_conversations_to_and_from_the_default_account() {
    let app = TestApp::new();
    let a = app.signed_in_account("Work");
    let project = app.project_dir("site");
    let folder = claude_switch_lib::transcripts::folder_name(&project).unwrap();
    let in_default = app
        .root_dir()
        .join("projects")
        .join(&folder)
        .join(format!("{CONVERSATION}.jsonl"));
    let source = write_transcript(&app.profile_dir(&a), &project, CONVERSATION, "{\"a\":1}\n");
    let sockets = socket_dir();
    let (bridge, _) = start(&app, sockets.path());
    let dir = project.display().to_string();
    let hand = |from: Value, to: &str| {
        method(
            bridge.path(),
            "continue",
            json!({ "directory": dir, "sessionId": CONVERSATION, "fromAccountId": from, "toAccountId": to }),
        )
    };

    // Only into a default account that is signed in.
    fs::create_dir_all(app.root_dir()).unwrap();
    assert_eq!(error_kind(&hand(json!(a), "default")), "authRequired");
    assert!(!in_default.exists());

    app.sign_in_root("root@example.com");
    assert_eq!(
        hand(json!(a), "default")["result"],
        json!({ "copied": true })
    );
    assert_eq!(fs::read_to_string(&in_default).unwrap(), "{\"a\":1}\n");
    assert_eq!(
        hand(json!(a), "default")["result"],
        json!({ "copied": false })
    );
    assert_eq!(fs::read_to_string(&source).unwrap(), "{\"a\":1}\n");

    // And out of it, named or not (`null` has always meant `~/.claude`).
    let other = app.signed_in_account("Personal");
    for from in [json!("default"), Value::Null] {
        assert_eq!(
            hand(from, &other)["result"],
            json!({ "copied": true }),
            "from default to an account"
        );
        let copy = app
            .profile_dir(&other)
            .join("projects")
            .join(&folder)
            .join(format!("{CONVERSATION}.jsonl"));
        assert_eq!(fs::read_to_string(&copy).unwrap(), "{\"a\":1}\n");
        fs::remove_file(copy).unwrap();
    }

    // Not onto itself.
    assert_eq!(
        error_kind(&hand(json!("default"), "default")),
        "invalidInput"
    );
    assert_eq!(error_kind(&hand(Value::Null, "default")), "invalidInput");
    bridge.close();
}

#[test]
fn lists_the_conversations_a_process_started() {
    let app = TestApp::new();
    let a = app.signed_in_account("Work");
    let project = app.project_dir("site");
    // This test stands in for a Claude Code process its parent started.
    let me = std::process::id();
    let parent = std::os::unix::process::parent_id();
    let sessions = app.profile_dir(&a).join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    fs::write(
        sessions.join(format!("{me}.json")),
        json!({ "pid": me, "sessionId": CONVERSATION, "cwd": project, "kind": "interactive" })
            .to_string(),
    )
    .unwrap();
    let sockets = socket_dir();
    let (bridge, _) = start(&app, sockets.path());

    let open = method(bridge.path(), "open", json!({ "parentPid": parent }));
    assert_eq!(
        open["result"],
        json!([{ "sessionId": CONVERSATION, "accountId": a, "directory": project }]),
        "{open}"
    );
    let other = method(bridge.path(), "open", json!({ "parentPid": me }));
    assert_eq!(other["result"], json!([]));
    assert_eq!(
        error_kind(&method(bridge.path(), "open", json!({ "parentPid": 1 }))),
        "invalidInput"
    );
    assert_eq!(
        error_kind(&method(bridge.path(), "open", json!({}))),
        "invalidInput"
    );
    bridge.close();
}

#[test]
fn lists_the_tabs_claude_code_remembers() {
    let app = TestApp::new();
    let sockets = socket_dir();
    let (bridge, _) = start(&app, sockets.path());
    // A workspace state as VS Code writes it, with synthetic content.
    let workspace = tempfile::tempdir().unwrap();
    let state = workspace.path().join("state.vscdb");
    let conn = rusqlite::Connection::open(&state).unwrap();
    conn.execute(
        "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
        [],
    )
    .unwrap();
    let other = "9c1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d11";
    conn.execute(
        "INSERT INTO ItemTable (key, value) VALUES ('Anthropic.claude-code', ?1)",
        [json!({
            "panelTabSessions": [
                { "sessionId": CONVERSATION, "title": "Fix the build", "fullEditor": false },
                { "sessionId": other, "title": "Fix the build" },
            ],
            "unrelated": { "commands": [1, 2, 3] },
        })
        .to_string()],
    )
    .unwrap();
    drop(conn);

    let tabs = method(
        bridge.path(),
        "tabSessions",
        json!({ "stateDb": state.display().to_string() }),
    );
    assert_eq!(
        tabs["result"],
        json!([
            { "sessionId": CONVERSATION, "title": "Fix the build" },
            { "sessionId": other, "title": "Fix the build" },
        ]),
        "{tabs}"
    );

    // Anything else is refused, or reported as not readable.
    let kind =
        |params: Value| error_kind(&method(bridge.path(), "tabSessions", params)).to_string();
    assert_eq!(kind(json!({})), "invalidInput");
    assert_eq!(kind(json!({ "stateDb": "state.vscdb" })), "invalidInput");
    assert_eq!(
        kind(json!({ "stateDb": "/etc/passwd" })),
        "invalidInput",
        "only a state.vscdb is read"
    );
    assert_eq!(
        kind(json!({ "stateDb": state.display().to_string(), "extra": 1 })),
        "invalidInput"
    );
    assert_eq!(
        kind(
            json!({ "stateDb": workspace.path().join("missing/state.vscdb").display().to_string() })
        ),
        "notFound"
    );
    bridge.close();
}

#[test]
fn refuses_anything_else() {
    let app = TestApp::new();
    let a = app.signed_in_account("Work");
    let signed_out = app.account("New");
    let project = app.project_dir("site");
    write_transcript(&app.profile_dir(&a), &project, CONVERSATION, "{}\n");
    let sockets = socket_dir();
    let (bridge, ui) = start(&app, sockets.path());
    let path = bridge.path();
    let dir = project.display().to_string();

    assert_eq!(error_kind(&call(path, "not json")), "invalidInput");
    assert_eq!(
        error_kind(&method(path, "run", json!({ "cmd": "ls" }))),
        "invalidInput"
    );
    assert_eq!(
        error_kind(&method(
            path,
            "conversations",
            json!({ "directory": dir, "extra": 1 })
        )),
        "invalidInput"
    );
    assert_eq!(
        error_kind(&method(
            path,
            "conversations",
            json!({ "directory": "relative/path" })
        )),
        "invalidInput"
    );
    assert_eq!(
        error_kind(&method(
            path,
            "conversations",
            json!({ "directory": "/nonexistent/x" })
        )),
        "projectDirMissing"
    );
    // Claude Switch's own folders are off limits.
    let managed = app.paths.profiles_root.display().to_string();
    assert_eq!(
        error_kind(&method(
            path,
            "conversations",
            json!({ "directory": managed })
        )),
        "permissionDenied"
    );
    assert_eq!(
        error_kind(&method(path, "conversations", json!({ "directory": "/" }))),
        "permissionDenied"
    );

    // Never into an account that is not signed in, never with a bad ID.
    let to_signed_out = method(
        path,
        "continue",
        json!({ "directory": dir, "sessionId": CONVERSATION, "fromAccountId": a, "toAccountId": signed_out }),
    );
    assert_eq!(error_kind(&to_signed_out), "authRequired");
    assert!(!app.profile_dir(&signed_out).join("projects").exists());
    let bad_id = method(
        path,
        "continue",
        json!({ "directory": dir, "sessionId": "../../x", "fromAccountId": a, "toAccountId": a }),
    );
    assert_eq!(error_kind(&bad_id), "invalidInput");

    // Oversized requests are rejected without being parsed.
    let huge = format!(
        "{{\"method\":\"status\",\"pad\":\"{}\"}}",
        "x".repeat(70_000)
    );
    assert_eq!(error_kind(&call(path, &huge)), "invalidInput");

    assert_eq!(
        error_kind(&method(path, "show", json!({ "accountId": "nope" }))),
        "invalidInput"
    );
    assert!(method(path, "show", json!({ "accountId": a }))["error"].is_null());
    assert!(method(path, "show", json!({}))["error"].is_null());
    assert_eq!(*ui.0.lock().unwrap(), vec![Some(a), None]);
}

#[test]
fn the_socket_is_private_and_replaces_only_stale_sockets() {
    let app = TestApp::new();
    let sockets = socket_dir();
    let path: PathBuf = sockets.path().join("s.sock");

    // A stale socket from a crashed run is replaced.
    drop(UnixListener::bind(&path).unwrap());
    let (bridge, _) = start(&app, sockets.path());
    let meta = fs::symlink_metadata(&path).unwrap();
    assert!(meta.file_type().is_socket());
    assert_eq!(meta.permissions().mode() & 0o777, 0o600);

    // A live one is not.
    let second = EditorBridge::start(
        app.core.clone(),
        Arc::new(RecordingUi::default()),
        path.clone(),
        "x".into(),
    );
    assert!(second.is_err());
    assert_eq!(
        method(&path, "status", json!({}))["result"]["appVersion"],
        "9.9.9"
    );

    bridge.close();
    assert!(!path.exists());

    // Anything that is not a socket is left alone.
    fs::write(&path, "important").unwrap();
    assert!(EditorBridge::start(
        app.core.clone(),
        Arc::new(RecordingUi::default()),
        path.clone(),
        "x".into(),
    )
    .is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "important");
}
