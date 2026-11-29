# Claude Switch for VS Code

Switch Claude Code between your accounts in one click, or give each project
its own. Each account stays signed in, and the conversation you have open
moves with you.

## Get started

1. Open **Claude Switch** in the activity bar and **Add Account** (Work,
   Personal, …).
2. Sign in: Claude Code opens your browser. If the page shows a code, choose
   **Enter Code** and paste it.
3. Repeat for each account.

## Switch

Click the account in the **status bar** (or the button next to Claude Code's
in the title bar, or an account in the Claude Switch view) and pick another.

That's it. Claude Code uses the new account from then on, in every window
that does not have an account of its own (see
[An account per project](#an-account-per-project)). A conversation open in a
Claude tab is copied to the new account and reopens there with its full
history. When it is in Claude's sidebar, the window reloads to do the same.
Tabs VS Code restored with the window and you have not clicked yet stay as they
are: their conversations are copied too, and they continue with the new account
when you click them.

If the new account already continued a conversation on its own, you can skip
that one (it stays with its account) or cancel the switch. What the switch
did is written to the **Claude Switch** output channel.

If something still runs with the old account, the status bar turns yellow;
click it to move it over.

## Default account

**Default (~/.claude)** is first in every list. It is Claude Code's own login:
`claude` run with no `CLAUDE_CONFIG_DIR`, as in a terminal outside Claude
Switch (`~/.claude`, `~/.claude.json` and the plain Keychain item). Its email
shows next to it. Choosing it removes `CLAUDE_CONFIG_DIR` for Claude Code in
the window; setting it to `~/.claude` instead would be a different, signed-out
login.

- **Sign In** on it opens a terminal running `claude auth login` with
  `CLAUDE_CONFIG_DIR` removed; **New Claude Terminal** opens plain `claude`.
- It cannot be renamed, edited or removed.
- Switching to or from it moves open conversations like any other account
  (the default account must be signed in to receive one), and **Continue a
  Conversation with Another Account…** offers it as a target and lists its
  conversations too.

## An account per project

**Claude Switch: Use Account for This Project…** (also in the switcher, and on
an account in the Claude Switch view) saves the choice in the project's own
Claude Code settings, in `.claude/settings.local.json` (personal, not meant
for git; add it to `.gitignore` if your project does not already):

```json
{
  "env": {
    "CLAUDE_SWITCH_ACCOUNT": "me@work.example"
  }
}
```

The value is the account's email (not case-sensitive), its id, or `default`
for the default account. It sits in `env`, so the file stays valid for Claude
Code, which ignores it. `.claude/settings.json` works too (a team can share
it), and `settings.local.json` wins; Claude Switch only ever writes
`settings.local.json`, keeps every other key in it, and leaves a file with
comments alone. **Follow the global account** in the same picker removes the
key. Edits made by hand are picked up while the window is open.

Each window uses, in this order:

1. the account its project names,
2. else the account chosen in the switcher (every window follows it; it is kept
   in `~/.claude-switch/editor-selection.json`),
3. else the account the window was opened with (**Use Each Window's Own
   Account**).

The status bar shows the account in use, with a folder icon (`$(folder)`) when
the project chose it, and its tooltip names the file. A name that is not a
Claude Switch account, is not signed in, or is a duplicate is reported once,
and the global account is used instead. In a multi-root workspace the folder
of the file being edited decides.

How: every window has its own extension host, shared with Claude Code, and
Claude Code builds each process's environment from it when it starts. Claude
Switch sets `CLAUDE_CONFIG_DIR` there (and for new terminals of the window)
and no longer writes the machine-wide `claudeCode.environmentVariables`
setting. A `CLAUDE_CONFIG_DIR` another version or the app left in that setting
is adopted as the chosen account and removed (other entries stay); one you
set for another folder stays, and overrides Claude Switch. If Claude Code
started a conversation before Claude Switch could set the account, the status
bar turns yellow: click it to move the conversation, or reload the window.

## Unique emails

An email can belong to one account only. **Add Account** and **Rename** say so
when the name is an email another account already has, and ask again. A
sign-in that ends with an email another account already uses reports it as an
error, and the account is marked **Duplicate account** with a warning icon: it
cannot be switched to or chosen for a project until it signs in with a
different account (or is removed).

## Also

- **New Claude Terminal** (the terminal button on an account) runs Claude Code
  with that account in a terminal. Integrated terminals you open yourself get
  the window's `CLAUDE_CONFIG_DIR` too (not for the default account: a
  terminal keeps the variable the window was opened with, if any). When it reports a usage limit, Claude
  Switch offers to continue with another account.
- **Continue a Conversation with Another Account…** picks up an older
  conversation of this workspace.
- **Use Each Window's Own Account** goes back to the account each window was
  opened with (for windows without a project account).

## Good to know

- Each account is a separate Claude Code profile
  (`~/.claude-switch/profiles/<id>`, used as `CLAUDE_CONFIG_DIR`) with its own
  login, settings and history. Sign-in is Claude Code's own; Claude Switch
  never sees passwords or tokens.
- A Claude subscription or a Console API key is isolated per account; other
  sign-in methods may be shared by every profile
  ([details](https://github.com/alirezahematidev/claude-switch#how-isolation-works-and-where-it-stops)).
- Works with or without the [Claude Switch app](https://github.com/alirezahematidev/claude-switch)
  for macOS; both show the same accounts.
- macOS, local windows only. Needs [Claude Code](https://code.claude.com) and
  its VS Code extension.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `claudeSwitch.showStatusBar` | `true` | Account in the status bar |
| `claudeSwitch.showInEditorTitle` | `true` | Button in the editor title bar |
| `claudeSwitch.continueMessage` | `Continue where you left off.` | Placed in the message box when a conversation moves to another account |

Claude Switch is not affiliated with or endorsed by Anthropic. Claude and
Claude Code are trademarks of Anthropic.
