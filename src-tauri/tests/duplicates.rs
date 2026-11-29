//! One Claude account is added once: sign-ins as an email another account
//! (or the default Claude Code account) has are undone, names and labels
//! cannot claim such an email, and duplicates that already exist are marked,
//! not signed out. Also the root ("Default") account's status.

mod support;

use std::fs;

use claude_switch_lib::core::CoreEvent;
use claude_switch_lib::domain::*;
use claude_switch_lib::editor_bridge::BridgeAccount;
use claude_switch_lib::error::ErrorKind;
use claude_switch_lib::login::LoginPhase;
use support::*;

fn login(app: &TestApp, account: &str) -> SessionInfo {
    app.core
        .start_login(StartLoginInput {
            account_id: account.into(),
            method: LoginMethod::Claudeai,
            email: None,
            cols: 100,
            rows: 30,
        })
        .unwrap()
}

fn account(app: &TestApp, id: &str) -> Account {
    app.core
        .list_accounts()
        .unwrap()
        .into_iter()
        .find(|a| a.id == id)
        .unwrap()
}

fn create(name: &str, label: Option<&str>) -> CreateAccountInput {
    CreateAccountInput {
        name: name.into(),
        color: AccountColor::Blue,
        label: label.map(str::to_string),
        notes: None,
    }
}

fn rename(id: &str, name: Option<&str>, label: Option<&str>) -> UpdateAccountInput {
    UpdateAccountInput {
        id: id.into(),
        name: name.map(str::to_string),
        color: None,
        label: label.map(str::to_string),
        notes: None,
    }
}

fn completed(app: &TestApp, id: &str) -> bool {
    app.bridge
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LoginCompleted { account } if account.id == id))
}

// ---------------------------------------------------------------------------
// The root account
// ---------------------------------------------------------------------------

#[test]
fn root_status_is_read_without_a_config_dir() {
    let app = TestApp::new();
    // The app's own environment names `~/.claude` explicitly (see the test
    // support); that must not reach the probe. Claude Code then reports not
    // logged in, even when the default account is signed in.
    let out = app.core.refresh_root_account().unwrap();
    assert_eq!(
        out,
        RootAccount {
            signed_in: false,
            email: None,
            org_name: None,
            auth_method: None,
            status: "Not signed in".into(),
        }
    );

    app.sign_in_root("Root@Example.com");
    let root = app.core.refresh_root_account().unwrap();
    assert!(root.signed_in, "{root:?}");
    assert_eq!(root.email.as_deref(), Some("Root@Example.com"));
    assert_eq!(root.org_name.as_deref(), Some("Example"));
    assert_eq!(root.auth_method.as_deref(), Some("claude.ai"));
    assert_eq!(root.status, "Signed in");
}

#[test]
fn root_status_is_cached_briefly() {
    let app = TestApp::new();
    app.sign_in_root("root@example.com");
    assert!(app.core.root_account().unwrap().signed_in);
    app.sign_out_root();
    assert!(
        app.core.root_account().unwrap().signed_in,
        "reused instead of running Claude Code again"
    );
    assert!(!app.core.refresh_root_account().unwrap().signed_in);
    assert!(!app.core.root_account().unwrap().signed_in);
}

#[test]
fn root_status_needs_claude_code() {
    let app = TestApp::new();
    fs::remove_file(&app.mock).unwrap();
    assert!(app.core.refresh_root_account().is_err());
}

// ---------------------------------------------------------------------------
// Signing in
// ---------------------------------------------------------------------------

#[test]
fn signing_in_as_an_email_another_account_has_is_undone() {
    let app = TestApp::new();
    let work = app.signed_in_account_as("Work", "me@work.example");
    let second = app.account("Second");
    fs::write(
        app.profile_dir(&second).join("mock-login-email"),
        " Me@Work.EXAMPLE ",
    )
    .unwrap();

    let session = login(&app, &second);
    wait_until("the sign-in is refused", || {
        account(&app, &second).auth_status == AuthStatus::Failed
    });

    // The sign-in ends as failed, with the reason where the UI looks for it.
    let message = "Me@Work.EXAMPLE is already added as “Work”. Sign in with a different account.";
    let progress = app.core.login_progress(&session.id).unwrap();
    assert_eq!(progress.phase, LoginPhase::Failed);
    assert_eq!(progress.message.as_deref(), Some(message));
    assert!(app
        .bridge
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LoginProgress(p)
            if p.phase == LoginPhase::Failed && p.message.as_deref() == Some(message))));

    // The profile was signed out again, and the email was not kept.
    assert!(!app.profile_dir(&second).join("mock-auth").exists());
    let refused = account(&app, &second);
    assert_eq!(refused.auth_status, AuthStatus::Failed);
    assert_eq!(refused.auth_detail.as_deref(), Some(message));
    assert_eq!(refused.verified_email, None);
    assert!(refused.auth_verified_at.is_none());
    assert!(!completed(&app, &second));
    assert_eq!(
        app.core.refresh_auth_status(&second).unwrap().auth_status,
        AuthStatus::NotConfigured
    );
    // The account that had the email is untouched.
    assert_eq!(account(&app, &work).auth_status, AuthStatus::Authenticated);
    assert!(app.profile_dir(&work).join("mock-auth").exists());
}

