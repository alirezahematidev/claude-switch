/**
 * The Claude Switch view: the default account and your accounts, one click to
 * switch to one.
 */
import * as vscode from "vscode";

import {
  ACCOUNT_THEME_COLORS,
  DEFAULT_ID,
  DEFAULT_NAME,
  isDuplicateStatus,
  sameDir,
  type InUse,
} from "./accounts";
import type { Account } from "./bindings/Account";
import type { RootAccount } from "./bindings/RootAccount";
import type { SystemInfo } from "./bindings/SystemInfo";
import type { Helper } from "./helper";
import { accountSubtitle, authStatusInfo, isSignedIn } from "./model";

export type Node =
  | { kind: "default"; root: RootAccount | undefined }
  | { kind: "account"; account: Account }
  | { kind: "notice"; label: string; detail: string; command?: vscode.Command };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class AccountsView implements vscode.TreeDataProvider<Node> {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changes.event;
  accounts: Account[] = [];
  info: SystemInfo | undefined;
  /** The default account's login, when the helper could tell. */
  root: RootAccount | undefined;
  private error: string | undefined;

  constructor(
    private readonly helper: Helper,
    /** The account Claude Code's extension uses here, and where it comes from. */
    private readonly inUse: () => InUse,
  ) {}

  async refresh(): Promise<void> {
    try {
      const [accounts, info, root] = await Promise.all([
        this.helper.listAccounts(),
        this.helper.systemInfo(),
        // An older helper does not have it.
        this.helper.rootAccount().catch(() => undefined),
      ]);
      this.accounts = accounts;
      this.info = info;
      this.root = root;
      this.error = undefined;
    } catch (err) {
      this.error = message(err);
    }
    this.changes.fire();
  }

  /** Only what stops switching from working. */
  private notice(): Node | undefined {
    if (this.error) {
      return {
        kind: "notice",
        label: "Claude Switch is not running",
        detail: this.error,
        command: { title: "Retry", command: "claudeSwitch.refresh" },
      };
    }
    const cli = this.info?.cli;
    if (cli && cli.state !== "found") {
      return {
        kind: "notice",
        label: cli.state === "not_found" ? "Claude Code not found" : "Claude Code unusable",
        detail: cli.message ?? "Install Claude Code, or choose its executable.",
        command: { title: "Choose", command: "claudeSwitch.chooseClaudeExecutable" },
      };
    }
    return undefined;
  }

  getChildren(): Node[] {
    const notice = this.notice();
    return [
      ...(notice ? [notice] : []),
      // Without Claude Switch (an error), there is nothing to switch with.
      ...(this.error ? [] : [{ kind: "default", root: this.root } satisfies Node]),
      ...this.accounts.map((account): Node => ({ kind: "account", account })),
    ];
  }

  private defaultItem(root: RootAccount | undefined): vscode.TreeItem {
    const used = this.inUse();
    const current = used.dir === undefined;
    const signedIn = root?.signedIn ?? false;
    const item = new vscode.TreeItem(DEFAULT_NAME);
    item.id = DEFAULT_ID;
    item.description = signedIn ? (root?.email ?? "Signed in") : (root?.status ?? "Status unknown");
    item.tooltip = [
      "Claude Code's own login: runs without CLAUDE_CONFIG_DIR, as a terminal outside Claude Switch does",
      root?.email,
      root?.orgName,
      signedIn ? undefined : "Not signed in. Use Sign In to sign in.",
      current ? this.where(used) : "Click to switch to it",
    ]
      .filter(Boolean)
      .join("\n");
    item.iconPath = new vscode.ThemeIcon(
      current ? "pass-filled" : signedIn ? "circle-filled" : "circle-outline",
      new vscode.ThemeColor(ACCOUNT_THEME_COLORS.slate ?? "descriptionForeground"),
    );
    item.command = {
      title: "Switch",
      command: "claudeSwitch.useAccount",
      arguments: [{ kind: "default", root }],
    };
    item.contextValue = `defaultAccount ${signedIn ? "signedIn" : "signedOut"}`;
    return item;
  }

  /** "Claude Code uses this account", and from where. */
  private where(used: InUse): string {
    return used.source === "project"
      ? "Claude Code uses this account in this project"
      : "Claude Code uses this account";
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "notice") {
      const item = new vscode.TreeItem(node.label);
      item.tooltip = node.detail;
      item.iconPath = new vscode.ThemeIcon("warning");
      item.command = node.command;
      return item;
    }
    if (node.kind === "default") return this.defaultItem(node.root);
    const { account } = node;
    const used = this.inUse();
    const current = used.dir !== undefined && sameDir(used.dir, account.configDir);
    const signedIn = isSignedIn(account);
    const duplicate = isDuplicateStatus(account.authStatus);
    const status = authStatusInfo(account.authStatus);
    const item = new vscode.TreeItem(account.name);
    item.id = account.id;
    item.description = signedIn ? (accountSubtitle(account) ?? undefined) : status.label;
    item.tooltip = [
      accountSubtitle(account),
      signedIn ? undefined : (account.authDetail ?? status.description),
      current
        ? this.where(used)
        : duplicate
          ? "It cannot be used or chosen for a project"
          : signedIn
            ? "Click to switch to it"
            : "Click to sign in",
    ]
      .filter(Boolean)
      .join("\n");
    const color = ACCOUNT_THEME_COLORS[account.color];
    item.iconPath = duplicate
      ? new vscode.ThemeIcon("warning", new vscode.ThemeColor("list.warningForeground"))
      : new vscode.ThemeIcon(
          current ? "pass-filled" : signedIn ? "circle-filled" : "circle-outline",
          color ? new vscode.ThemeColor(color) : undefined,
        );
    if (!duplicate) {
      item.command = {
        title: signedIn ? "Switch" : "Sign In",
        command: signedIn ? "claudeSwitch.useAccount" : "claudeSwitch.signIn",
        arguments: [node],
      };
    }
    item.contextValue = `account ${duplicate ? "duplicate" : signedIn ? "signedIn" : "signedOut"}`;
    return item;
  }

  dispose(): void {
    this.changes.dispose();
  }
}
