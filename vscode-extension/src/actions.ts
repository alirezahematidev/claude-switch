/**
 * What the extension's commands do, with VS Code's own UI (quick picks,
 * input boxes, terminals).
 */
import * as path from "node:path";
import * as vscode from "vscode";

import {
  ACCOUNT_THEME_COLORS,
  DEFAULT_ID,
  DEFAULT_NAME,
  defaultClaudeLaunch,
  isDuplicateStatus,
} from "./accounts";
import type { Account } from "./bindings/Account";
import type { SessionInfo } from "./bindings/SessionInfo";
import { HelperError, type Helper } from "./helper";
import {
  ACCOUNT_COLORS,
  authStatusInfo,
  colorLabel,
  defaultAccount,
  isSignedIn,
  validateAccountName,
} from "./model";
import { signIn } from "./signin";
import type { Conversation, Switcher } from "./switcher";
import { openSessionTerminal } from "./terminal";
import type { AccountsView, Node } from "./views";

const SWITCH = "Switch Account…";

/** The helper refused a name or label that is another account's email. */
export function isDuplicateEmail(err: unknown): err is HelperError {
  return err instanceof HelperError && err.kind === "duplicateEmail";
}

/**
 * The local folder a command acts on: the active file's, the only one, or
 * one picked. `null` without a folder, `undefined` when the pick was
 * cancelled.
 */
export async function pickFolder(): Promise<string | undefined | null> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
  const active = vscode.window.activeTextEditor?.document.uri;
  const current = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
  if (current && current.uri.scheme === "file") return current.uri.fsPath;
  if (folders.length === 0) return null;
  if (folders.length === 1) return folders[0]?.uri.fsPath ?? null;
  const picked = await vscode.window.showWorkspaceFolderPick();
  return picked?.uri.fsPath;
}

/** An account a command can act on: the default one, or one of Claude Switch's. */
type Target = { kind: "default" } | { kind: "account"; account: Account };

export interface ActionsHost {
  /** The message placed after a conversation continues. */
  continueMessage(): string | undefined;
  /** Claude Code's VS Code extension is installed. */
  claudeInstalled(): boolean;
}

export class Actions {
  constructor(
    private readonly helper: Helper,
    private readonly accounts: AccountsView,
    private readonly switcher: Switcher,
    private readonly host: ActionsHost,
  ) {}

