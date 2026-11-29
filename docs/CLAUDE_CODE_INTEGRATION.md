# Claude Code integration

What Claude Switch relies on, how it was verified, and where isolation ends.
Verified on 2026-10-24 with Claude Code **2.1.236** (Homebrew cask) on macOS
26.2 (arm64), plus Anthropic's documentation at code.claude.com.

## Commands used

Only documented CLI commands, always spawned directly with an argv array:

| Purpose | Command |
| --- | --- |
| Version | `claude --version` → `2.1.236 (Claude Code)` |
| Status | `claude auth status --json` (exit 0 signed in, 1 not) |
| Sign in | `claude auth login --claudeai` or `--console`, optional `--email <addr>` |
| Sign out (before deleting a profile) | `claude auth logout` |
| Session | `claude` (optionally `--continue`) in a PTY |
| Continue a conversation in another account | `claude --resume <session-id> [message]` in a PTY |

`auth status --json` fields read: `loggedIn`, `authMethod`, `apiProvider`,
`email`, `orgName`, and `configDirectory` (Claude Code 2.1.268+). Documented
`authMethod` values: `none`, `claude.ai`, `oauth_token`, `api_key`,
`api_key_helper`, `third_party`. Unknown fields and values are tolerated.

The status check never sends a model request. It runs once per account at
launch (can be disabled), after a sign-in or Claude session ends, and when the
user presses *Check status*. There is no background polling.

## Verified behavior

All checks used throwaway profile folders; no real account was signed in or
out.

1. **Empty `CLAUDE_CONFIG_DIR` reports signed out**, even on a machine with an
   existing global claude.ai login: `{"loggedIn": false, "authMethod": "none"}`.
2. **The Keychain entry is keyed to the folder path.** Setting
   `CLAUDE_CONFIG_DIR=~/.claude` (the default location, set explicitly) also
   reports signed out. Anthropic documents this: Claude Code "keys the macOS
   Keychain entry to that directory too, so a session with a different
   `CLAUDE_CONFIG_DIR` reads a different entry."
   *Consequence:* a profile path must never change. Claude Switch derives it
   from the account UUID once and never moves or renames it.
3. **`USER` is required.** With `HOME` and `PATH` but no `USER`, Claude Code
   reports signed out for every profile, including signed-in ones. It uses `USER`
   as the Keychain account name. Child environments always include `USER`
   (falling back to the password database).
4. **The CLI writes into the selected profile** (`.claude.json`, `backups/`) and
   nowhere else in our tests (`tests/real_cli.rs`).
5. **The interactive CLI runs in our PTY** and exits cleanly on SIGHUP to its
   process group.

6. **`claude auth login` output** (2.1.236), captured in a PTY with a fake
   `open` so no browser launched:
   ```text
   Opening browser to sign in…
   If the browser didn't open, visit: ESC]8;;<url>BEL ESC[94m<url>ESC[39m ESC]8;;BEL
   Paste code here if prompted >
   ```
   It opens the browser through `open` on `PATH` (with a `localhost` callback
   URL) and prints a manual URL whose page shows a long `code#state` string to
   paste. A wrong code prints `Login failed: Request failed with status code
   400` and the process exits. The sign-in screen relies on these strings; they
   are not a documented API, so the raw output stays one click away and opens
   automatically when no link is recognized.

7. **Conversations live in the profile.** A session in folder `<cwd>` writes
   `<CLAUDE_CONFIG_DIR>/projects/<cwd with non-alphanumerics as "-">/<id>.jsonl`
   (the canonical path, for example `/private/tmp/…`). This happens even when
   the request fails for lack of a login. `claude -p --resume <id>` in another
   profile prints `No conversation found with session ID: <id>`; after the file
   is copied into that profile's matching folder, the lookup succeeds (the
   unauthenticated test profile then stops at `Not logged in`).
   Anthropic documents `claude -r "<id>" "query"` (resume, then send a
   prompt). The folder layout itself is not a documented API.
8. **Usage-limit wording** (2.1.236): `You've hit your <session|weekly|Opus|
   Sonnet|…> limit · resets …`, `Usage limit reached …`, `You're out of usage
   credits`. Only used to offer the handoff; a miss just hides the banner.

Automated re-check: `cargo test --test real_cli -- --ignored` (includes the
sign-in parser and the conversation handoff against the real CLI).

## Continuing a conversation in another account

Claude Switch copies the conversation's files byte for byte; it never parses
them:

| Copied | From → to |
| --- | --- |
| Transcript | `projects/<folder>/<id>.jsonl` (replaced only if the existing copy's conversation entries are the first entries of the source's; see below) |
| Subagent and tool output | `projects/<folder>/<id>/` (missing or newer files) |
| `/rewind` checkpoints | `file-history/<id>/` (missing or newer files) |

