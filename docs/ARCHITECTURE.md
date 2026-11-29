# Architecture

## Layers

```
React UI (src/features/*)                       presentation
  └─ src/lib/ipc.ts, queries.ts, store/ui.ts    typed services, cache, UI state
       │  invoke / Channel / events (Tauri IPC)
src-tauri/src/commands.rs                       IPC adapters (validated, no logic)
src-tauri/src/desktop.rs                        menus, tray, window/quit lifecycle,
                                                shortcuts, login item, notifications
src-tauri/core/src/core.rs (AppCore)            application services and invariants
  ├─ store.rs + db.rs                           SQLite repositories and migrations
  ├─ pty.rs (PtyManager)                        PTYs, process groups, output buffers
  ├─ cli.rs                                     Claude Code discovery and CLI calls
  ├─ login.rs                                   follows `claude auth login` output
  ├─ editors.rs                                 VS Code-family editor detection
  ├─ env.rs                                     child environment construction
  └─ paths.rs                                   managed directories, path safety
```

The Rust code is a Cargo workspace rooted at `src-tauri/`:

| Crate | Path | |
| --- | --- | --- |
| `claude-switch-core` | `src-tauri/core` | Everything above `commands`: no UI dependency |
| `claude-switch` | `src-tauri` | The Tauri app: `commands`, `desktop`; re-exports the core's modules |
| `claude-switch-helper` | `src-tauri/helper` | The VS Code extension's helper: the core over stdin/stdout |

`AppCore` has no Tauri dependency. UI side effects go through the `UiBridge`
trait (implemented by `desktop::TauriBridge`), so the core is driven directly
by integration tests with a recording bridge and a mock `claude` executable.

Domain types are defined once in Rust and exported to TypeScript with ts-rs
(`src/bindings`, regenerate with `pnpm bindings`).

## Persistence

One authoritative store: SQLite at
`~/Library/Application Support/ClaudeSwitch/claude-switch.sqlite` (mode 0600,
WAL, foreign keys on). Migrations are ordered SQL in `db.rs`, tracked by
`PRAGMA user_version`. A database from a newer app version is refused rather
than modified, and an integrity check runs at open.

| Table | Purpose |
| --- | --- |
| `accounts` | name, label, verified email/org (from the CLI), `config_dir` (UNIQUE), color, notes, order, timestamps, last observed auth status/method/detail and check times |
| `projects` | name, canonical `directory` (UNIQUE), favorite, default account (FK, SET NULL), timestamps |
| `sessions` | account (FK, CASCADE), project (FK, SET NULL), kind, title, cwd, pid, status (CHECK), start/end, exit code/signal, error |
| `settings` | one JSON document; unknown fields ignored, missing fields defaulted |

Session history keeps the newest 2,000 rows. Terminal output is never
persisted.

## Sessions and PTYs

```
start_session ─► AppCore::launch
   1. validate IDs, profile dir (exact managed path), project dir
   2. build environment (env.rs), choose program (claude | login shell | auth login)
   3. INSERT session (starting) + touch last-used, in one transaction
   4. PtyManager::spawn (portable-pty; child is a session/process-group leader)
   5. UPDATE → running (pid)        exit thread ─► handle_exit ─► exited + status probe
```

- **Output:** a reader thread pushes bytes into a 512 KiB ring buffer and the
  attached sink. `attach_session(id, Channel)` replays the buffer, then streams
  raw bytes (an `ArrayBuffer` in JS) to xterm.js. Re-attaching after a webview
  reload therefore works.
- **Input/resize:** `write_session` (text, or byte-valued text for xterm's binary
  events) and `resize_session`.
- **Stop:** SIGHUP to the process group, then SIGTERM, then SIGKILL, waiting
  1.5 s between steps. After the child exits, the group gets a final SIGHUP so
  tools it spawned do not linger.
- **State machine:** `starting → running → stopping → exited`, `starting → failed`,
  and any active state `→ interrupted` (rows left over from a previous run).
  Enforced in `store::transition_session`.