  /** Runs `task`, showing its error instead of throwing. */
  async guard(task: () => Promise<unknown>): Promise<void> {
    try {
      await task();
    } catch (err) {
      await vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
  }

  private async pickAccount(
    title: string,
    accounts: readonly Account[],
  ): Promise<Account | undefined> {
    const picked = await this.pickTarget(title, accounts, false);
    return picked?.kind === "account" ? picked.account : undefined;
  }

  /** Picks the default account (when `withDefault`) or one of `accounts`. */
  private async pickTarget(
    title: string,
    accounts: readonly Account[],
    withDefault: boolean,
  ): Promise<Target | undefined> {
    if (accounts.length === 0 && !withDefault) {
      const action = await vscode.window.showInformationMessage(
        "Add a Claude Code account first.",
        "Add Account",
      );
      if (action) await this.addAccount();
      return undefined;
    }
    const root = withDefault ? await this.helper.rootAccount().catch(() => undefined) : undefined;
    const defaultTarget: Target = { kind: "default" };
    const picked = await vscode.window.showQuickPick(
      [
        ...(withDefault
          ? [
              {
                label: DEFAULT_NAME,
                description: defaultAccount(root).detail ?? undefined,
                target: defaultTarget,
              },
            ]
          : []),
        ...accounts.map((account) => {
          const target: Target = { kind: "account", account };
          return {
            label: account.name,
            description: isSignedIn(account)
              ? (account.verifiedEmail ?? account.label ?? undefined)
              : authStatusInfo(account.authStatus).label,
            iconPath: isDuplicateStatus(account.authStatus)
              ? new vscode.ThemeIcon("warning")
              : undefined,
            target,
          };
        }),
      ],
      { title },
    );
    return picked?.target;
  }

  /** The account a command acts on: its tree item's, or one picked now. */
  private async accountFor(
    node: Node | undefined,
    title: string,
    filter: (a: Account) => boolean = () => true,
  ): Promise<Account | undefined> {
    if (node?.kind === "account") return node.account;
    if (this.accounts.accounts.length === 0) await this.accounts.refresh();
    return this.pickAccount(title, this.accounts.accounts.filter(filter));
  }

  /** The account a command acts on, the default one included. */
  private async targetFor(node: Node | undefined, title: string): Promise<Target | undefined> {
    if (node?.kind === "default") return { kind: "default" };
    if (node?.kind === "account") return { kind: "account", account: node.account };
    if (this.accounts.accounts.length === 0) await this.accounts.refresh();
    return this.pickTarget(title, this.accounts.accounts, true);
  }

  /** `account` once signed in (signing it in first if needed). */
  private async signedIn(account: Account): Promise<Account | undefined> {
    return isSignedIn(account) ? account : signIn(this.helper, account);
  }

  /**
   * Asks for a name and hands it to `submit`. When the helper refuses it
   * because it is an email another account already uses, says so and asks
   * again with the same text; undefined when cancelled.
   */
  private async askName<T>(
    title: string,
    prompt: string,
    initial: string,
    submit: (name: string) => Promise<T>,
  ): Promise<T | undefined> {
    let value = initial;
    let problem: string | undefined;
    for (;;) {
      const name = await vscode.window.showInputBox({
        title,
        prompt: problem ?? prompt,
        value,
        validateInput: validateAccountName,
      });
      if (name === undefined) return undefined;
      try {
        return await submit(name.trim());
      } catch (err) {
        if (!isDuplicateEmail(err)) throw err;
        value = name;
        problem = err.message;
        // Not awaited: it stays open until dismissed, and the name is asked again.
        void vscode.window.showErrorMessage(err.message);
      }
    }
  }

  async addAccount(): Promise<void> {
    const used = new Set(this.accounts.accounts.map((a) => a.color));
    const color = ACCOUNT_COLORS.find((c) => !used.has(c)) ?? "blue";
    const account = await this.askName(
      "Add Claude Code account",
      "Name, for example Work or Personal",
      "",
      (name) => this.helper.createAccount({ name, color }),
    );
    if (account) await signIn(this.helper, account);
  }

  async signIn(node?: Node): Promise<boolean> {
    const target = await this.targetFor(node, "Sign in");
    if (target?.kind === "default") return this.signInDefault();
    return target !== undefined && (await signIn(this.helper, target.account)) !== undefined;
  }

  /**
   * A terminal that runs `claude` (with `args`) for the default account:
   * with no `CLAUDE_CONFIG_DIR`, which `env -u` removes even when this window
   * sets one for its own account. False when it could not start.
   */
  private async defaultTerminal(title: string, args: string[]): Promise<boolean> {
    const info = await this.helper.systemInfo();
    if (info.cli.state !== "found" || !info.cli.path) {
      await vscode.window.showErrorMessage(
        info.cli.message ?? "Claude Code was not found. Install it, or choose its executable.",
      );
      return false;
    }
    const cwd = await pickFolder();
    if (cwd === undefined) return false;
    const color = ACCOUNT_THEME_COLORS.slate;
    const terminal = vscode.window.createTerminal({
      name: title,
      ...defaultClaudeLaunch(info.cli.path, args),
      ...(cwd ? { cwd } : {}),
      iconPath: new vscode.ThemeIcon("account"),
      color: color ? new vscode.ThemeColor(color) : undefined,
      isTransient: true,
    });
    terminal.show();
    // The login the terminal just made is read again once it is closed.
    const closed = vscode.window.onDidCloseTerminal((t) => {
      if (t !== terminal) return;
      closed.dispose();
      void this.accounts.refresh();
    });
    return true;
  }

  /**
   * Signs the default account in, in a terminal running Claude Code's
   * `auth login`. It cannot tell when that is done: false, and the account
   * is checked again when the terminal closes.
   */
  async signInDefault(): Promise<boolean> {
    await this.defaultTerminal(`Claude · ${DEFAULT_NAME} sign-in`, ["auth", "login"]);
    return false;
  }

  async signInById(accountId: string): Promise<boolean> {
    if (accountId === DEFAULT_ID) return this.signInDefault();
    await this.accounts.refresh();
    const account = this.accounts.accounts.find((a) => a.id === accountId);
    return account !== undefined && (await signIn(this.helper, account)) !== undefined;
  }

  /** Makes Claude Code's extension use an account. */
  async useAccount(node?: Node): Promise<void> {
    if (node?.kind === "account") {
      await this.switcher.switchTo(node.account.id);
    } else if (node?.kind === "default") {
      await this.switcher.switchTo(DEFAULT_ID);
    } else {
      await this.switcher.run();
    }
  }

  /** Makes this project use an account, saved in its Claude settings. */
  async useAccountForProject(node?: Node): Promise<void> {
    if (node?.kind === "account") await this.switcher.useForProject(node.account.id);
    else if (node?.kind === "default") await this.switcher.useForProject(DEFAULT_ID);
    else await this.switcher.useForProject();
  }

  /** Asks Claude Code again whether each account is signed in. */
  async checkAll(): Promise<void> {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Checking accounts…" },
      () =>
        Promise.all(
          this.accounts.accounts.map((a) => this.helper.refreshAuthStatus(a.id).catch(() => a)),
        ),
    );
  }

