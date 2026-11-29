//! Rules that keep one Claude account from being added twice.
//!
//! Emails are compared trimmed and case-insensitively. Who "has" an email:
//!
//! * the **root account**, Claude Code's own default (`~/.claude`), when it is
//!   signed in with it;
//! * a Claude Switch account whose stored verified email it is and that is
//!   still signed in (as far as we know);
//! * for names and labels typed by the user: any account's name or label.
//!
//! Nothing here touches the database or runs a program, so the rules are
//! tested directly. There is deliberately no database constraint: databases
//! from earlier versions already contain duplicates.

use crate::domain::{Account, AuthStatus};

/// How the root account is named in messages.
pub const ROOT_LABEL: &str = "Default (~/.claude)";

/// The comparison form of an email.
pub fn normalize(raw: &str) -> String {
    raw.trim().to_lowercase()
}

/// Names and labels are only checked against emails when they look like one.
pub fn looks_like_email(raw: &str) -> bool {
    raw.contains('@')
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Holder {
    /// A Claude Switch account.
    Account { id: String, name: String },
    /// Claude Code's default account (`~/.claude`).
    Root,
}

impl Holder {
    /// "<email> is already added as “Work”." (or the default account).
    pub fn already_added(&self, email: &str) -> String {
        match self {
            Holder::Account { name, .. } => format!("{email} is already added as “{name}”."),
            Holder::Root => {
                format!("{email} is already the default Claude Code account (~/.claude).")
            }
        }
    }

    /// Why a status refresh marked an account as a duplicate.
    pub fn same_account_detail(&self) -> String {
        match self {
            Holder::Account { name, .. } => format!("Same Claude account as “{name}”"),
            Holder::Root => format!("Same Claude account as {ROOT_LABEL}"),
        }
    }
}

fn account_holder(a: &Account) -> Holder {
    Holder::Account {
        id: a.id.clone(),
        name: a.name.clone(),
    }
}

/// Whether the account's stored verified email still counts as its own. A
/// signed-out or failed account keeps a stale email, which must not block
/// anyone.
fn holds_email(a: &Account) -> bool {
    a.verified_email.is_some()
        && !matches!(
            a.auth_status,
            AuthStatus::NotConfigured | AuthStatus::AuthRequired | AuthStatus::Failed
        )
}

/// Creation order, with the creation order of accounts made within the same
/// second (timestamps have one-second resolution) settled by the sort order
/// they were given when created.
fn created_key(a: &Account) -> (&str, i32, &str) {
    (&a.created_at, a.sort_order, &a.id)
}

fn same_email(a: Option<&str>, b: &str) -> bool {
    a.is_some_and(|a| !a.trim().is_empty() && normalize(a) == b)
}

/// Another party that already has `email`: the root account first, then the
/// earliest created account. Used when a sign-in completes.
pub fn holder_of(
    accounts: &[Account],
    exclude_id: &str,
    email: &str,
    root_email: Option<&str>,
) -> Option<Holder> {
    let email = normalize(email);
    if email.is_empty() {
        return None;
    }
    if same_email(root_email, &email) {
        return Some(Holder::Root);
    }
    accounts
        .iter()
        .filter(|a| a.id != exclude_id && holds_email(a))
        .filter(|a| same_email(a.verified_email.as_deref(), &email))
        .min_by(|a, b| created_key(a).cmp(&created_key(b)))
        .map(account_holder)
}

/// The party that has `account`'s email and came first, if there is one: the
/// root account, or an account created earlier. The later account is the
/// duplicate. Used when statuses are refreshed.
pub fn earlier_holder(
    accounts: &[Account],
    account: &Account,
    root_email: Option<&str>,
) -> Option<Holder> {
    let email = normalize(account.verified_email.as_deref()?);
    if email.is_empty() {
        return None;
    }
    if same_email(root_email, &email) {
        return Some(Holder::Root);
    }
    accounts
        .iter()
        .filter(|a| a.id != account.id && holds_email(a))
        .filter(|a| same_email(a.verified_email.as_deref(), &email))
        .filter(|a| created_key(a) < created_key(account))
        .min_by(|a, b| created_key(a).cmp(&created_key(b)))
        .map(account_holder)
}

/// Who already uses a name or label that looks like an email: another
/// account's verified email, label or name, or the root account's email.
/// `exclude_id` is the account being edited, if any.
pub fn holder_of_text(
    accounts: &[Account],
    exclude_id: Option<&str>,
    text: &str,
    root_email: Option<&str>,
) -> Option<Holder> {
    if !looks_like_email(text) {
        return None;
    }
    let text = normalize(text);
    if same_email(root_email, &text) {
        return Some(Holder::Root);
    }
    accounts
        .iter()
        .filter(|a| Some(a.id.as_str()) != exclude_id)
        .filter(|a| {
            same_email(a.verified_email.as_deref(), &text)
                || same_email(a.label.as_deref(), &text)
                || normalize(&a.name) == text
        })
        .min_by(|a, b| created_key(a).cmp(&created_key(b)))
        .map(account_holder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::AccountColor;

    fn account(id: &str, name: &str, created: &str, email: Option<&str>) -> Account {
        Account {
            id: id.into(),
            name: name.into(),
            label: None,
            verified_email: email.map(str::to_string),
            org_name: None,
            config_dir: format!("/p/{id}"),
            color: AccountColor::Blue,
            notes: None,
            sort_order: 0,
            created_at: created.into(),
            updated_at: created.into(),
            last_used_at: None,
            auth_status: if email.is_some() {
                AuthStatus::Authenticated
            } else {
                AuthStatus::NotConfigured
            },
            auth_method: None,
            auth_status_checked_at: None,
            auth_verified_at: None,
            auth_detail: None,
            running_sessions: 0,
        }
    }

    #[test]
    fn emails_compare_trimmed_and_case_insensitively() {
        assert_eq!(normalize("  Me@Work.EXAMPLE "), "me@work.example");
        assert!(looks_like_email("me@x"));
        assert!(!looks_like_email("Work"));
    }

    #[test]
    fn a_new_sign_in_conflicts_with_any_other_account_or_root() {
        let accounts = vec![
            account("a", "Work", "2026-01-01T00:00:00Z", Some("me@x.com")),
            account("b", "New", "2026-01-02T00:00:00Z", None),
        ];
        let found = holder_of(&accounts, "b", " ME@x.com ", None).unwrap();
        assert_eq!(
            found.already_added("me@x.com"),
            "me@x.com is already added as “Work”."
        );
        // The account itself is not its own duplicate.
        assert_eq!(holder_of(&accounts, "a", "me@x.com", None), None);
        // The root account wins.
        assert_eq!(
            holder_of(&accounts, "b", "me@x.com", Some("Me@X.com")),
            Some(Holder::Root)
        );
        assert_eq!(holder_of(&accounts, "b", "other@x.com", None), None);
    }

    #[test]
    fn signed_out_accounts_do_not_hold_their_stale_email() {
        let mut stale = account("a", "Old", "2026-01-01T00:00:00Z", Some("me@x.com"));
        stale.auth_status = AuthStatus::Failed;
        assert_eq!(holder_of(&[stale], "b", "me@x.com", None), None);
    }

    #[test]
    fn the_later_account_is_the_duplicate() {
        let first = account("a", "personal", "2026-01-01T00:00:00Z", Some("me@x.com"));
        let second = account("b", "work", "2026-02-01T00:00:00Z", Some("ME@x.com"));
        let accounts = vec![first.clone(), second.clone()];
        assert_eq!(earlier_holder(&accounts, &first, None), None);
        let holder = earlier_holder(&accounts, &second, None).unwrap();
        assert_eq!(
            holder.same_account_detail(),
            "Same Claude account as “personal”"
        );
        assert_eq!(
            earlier_holder(&accounts, &first, Some("me@x.com")),
            Some(Holder::Root)
        );
        assert_eq!(
            Holder::Root.same_account_detail(),
            "Same Claude account as Default (~/.claude)"
        );
    }

    #[test]
    fn accounts_created_in_the_same_second_are_ordered_by_sort_order() {
        let mut first = account("z", "first", "2026-01-01T00:00:00Z", Some("me@x.com"));
        first.sort_order = 0;
        let mut second = account("a", "second", "2026-01-01T00:00:00Z", Some("me@x.com"));
        second.sort_order = 1;
        let accounts = vec![first.clone(), second.clone()];
        assert_eq!(earlier_holder(&accounts, &first, None), None);
        assert!(earlier_holder(&accounts, &second, None).is_some());
    }

    #[test]
    fn typed_names_and_labels_are_checked_when_they_look_like_emails() {
        let mut labelled = account("a", "Work", "2026-01-01T00:00:00Z", Some("me@x.com"));
        labelled.label = Some("boss@x.com".into());
        let accounts = vec![
            labelled,
            account("b", "you@x.com", "2026-01-02T00:00:00Z", None),
        ];
        for text in ["ME@x.com", "Boss@X.com ", "YOU@x.com"] {
            assert!(
                holder_of_text(&accounts, None, text, None).is_some(),
                "{text}"
            );
        }
        assert_eq!(
            holder_of_text(&accounts, None, "root@x.com", Some("ROOT@x.com")),
            Some(Holder::Root)
        );
        // Not an email, or not taken, or the account's own value.
        assert_eq!(holder_of_text(&accounts, None, "Work", None), None);
        assert_eq!(holder_of_text(&accounts, None, "new@x.com", None), None);
        assert_eq!(holder_of_text(&accounts, Some("a"), "me@x.com", None), None);
    }
}