A transcript is a list of JSON lines. Those with a top-level `uuid` are the
conversation's entries; the others (`cost-state`, `last-prompt`, `mode`, …) are
metadata Claude Code appends when a process starts or exits. Two copies of one
conversation therefore differ in their metadata tails as soon as both
processes have run, without either having continued it, so only the entries
are compared (their `uuid`s, in order): the same entries leave the target as
it is, a target with the first entries of the source is replaced, and a
different `uuid` at the same place, or more entries in the target, is a
conflict. A switch copies while the old process is still running, and again
once it has exited, so entries it wrote in between (and nothing else) are
carried over. Nothing but the `uuid` of a line is read.

Long folder names (over 200 characters) end in a hash Claude Switch does not
reproduce; the folder is found by its prefix when that is unambiguous, and the
target uses the same name. The source can be any account or `~/.claude`, which
is only read. The target must be a signed-in account, or `~/.claude` (the
default account) while it is signed in.

**VS Code family.** Documented (code.claude.com/docs/en/vs-code): the
`environmentVariables` extension setting sets variables for the Claude
process, and "a `CLAUDE_CONFIG_DIR` entry applies only when its value is an
absolute path"; the URI handler `vscode://anthropic.claude-code/open` takes
`session` ("a session ID to resume … must belong to the workspace currently
open in VS Code. If the session isn't found, a fresh conversation starts") and
`prompt` ("pre-filled but not submitted"), and opens in the focused window.
Checked in the extension's code (2.1.310): the entry replaces the window's own
`CLAUDE_CONFIG_DIR`, the setting is machine-scoped (user settings only) and is
read again for each new Claude tab, so it switches every window's new tabs
while running tabs keep their process. Claude Switch therefore focuses the
project's window with the editor's launcher before sending the link.
Also checked in 2.1.310's code and logs: when the setting's
`CLAUDE_CONFIG_DIR` changes, the extension refreshes every webview's account
(the new email shows) but leaves running processes alone, the Claude sidebar
included; the sidebar is a webview view kept alive while hidden, so it cannot
be closed; the link only reveals a session the sidebar holds, with its old
process; and after a window reload, the sidebar and the *visible* tab of each
editor group resume their session (`resume: <id>`) with the setting's folder
(see *Tabs that have not started*, below). Each process is a
child of the window's extension host and is listed in
`<CLAUDE_CONFIG_DIR>/sessions/<pid>.json` with `sessionId` and `cwd`. Claude
Switch writes only that one entry, keeps a backup, and shows the state in
Settings → Editors. The app still does this; the Claude Switch VS Code
extension does not write the setting (see below), but adopts the entry the
app leaves there. The app refuses to override a `CLAUDE_CONFIG_DIR` the user
set there when merely opening a folder; the handoff dialog states that it will
replace it.

**Tabs that have not started.** After a window reload VS Code revives only
the visible tab of each editor group (and the sidebar): the other Claude tabs
are restored without a `claude` process, so they have no entry in `sessions/`
and are not among the *open* conversations, until they are clicked. They then
start a process with the environment of that moment. Observed in the Claude
Code extension's logs (2.1.332). The extension keeps its own record of its
tabs, `panelTabSessions`, in VS Code's workspace state: the JSON value of the key
`Anthropic.claude-code` in the table `ItemTable` of
`<user data>/User/workspaceStorage/<workspace hash>/state.vscdb`, a list of
`{sessionId, title, fullEditor}`, one per live tab and per tab that has not
started (the extension matches its tabs to that record by title, since a tab
exposes nothing else). The record is private to Claude Code and VS Code writes
it on its own schedule, so it can lag a little behind. The extension reads
that one value read-only through the helper (`tabSessions {stateDb}`: the
database next to its own `context.storageUri`), uses it only to copy those
conversations to the new account and never writes it. A tab that has not
started is left open on a switch: its conversation is copied, and it starts
with the new account when it is clicked, since the window's
`process.env.CLAUDE_CONFIG_DIR` already points there. Only tabs with a process
close and reopen. When a tab's conversation cannot be told (the record cannot
be read, or knows fewer tabs than there are), the switch asks before closing
anything.

**Per window, without the setting.** The setting applies
to every window and, being `"scope": "machine"`, cannot be set per workspace.
The same code builds a process's environment as `{...process.env}` of the
extension host first and the setting second, at spawn time. Every window has
its own extension host, shared by all its extensions, so an extension can give
its window an account by setting `process.env.CLAUDE_CONFIG_DIR` (or deleting
it) there, provided the setting has no `CLAUDE_CONFIG_DIR` entry, which would
win. The extension does exactly that, from the account the project's
`.claude/settings.local.json` / `settings.json` names
(`env.CLAUDE_SWITCH_ACCOUNT`), else the global selection
(`~/.claude-switch/editor-selection.json`), else the window's launch
environment; it also sets the variable for the window's new terminals through
`environmentVariableCollection`. Claude Code itself ignores
`env.CLAUDE_CONFIG_DIR` in a project's `.claude/settings*.json` for
authentication, so it cannot choose an account per project; the extra key
lives in `env` only so those files stay valid for its settings schema.
Claude Code 2.1.332 activates on `onStartupFinished` and
`onWebviewPanel:claudeVSCodePanel` and its views are `claudeVSCodeSidebar` /
`claudeVSCodeSidebarSecondary`; the extension activates on the same events
so it can set the account before a process starts, and a process that still
started earlier with another account is detected (`open`) and offered a move
or a window reload. The helper is spawned without the variable.