  async editAccount(node?: Node): Promise<void> {
    if (node?.kind === "default") {
      await vscode.window.showInformationMessage(`${DEFAULT_NAME} cannot be edited.`);
      return;
    }
    const account = await this.accountFor(node, "Edit account");
    if (!account) return;
    const index = this.accounts.accounts.findIndex((a) => a.id === account.id);
    const count = this.accounts.accounts.length;
    const choice = await vscode.window.showQuickPick(
      [
        { label: "Rename…", action: "rename" as const },
        { label: "Color…", action: "color" as const },
        ...(index > 0 ? [{ label: "Move Up", action: "up" as const }] : []),
        ...(index >= 0 && index < count - 1
          ? [{ label: "Move Down", action: "down" as const }]
          : []),
      ],
      { title: account.name },
    );
    switch (choice?.action) {
      case "rename": {
        await this.askName(
          `Rename ${account.name}`,
          "Name, for example Work or Personal",
          account.name,
          (name) => this.helper.updateAccount({ id: account.id, name }),
        );
        return;
      }
      case "color": {
        const picked = await vscode.window.showQuickPick(
          ACCOUNT_COLORS.map((color) => ({
            label: colorLabel(color),
            description: color === account.color ? "current" : undefined,
            color,
          })),
          { title: `Color for ${account.name}` },
        );
        if (picked) await this.helper.updateAccount({ id: account.id, color: picked.color });
        return;
      }
      case "up":
      case "down": {
        const ids = this.accounts.accounts.map((a) => a.id);
        const to = choice.action === "up" ? index - 1 : index + 1;
        [ids[index], ids[to]] = [ids[to] ?? account.id, account.id];
        await this.helper.reorderAccounts(ids);
        return;
      }
      case undefined:
        return;
    }
  }