- **Restart** creates a new session with the same account, project and kind; the
  UI swaps the tab in place.

## Authentication flow

`start_login` runs `claude auth login …` in a PTY with the account's
environment. The PTY's output tap feeds `login::LoginParser`, which extracts
the sign-in URL (OSC 8 hyperlink or plain https link), notices the
`Paste code here if prompted` prompt, and recognizes `Login successful` /
`Login failed: …`. Each change is emitted as a `login-progress` event, and
`get_login_progress` returns the current state.

The UI renders this as a sign-in screen (no terminal tab): **Open Sign-In
Page**, **Copy Link**, and a code field. `submit_login_code` writes the code
to that PTY only; it is rejected for any other session, for finished
sign-ins, and for codes containing whitespace or control characters. The raw
output stays available behind *Claude Code output* and opens automatically
when nothing recognizable appears.

When the process exits, `handle_exit` runs `claude auth status --json`,
interprets it (`cli::interpret`), records the observation (using the parser's
failure message when there is one), and emits `LoginCompleted` on success.
Cancelled or failed sign-ins leave the profile in place and mark the account
*failed*.

### One Claude account, added once

Emails are compared trimmed and case-insensitively (`duplicates.rs`). No
database constraint enforces it (earlier versions' databases already hold
duplicates); the core does:

- **Sign-in.** When `claude auth login` ends and the stored login is verified,
  an email that another account (signed in, as far as known) or the root
  account already has is refused: the profile is signed out again with
  `claude auth logout`, the email is not stored, and the sign-in ends as
  `failed` with the reason in `LoginProgress.message` (`<email> is already
  added as “Work”. Sign in with a different account.`, or `… is already the
  default Claude Code account (~/.claude). Sign in with a different account.`).
- **Names and labels.** `create_account` / `update_account` reject a name or
  label containing `@` that equals (normalized) another account's verified
  email, label or name, or the root account's email, with `duplicateEmail`.
- **Existing duplicates.** After every status check the accounts that share an
  email are reconciled: the one created later gets `AuthStatus::Duplicate`
  (`Same Claude account as “personal”`, or `… as Default (~/.claude)`), the
  earlier one stays `authenticated`. Nothing is signed out. A duplicate is
  not offered for switching or handoff (the editor bridge lists it with
  `signedIn: false`, status `Duplicate account`), and goes back to
  `authenticated` when the other account no longer has the email.

### The root ("Default") account

What `claude` uses with no `CLAUDE_CONFIG_DIR`: `~/.claude`, `~/.claude.json`
and the Keychain item without a hash suffix. `AppCore::root_account()` runs
`claude auth status --json` with the variable removed from the child's
environment (setting it to `~/.claude` is not equivalent: Claude Code then
reports not logged in) and caches the answer for 10 s
(`refresh_root_account()` asks again). The helper method `rootAccount` returns
it as `RootAccount { signedIn, email, orgName, authMethod, status }`. Its
email takes part in the duplicate checks above. The editor bridge's
`continue` accepts `"default"` as `fromAccountId` or `toAccountId` (the
latter only while the root account is signed in); `null` as the source has
always meant `~/.claude`.

## Opening a project in an editor

`open_in_editor` launches the `code`/`cursor`/`windsurf` launcher found inside a
known application bundle (`/Applications` or `~/Applications`), with
`--new-window <project>` and the account's sanitized environment, including
`CLAUDE_CONFIG_DIR`. New windows of a running editor inherit the launcher's
environment, so the Claude Code extension and terminals use the account. The
editor ID must be one of the detected editors; the UI cannot choose a program.

## Continuing a conversation in another account

`transcripts.rs` finds conversations by file metadata only:
`<profile>/projects/<folder>/<session-id>.jsonl`, where `<folder>` is the
working directory with every non-alphanumeric UTF-16 unit replaced by `-`
(long names end in a hash and are matched by their unambiguous 200-character
prefix). `list_conversations` scans each registered project in every verified
profile and in `~/.claude` (read only), and lists each session once, from its
newest copy.