**The default account.** `claude` with `CLAUDE_CONFIG_DIR` *absent* is
`~/.claude` + `~/.claude.json` + the un-suffixed Keychain item. Checked with
2.1.332 (`claude auth status --json`, read only): absent → the root login;
`CLAUDE_CONFIG_DIR=$HOME/.claude` → `loggedIn: false`; `CLAUDE_CONFIG_DIR=`
(empty) → still the root Keychain login, but `configDirectory: ""` and
`projectsDirectory: "projects"`, i.e. files relative to the current folder.
So the default account is selected by deleting the variable, never by setting
it to `~/.claude` or to an empty value. Its sign-in and terminals run
`env -u CLAUDE_CONFIG_DIR claude …` in a VS Code terminal. The editor bridge's
`continue` takes `default` for `~/.claude` as source or target (the target must
be signed in).

## Isolation by sign-in method

| Method | `authMethod` | Isolated | Source |
| --- | --- | --- | --- |
| Claude subscription | `claude.ai` | Yes | Verified (items 1–2); documented |
| Console, API key created at sign-in | `api_key` | Yes | Documented ("each directory has its own … claude.ai login or API key"); not verified locally (no Console account) |
| Console without API key (2.1.242+) | not documented | **No** | Documented: "Separate directories don't keep two Claude Console sign-ins without an API key apart" (stored as an Anthropic profile in `~/.config/anthropic`) |
| Anthropic profile / WIF | varies | **No** | Documented: profiles live in `~/.config/anthropic` |
| `CLAUDE_CODE_OAUTH_TOKEN` | `oauth_token` | **No** if from env | Removed from child env; may still come from settings |
| `apiKeyHelper` | `api_key_helper` | **No** (may be global) | — |
| Bedrock / Vertex / Foundry | `third_party` | **No** | Credentials come from the cloud provider |

Claude Switch records `authenticated` only for `claude.ai` and `api_key`.
Anything else that is signed in is recorded as **unsupported isolation** with an
explanation. If Claude Code reports a `configDirectory` different from the
profile, that is also unsupported isolation (for example a managed setting
overriding `CLAUDE_CONFIG_DIR`).

Existence checks only (contents are never read):
- `~/.config/anthropic` (or `$ANTHROPIC_CONFIG_DIR`): warning that Anthropic
  profiles are shared and some outrank each account's login.
- `/Library/Application Support/ClaudeCode/managed-settings.json` or the
  `com.anthropic.claudecode` managed preferences: warning that policy may force
  a login method or organization or override the configuration folder.

## Environment precedence

Anthropic's documented credential order (highest first): cloud provider
switches (`CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY`), `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_API_KEY`, `apiKeyHelper`, `CLAUDE_CODE_OAUTH_TOKEN`, Anthropic
profiles, then the `/login` subscription credential.

Children therefore get an **allowlisted** environment (see `src-tauri/src/env.rs`):
`HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, locale, proxy and CA variables,
`SSH_AUTH_SOCK`, `EDITOR`/`VISUAL`; a deterministic `PATH`; validated custom
variables; `TERM`/`COLORTERM` for terminals; and `CLAUDE_CONFIG_DIR` last.
Everything else is dropped. Inherited variables that affect authentication are
reported by name in the UI. Examples: `ANTHROPIC_*`, `CLAUDE_CODE_*`,
`CLAUDE_CONFIG_DIR`, `AWS_BEARER_TOKEN_BEDROCK`, and `CLAUDECODE` (which makes
Claude Code think it is nested in another session).

Limitations that remain:
- A profile's own `settings.json` `env` block, and managed settings, can still
  set credentials; the resulting `authMethod` is reported.
- Shell sessions source the user's shell profile, which may export anything.
- Commands Claude Code runs use a snapshot of the user's login shell
  environment (Claude Code behavior).

## Profile path

`~/.claude-switch/profiles/<uuid>`, mode 0700, never derived from a name.
Profiles live outside `~/Library/Application Support` because that path
contains a space. `CLAUDE_CONFIG_DIR` flows into `${CLAUDE_PLUGIN_ROOT}` and hook
commands, which plugins often leave unquoted.

## Things deliberately not done

- No custom OAuth, token refresh, or credential storage.
- No reading, copying, parsing or migrating credential files or Keychain items.
- No scraping of account pages; email/organization come only from
  `claude auth status`. Subscription plan and usage are not displayed; a
  usage-limit message in a session only offers the handoff.
- Conversation files are copied, never parsed or shown, and never stored in
  the app's database.
- No use of `claude setup-token` or long-lived tokens.