  async removeAccount(node?: Node): Promise<void> {
    if (node?.kind === "default") {
      await vscode.window.showInformationMessage(`${DEFAULT_NAME} cannot be removed.`);
      return;
    }
    const account = await this.accountFor(node, "Remove account");
    if (!account) return;
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: "Remove",
          detail: "Keeps its profile folder, with its sign-in and history.",
          deleteData: false,
        },
        {
          label: "Remove and delete its data",
          detail: "Signs out and deletes its profile folder. This cannot be undone.",
          deleteData: true,
        },
      ],
      { title: `Remove ${account.name}` },
    );
    if (!choice) return;
    let confirmation = "";
    if (choice.deleteData) {
      const typed = await vscode.window.showInputBox({
        title: `Delete ${account.name}'s data`,
        prompt: `Type ${account.name} to confirm`,
        validateInput: (v) => (v.trim() === account.name ? undefined : `Type ${account.name}`),
      });
      if (typed === undefined) return;
      confirmation = typed.trim();
    }
    await this.helper.deleteAccount({
      id: account.id,
      deleteProfileData: choice.deleteData,
      signOutFirst: choice.deleteData,
      confirmation,
    });
  }

  /** Runs Claude Code with an account in a terminal. */
  async newSession(node?: Node): Promise<void> {
    const target = await this.targetFor(node, "New Claude terminal");
    if (target?.kind === "default") {
      await this.defaultTerminal(`Claude · ${DEFAULT_NAME}`, []);
      return;
    }
    const picked = target?.account;
    const account = picked && (await this.signedIn(picked));
    if (!account) return;
    const directory = await pickFolder();
    if (directory === undefined) return;
    const projectId = directory ? (await this.helper.addProject(directory)).id : undefined;
    openSessionTerminal(
      this.helper,
      account,
      `Claude · ${account.name}`,
      (cols, rows) =>
        this.helper.startSession({
          accountId: account.id,
          ...(projectId ? { projectId } : {}),
          kind: "claude",
          cols,
          rows,
        }),
      { onUsageLimit: (session) => void this.guard(() => this.onUsageLimit(session)) },
    );
  }

  /** Continues one of this workspace's conversations with another account. */
  async continueConversation(given?: Conversation, inTerminal = false): Promise<void> {
    const conversation = given ?? (await this.switcher.pickConversation());
    if (!conversation) return;
    if (this.accounts.accounts.length === 0) await this.accounts.refresh();
    const panel = !inTerminal && this.host.claudeInstalled();
    // A duplicate is not offered. The default account is (when the conversation
    // is not already its own): the helper copies into it, but only the panel
    // asks for that; a terminal session is started by account id.
    const others = this.accounts.accounts.filter(
      (a) => a.id !== conversation.accountId && !isDuplicateStatus(a.authStatus),
    );
    const choice = await this.pickTarget(
      "Continue with",
      others,
      panel && conversation.accountId !== null,
    );
    if (choice?.kind === "default") {
      await this.switcher.continueInPanel(DEFAULT_ID, conversation);
      return;
    }
    const target = choice && (await this.signedIn(choice.account));
    if (!target) return;
    if (panel) {
      await this.switcher.continueInPanel(target.id, conversation);
      return;
    }
    const project = await this.helper.addProject(conversation.directory);
    const message = this.host.continueMessage();
    openSessionTerminal(
      this.helper,
      target,
      `Claude · ${target.name}`,
      async (cols, rows) => {
        const result = await this.helper.continueConversation({
          projectId: project.id,
          sessionId: conversation.sessionId,
          ...(conversation.accountId ? { fromAccountId: conversation.accountId } : {}),
          toAccountId: target.id,
          ...(message ? { message } : {}),
          cols,
          rows,
        });
        if (!result.session) throw new Error("The session did not start.");
        return result.session;
      },
      { onUsageLimit: (session) => void this.guard(() => this.onUsageLimit(session)) },
    );
  }

  /** Offers to continue a terminal's conversation after a usage limit. */
  async onUsageLimit(session: SessionInfo): Promise<void> {
    const name =
      this.accounts.accounts.find((a) => a.id === session.accountId)?.name ?? "This account";
    const action = await vscode.window.showWarningMessage(`${name} hit its usage limit.`, SWITCH);
    if (action !== SWITCH) return;
    const latest = (await this.helper.conversations(session.workingDir)).find(
      (c) => c.accountId === session.accountId,
    );
    if (!latest) {
      await vscode.window.showErrorMessage(
        `No conversation of ${name} found in ${path.basename(session.workingDir)}.`,
      );
      return;
    }
    await this.continueConversation({ ...latest, directory: session.workingDir }, true);
  }

  async chooseClaudeExecutable(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: "Choose the Claude Code executable",
    });
    const file = picked?.[0];
    if (!file) return;
    const status = await this.helper.setClaudeExecutable(file.fsPath);
    if (status.state !== "found") {
      await vscode.window.showErrorMessage(status.message ?? "That is not a usable Claude Code.");
    }
    await this.accounts.refresh();
  }

  async showDiagnostics(): Promise<void> {
    const text = await this.helper.diagnostics();
    const doc = await vscode.workspace.openTextDocument({ content: text, language: "plaintext" });
    await vscode.window.showTextDocument(doc);
  }
}