#[test]
fn signing_in_as_the_default_account_is_undone() {
    let app = TestApp::new();
    app.sign_in_root("Me@Example.com");
    let id = app.account("Work");
    fs::write(
        app.profile_dir(&id).join("mock-login-email"),
        "me@example.com",
    )
    .unwrap();

    let session = login(&app, &id);
    wait_until("the sign-in is refused", || {
        account(&app, &id).auth_status == AuthStatus::Failed
    });
    let progress = app.core.login_progress(&session.id).unwrap();
    assert_eq!(progress.phase, LoginPhase::Failed);
    assert_eq!(
        progress.message.as_deref(),
        Some(
            "me@example.com is already the default Claude Code account (~/.claude). Sign in with a different account."
        )
    );
    assert!(!app.profile_dir(&id).join("mock-auth").exists());
    assert_eq!(account(&app, &id).verified_email, None);
    assert!(!completed(&app, &id));
    // The default account is not touched by signing a profile out.
    assert!(app.root_dir().join("mock-auth").exists());
}

#[test]
fn an_account_may_sign_in_again_as_itself() {
    let app = TestApp::new();
    let id = app.signed_in_account_as("Work", "me@work.example");
    fs::write(
        app.profile_dir(&id).join("mock-login-email"),
        "ME@work.example",
    )
    .unwrap();
    login(&app, &id);
    wait_until("the account signs in again", || completed(&app, &id));
    let work = account(&app, &id);
    assert_eq!(work.auth_status, AuthStatus::Authenticated);
    assert_eq!(work.verified_email.as_deref(), Some("ME@work.example"));
}

#[test]
fn a_different_email_signs_in_normally() {
    let app = TestApp::new();
    app.signed_in_account_as("Work", "me@work.example");
    app.sign_in_root("root@example.com");
    let id = app.account("Personal");
    fs::write(
        app.profile_dir(&id).join("mock-login-email"),
        "me@home.example",
    )
    .unwrap();
    login(&app, &id);
    wait_until("signed in", || completed(&app, &id));
    assert_eq!(account(&app, &id).auth_status, AuthStatus::Authenticated);
}

// ---------------------------------------------------------------------------
// Names and labels
// ---------------------------------------------------------------------------

#[test]
fn names_and_labels_cannot_claim_an_email_that_is_taken() {
    let app = TestApp::new();
    let work = app.signed_in_account_as("Work", "me@work.example");
    let other = app.account("you@home.example");
    app.core
        .update_account(rename(&other, None, Some("boss@home.example")))
        .unwrap();
    app.sign_in_root("root@example.com");
    app.core.refresh_root_account().unwrap();
    let before = app.core.list_accounts().unwrap().len();

    let duplicate = |input: CreateAccountInput| {
        let err = app.core.create_account(input).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::DuplicateEmail, "{err}");
        err.to_string()
    };
    // Verified email, label and name of another account, and the default
    // account's email; compared trimmed and ignoring case.
    assert_eq!(
        duplicate(create("  ME@work.EXAMPLE ", None)),
        "ME@work.EXAMPLE is already added as “Work”."
    );
    assert_eq!(
        duplicate(create("New", Some("me@Work.example"))),
        "me@Work.example is already added as “Work”."
    );
    assert_eq!(
        duplicate(create("New", Some("BOSS@home.example"))),
        "BOSS@home.example is already added as “you@home.example”."
    );
    assert_eq!(
        duplicate(create("YOU@home.example", None)),
        "YOU@home.example is already added as “you@home.example”."
    );
    assert_eq!(
        duplicate(create("New", Some("Root@Example.com"))),
        "Root@Example.com is already the default Claude Code account (~/.claude)."
    );
    // Nothing was created, not even a profile folder.
    assert_eq!(app.core.list_accounts().unwrap().len(), before);
    assert_eq!(
        fs::read_dir(&app.paths.profiles_root).unwrap().count(),
        before
    );

    // Names that are not emails may repeat, and unused emails are fine.
    app.core.create_account(create("Work", None)).unwrap();
    app.core
        .create_account(create("Fresh", Some("fresh@example.com")))
        .unwrap();

    // The same rules apply to edits.
    for (name, label) in [
        (Some("me@work.example"), None),
        (None, Some("ME@WORK.EXAMPLE")),
        (None, Some("root@example.com")),
    ] {
        let err = app
            .core
            .update_account(rename(&other, name, label))
            .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::DuplicateEmail, "{err}");
    }
    assert_eq!(
        app.core
            .update_account(rename(&other, None, Some("boss@home.example")))
            .unwrap()
            .label
            .as_deref(),
        Some("boss@home.example"),
        "keeping its own label is not a duplicate"
    );
    // An account's own verified email is not taken from it.
    let renamed = app
        .core
        .update_account(rename(&work, Some("Work again"), Some("me@work.example")))
        .unwrap();
    assert_eq!(renamed.label.as_deref(), Some("me@work.example"));
    // Clearing a label is always fine.
    assert_eq!(
        app.core
            .update_account(rename(&work, None, Some("")))
            .unwrap()
            .label,
        None
    );
}