`continue_conversation` validates both accounts (the target must be signed
in), copies the transcript byte for byte through a temporary file and a
rename (an existing copy is replaced only if its conversation entries, the
lines with a top-level `uuid`, are the first entries of the source's; the same
entries leave it as it is whatever metadata lines differ; anything else is a
conflict), adds the session's subagent folder and
`file-history/<id>` best effort, then either:
- starts a session with `claude --resume <id> [message]` (the message is
  validated not to look like a flag, and is not repeated on restart), or
- writes the editor's user `settings.json` through `editor_settings.rs`
  (JSONC concrete syntax tree, only the `CLAUDE_CONFIG_DIR` entry of
  `claudeCode.environmentVariables`, backup in
  `ClaudeSwitch/backups/editor-settings`, atomic rename, re-read check), runs
  the editor's launcher on the folder, and sends
  `<scheme>://anthropic.claude-code/open?session=<id>&prompt=<message>` with
  `/usr/bin/open -a <editor app>`.

`open_in_editor` keeps an editor-wide account (set by Claude Switch) in step
with the chosen account, and refuses when the user set `CLAUDE_CONFIG_DIR`
there themselves, since it would silently override the account. (The VS Code
extension, when installed, adopts such an entry as the account every window
follows and removes it from the setting, so it does not stay a machine-wide
override.)

Claude sessions feed their output through `usage_limit.rs`. On Claude Code's
usage-limit wording it sets `SessionInfo.usageLimitReached` (memory only) and
emits `session-updated`; the terminal shows a banner offering the handoff.

## Editor extension and its helper