// ---------------------------------------------------------------------------
// Duplicates that already exist
// ---------------------------------------------------------------------------

#[test]
fn the_account_created_later_is_marked_as_a_duplicate() {
    let app = TestApp::new();
    let personal = app.signed_in_account_as("personal", "me@x.example");
    let work = app.signed_in_account_as("work", "work@x.example");
    assert_eq!(account(&app, &work).auth_status, AuthStatus::Authenticated);

    // The profile is signed in again, as an email the first one has.
    let dir = app.profile_dir(&work);
    fs::write(dir.join("mock-email"), "ME@x.example").unwrap();
    let marked = app.core.refresh_auth_status(&work).unwrap();
    assert_eq!(marked.auth_status, AuthStatus::Duplicate);
    assert_eq!(
        marked.auth_detail.as_deref(),
        Some("Same Claude account as “personal”")
    );
    assert_eq!(marked.verified_email.as_deref(), Some("ME@x.example"));
    // Nothing was signed out.
    assert!(dir.join("mock-auth").exists());

    // The earlier one stays signed in, however often it is checked.
    let first = app.core.refresh_auth_status(&personal).unwrap();
    assert_eq!(first.auth_status, AuthStatus::Authenticated);
    assert_eq!(first.auth_detail, None);
    assert_eq!(account(&app, &work).auth_status, AuthStatus::Duplicate);

    // The editor extension sees it as not signed in, and says why.
    let listed = BridgeAccount::from(&account(&app, &work));
    assert!(!listed.signed_in);
    assert_eq!(listed.status, "Duplicate account");
    assert!(BridgeAccount::from(&account(&app, &personal)).signed_in);

    // Nothing can be continued with it.
    let project = app.project_dir("site");
    let err = app
        .core
        .hand_over(&project, CONVERSATION, Some(&personal), &work)
        .unwrap_err();
    assert_eq!(err.kind(), ErrorKind::AuthRequired);

    // Once the first one is signed out, the other is no longer a duplicate.
    fs::remove_file(app.profile_dir(&personal).join("mock-auth")).unwrap();
    app.core.refresh_auth_status(&personal).unwrap();
    let freed = account(&app, &work);
    assert_eq!(freed.auth_status, AuthStatus::Authenticated);
    assert_eq!(freed.auth_detail, None);
}

const CONVERSATION: &str = "5b1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d10";

#[test]
fn checking_the_earlier_account_catches_a_later_duplicate() {
    let app = TestApp::new();
    let first = app.signed_in_account_as("first", "me@x.example");
    let second = app.signed_in_account_as("second", "second@x.example");
    // Re-signed in elsewhere; nobody has checked the second account since.
    fs::write(app.profile_dir(&second).join("mock-email"), "me@x.example").unwrap();
    app.core.refresh_auth_status(&second).unwrap();
    assert_eq!(account(&app, &second).auth_status, AuthStatus::Duplicate);
    assert_eq!(account(&app, &first).auth_status, AuthStatus::Authenticated);
}

#[test]
fn an_account_with_the_default_accounts_email_is_a_duplicate() {
    let app = TestApp::new();
    let id = app.signed_in_account_as("work", "me@x.example");
    app.sign_in_root("ME@x.example");
    app.core.refresh_root_account().unwrap();
    let marked = app.core.refresh_auth_status(&id).unwrap();
    assert_eq!(marked.auth_status, AuthStatus::Duplicate);
    assert_eq!(
        marked.auth_detail.as_deref(),
        Some("Same Claude account as Default (~/.claude)")
    );
    assert!(app.profile_dir(&id).join("mock-auth").exists());

    // The default account signs out: it is a normal account again.
    app.sign_out_root();
    app.core.refresh_root_account().unwrap();
    let freed = app.core.refresh_auth_status(&id).unwrap();
    assert_eq!(freed.auth_status, AuthStatus::Authenticated);
    assert_eq!(freed.auth_detail, None);
}

#[test]
fn accounts_that_are_not_signed_in_do_not_count() {
    let app = TestApp::new();
    let first = app.signed_in_account_as("first", "me@x.example");
    let second = app.signed_in_account_as("second", "second@x.example");
    // The first signs out; its email is gone from the record.
    fs::remove_file(app.profile_dir(&first).join("mock-auth")).unwrap();
    app.core.refresh_auth_status(&first).unwrap();
    fs::write(app.profile_dir(&second).join("mock-email"), "me@x.example").unwrap();
    assert_eq!(
        app.core.refresh_auth_status(&second).unwrap().auth_status,
        AuthStatus::Authenticated
    );
}