`vscode-extension/` is a VS Code extension (`extensionKind: ui`, no runtime
dependencies) that works with or without the app, centred on choosing the
account Claude Code's extension uses, for every window or per project. It adds a status bar item and a `claudeSwitch.switchAccount` button in
`editor/title` (next to Claude Code's) and the Claude Code sidebar's
`view/title`, an Accounts view in the activity bar (the built-in **Default
(~/.claude)** first, then the accounts; click one to switch), and Claude
terminals per account.

A switch is one step (`switcher.ts`): the conversations open in this window
on another account (from Claude Code's session registry, `open`), and those
Claude Code remembers for restored tabs nobody has shown yet (`tabSessions`;
they have no process), are copied to the new account, the window's account is
changed (below), the tabs with a process close, and, once their processes have
exited, their conversations are copied again (a process writes its last lines
as it exits) and reopened with the new account. Restored tabs without a
process stay open: they start with the new account when clicked. The window
reloads when the Claude sidebar holds a conversation (asking first only if
Claude Switch terminals would close). A conversation the new account already
continued separately does not stop the switch: the user may skip it (it stays
with its account, tab and all) or cancel; and when a tab's conversation cannot
be told, it asks before closing it. Every decision goes to the *Claude Switch*
output channel. Confirmation is a status bar message.

### Which account a window uses

Claude Code's extension builds the environment of every `claude` process it
starts (one per Claude tab, one for its sidebar) when that process starts:
the extension host's `process.env`, then its machine-scoped
`claudeCode.environmentVariables` setting, where a `CLAUDE_CONFIG_DIR` entry
wins. That setting applies to every window and cannot be set per workspace, so
the extension does not write it. Each window has its own extension host,
shared by all the window's extensions, so each window sets `process.env.CLAUDE_CONFIG_DIR`
there (`window-account.ts`; `delete`d for the default account) and, through the
extension's `environmentVariableCollection`, for the window's new integrated
terminals. The account of a window is, in this order (`effective.ts`):

1. **The project's.** `env.CLAUDE_SWITCH_ACCOUNT` in the workspace folder's
   `.claude/settings.local.json`, else `.claude/settings.json`: an account's
   email (case-insensitive), its id, or `default`. It lives in `env` so the
   file stays valid for Claude Code, which ignores it (Claude Code does not use
   `env.CLAUDE_CONFIG_DIR` of project settings for authentication, so it cannot
   do this itself). Only `settings.local.json` is written, atomically, keeping
   every other key, the indentation and the final newline; a file with
   comments is refused, not rewritten (`binding.ts`, `project-binding.ts`). Both
   files are watched, so hand edits apply. In a multi-root workspace, the
   folder of the active editor decides. A name that is unknown, signed out or a
   duplicate is reported and the next source applies.
2. **The global selection**, `~/.claude-switch/editor-selection.json`
   (`{"accountId": "<id>" | "default" | null}`, written atomically). Every
   window watches the folder, so a switch in one window reaches the rest.
3. **The window's own**: the `CLAUDE_CONFIG_DIR` it was opened with
   (captured at activation), or none.

`null` is "each window's own account". An account id resolves to its profile
folder from the accounts the helper reported (cached in the extension's global
state so the environment is set before the helper answers; the folder is
`profiles/<id>` by convention otherwise). A `CLAUDE_CONFIG_DIR` entry another
extension version or the app writes into `claudeCode.environmentVariables` is
adopted as the global selection (a managed profile maps to its account,
`~/.claude` to `default`) and removed from the setting, leaving other entries;
an entry for any other folder is the user's own and stays (it overrides Claude
Switch, and the extension says so). The extension activates on
`onStartupFinished`, Claude Code's panel and sidebar views, and workspaces with
a `.claude/settings*.json`, and applies the account synchronously, before
anything awaits; if a Claude process still started with another account, the
status bar turns yellow and offers to move its conversations or reload.

**The default account** is `claude` with no `CLAUDE_CONFIG_DIR` (see
*The root account* above). It is selected as `"default"`: the variable is
deleted in the window (an empty value would make Claude Code use the current
folder, and `~/.claude` set explicitly is another Keychain entry). Its sign-in
and terminals run `/usr/bin/env -u CLAUDE_CONFIG_DIR <claude> …` in a VS Code
terminal, so the window's own variable never reaches them. It cannot be
renamed or removed, and its email comes from the helper's `rootAccount`.
`continue` accepts it as source and target, so a switch to or from it moves
open conversations like any other. The extension spawns the helper without
`CLAUDE_CONFIG_DIR`, which would otherwise be this window's.

Each window's extension host starts `bin/claude-switch-helper`
(`src-tauri/helper`), the core with no UI, and speaks to it over stdin and
stdout, one JSON message per line: requests `{id, method, params}`, responses
`{id, result}` or `{id, error: {kind, message}}`, and events `{event, data}`
(`changed`, `sessionUpdated`, `sessionFinished`, `loginProgress`,
`loginCompleted`, `output` with base64 terminal bytes, `show`). Its methods
mirror the app's IPC commands (`listAccounts`, `createAccount`, `startLogin`,
`submitLoginCode`, `startSession`, `attachSession`, `writeSession`,
`continueConversation`, `openInEditor`, …), plus the editor bridge's methods
below, answered by the same `editor_bridge::respond`. There is no generic
"run" or "read file" method. Closing stdin (the window is gone) stops the
sessions it started.

A Claude session is a `Pseudoterminal` whose output and input go through the
helper's PTY, so the usage-limit detector and the sign-in parser work as in
the app. Sign-in is a notification with **Open Sign-In Page**, **Copy Link**
and **Enter Code**, fed by `loginProgress` events.

**Sharing the database.** The app and any number of helpers (one per VS Code
window) open the same SQLite database (WAL, 5 s busy timeout). Each process
keeps its own sessions; at startup a session left `running` is marked
`interrupted` only if its process is gone, so one process never interrupts
another's. Each process notices the others' commits through `PRAGMA
data_version` (`AppCore::sync_external_changes`, called when the app's window
or a VS Code window gains focus), reloads its settings and announces the
change. The helper logs to `claude-switch-helper.log` and skips the
sign-in checks the app runs at startup.

### The app's socket

The app also answers the editor bridge (`editor_bridge.rs`) on a Unix socket at
`~/.claude-switch/claude-switch.sock` (0600 in the 0700 managed folder, peer
uid checked with `getpeereid`), one JSON request per connection, ≤ 64 KB, 10 s
timeouts. Methods: `status` (app and protocol version), `accounts`,
`conversations {directory}`, `open {parentPid}` (conversations open in the
Claude Code processes that process started, from Claude Code's session
registry, with their account and folder; `accountId` is `null` for
`~/.claude`), `tabSessions {stateDb}` (the conversations and titles Claude
Code remembers for its tabs: one value of a VS Code workspace `state.vscdb`,
opened read-only; only a file of that name, of the current user, not a link),
`continue {directory, sessionId, fromAccountId?, toAccountId}`
(the same copy as the app's handoff, into a signed-in account only; either ID
may be `default` for `~/.claude`) and `show {accountId?}` (brings the window
forward). `accounts` lists duplicates too, with `signedIn: false` and the
status `Duplicate account`; the helper also answers `rootAccount`.
The directory is canonicalized and must be an existing folder outside the
app's own; it only selects which conversation folder to read. Protocol types
are generated with ts-rs into `vscode-extension/src/bindings`.

Extensions up to 0.1.2 used it; the current extension asks its helper the
same methods. Either way, the extension does the editor side itself: it
sets the window's account as described above (it no longer writes
`claudeCode.environmentVariables`), closes the active Claude tab when
continuing the latest conversation in it (the Claude Code extension would
otherwise just focus the tab with the old account), and opens
`<uriScheme>://anthropic.claude-code/open?session=…&prompt=…` in the window.
The Claude sidebar cannot be closed, and the link only shows a conversation
the sidebar holds there, with its old process. The extension finds it with
`open {parentPid: <its extension host>}` (Claude Code starts its processes
from the same extension host), copies what is open to the new account and
reloads the window, after which Claude Code resumes each tab's and the
sidebar's conversation with the new account.

The app installs the extension with the editor's own `--install-extension
<vsix> --force`; release builds bundle the `.vsix` as a resource
(`tauri.release.json`), debug builds use the one in the repository.

## Frontend

- Server state: TanStack Query with `staleTime: Infinity`. Backend events drive
  invalidation (`state-changed`) and live session updates (`session-updated`);
  nothing polls.
- UI state (view, tabs, dialogs): a small zustand store.
- Terminals stay mounted while hidden, so switching views never loses state.
- Native menu items and the global shortcut arrive as `menu-action` events and
  are handled in `useMenuActions` and the terminal workspace.
- No native form controls or browser tooltips: selects, checkboxes, number
  fields, radio cards, switches, disclosures and tooltips are custom (Radix
  based) components in `src/components/ui`. `Form` submits on Return from any
  field or custom control and moves focus into each new dialog step.
- Quit confirmation (`confirm-quit`) and menu-bar errors (`notice`) are
  in-app dialogs and toasts, not native alerts.

## Lifecycle

| Event | Behavior |
| --- | --- |
| Window close | Hide; sessions continue (default) or quit, per setting |
| ⌘Q, Dock *Quit*, tray *Quit* | Confirm when sessions run, stop all, exit |
| App relaunch | Sessions from a previous run are marked *interrupted* |
| Second launch | Focuses the existing instance |
| Launch at login | Starts hidden (menu bar only), off by default |

## Dependencies

Rust: tauri 2 (+ dialog, opener, notification, global-shortcut, autostart,
single-instance), portable-pty, rusqlite (bundled SQLite), serde, thiserror,
uuid, time, log, libc, ts-rs, jsonc-parser (editing editor settings with
comments intact).
Frontend: React 19, TanStack Query, zustand, Radix primitives, Tailwind 4,
xterm.js 6 (fit, unicode11, web-links, webgl addons), lucide-react, sonner.
