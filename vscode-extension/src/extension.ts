/**
 * Claude Switch for VS Code: several Claude Code accounts, each signed in
 * once, and one click to switch the account Claude Code uses.
 *
 * * The status bar and a title-bar button show the account in use and switch
 *   it; the conversations open in this window follow the switch.
 * * The Claude Switch view lists the accounts: click one to switch, add and
 *   sign in accounts, or run Claude Code with one in a terminal.
 *
 * Everything runs in Claude Switch's helper (`helper.ts`), the desktop app's
 * own core started as a child process, on the app's database and profiles.
 *
 * Claude Code's extension builds the environment of the processes it starts
 * (one per Claude tab, and one for its sidebar) when they start, from this
 * window's extension host and its machine-scoped
 * `claudeCode.environmentVariables` setting; conversations reopen through its
 * documented `…://anthropic.claude-code/open` link. That setting applies to
 * every window, so Claude Switch does not write it: each window sets
 * `CLAUDE_CONFIG_DIR` in its own extension host (`window-account.ts`), from
 * the account its project names (`binding.ts`), else the account every window
 * follows (`selection.ts`), else the environment it was opened with.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import {
  ACCOUNT_THEME_COLORS,
  accountFor,
  claudeLink,
  configDirFromSetting,
  DEFAULT_ID,
  isClaudeSwitchProfile,
  isRecord,
  parseAccounts,
  planSettingMigration,
  withConfigDir,
  type InUse,
} from "./accounts";
import { Actions, pickFolder } from "./actions";
import type { BridgeAccount } from "./bindings/BridgeAccount";
import type { BridgeOpenConversation } from "./bindings/BridgeOpenConversation";
import type { ChangeScope } from "./bindings/ChangeScope";
import type { RootAccount } from "./bindings/RootAccount";
import { Helper, HelperError, spawnHelper } from "./helper";
import { localFolders, ProjectBindings } from "./project";
import { bindingPath, readBinding, writeBinding } from "./project-binding";
import { SelectionStore } from "./selection";
import {
  describeInUse,
  inSidebar,
  openAccounts,
  openInWindow,
  openNotUsing,
  stillUsingMessage,
  Switcher,
  tabsAccountName,
  type ClaudeTab,
  type PickItem,
  type SwitcherHost,
  type TabAccount,
} from "./switcher";
import { TabStates } from "./tab-state";
import { sessionTerminalsOpen } from "./terminal";
import { AccountsView, type Node } from "./views";
import { WindowAccount } from "./window-account";

const CLAUDE_SECTION = "claudeCode";
const ENV_SETTING = "environmentVariables";
const CLAUDE_PANEL = "claudeVSCodePanel";
const CLAUDE_EXTENSION = "anthropic.claude-code";
/** The accounts last seen, so the window's account is known before the helper answers. */
const ACCOUNTS_CACHE = "claudeSwitch.accounts";
/** This extension's IDs before its own Marketplace publisher. */
const LEGACY_EXTENSIONS = ["claude-switch.claude-switch-vscode"];

function settings() {
  return vscode.workspace.getConfiguration("claudeSwitch");
}

/** A `CLAUDE_CONFIG_DIR` in the Claude Code setting, which wins over every window's own. */
function settingOverride(): string | undefined {
  return configDirFromSetting(
    vscode.workspace.getConfiguration(CLAUDE_SECTION).get<unknown>(ENV_SETTING),
  );
}

/** The account Claude Code uses in this window, and where that comes from. */
function inUseOf(win: WindowAccount): InUse {
  const override = settingOverride();
  return override ? { dir: override, source: "settings" } : win.inUse;
}

/** Removes the `CLAUDE_CONFIG_DIR` entry of the Claude Code setting, keeping the others. */
async function removeSettingEntry(): Promise<void> {
  const config = vscode.workspace.getConfiguration(CLAUDE_SECTION);
  const current = config.inspect<unknown>(ENV_SETTING)?.globalValue;
  // Machine-scoped: VS Code stores it in user settings.
  await config.update(
    ENV_SETTING,
    withConfigDir(current, undefined),
    vscode.ConfigurationTarget.Global,
  );
}

function isClaudeTab(tab: vscode.Tab): boolean {
  return tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(CLAUDE_PANEL);
}

function openClaudeTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap((group) => group.tabs.filter(isClaudeTab));
}

/**
 * The Claude tabs of this window, and what each started with (`tab-state.ts`:
 * restored tabs no one has shown have no process, and are kept apart).
 */
class ClaudeTabs implements vscode.Disposable {
  private readonly states: TabStates<vscode.Tab>;
  private readonly ids = new WeakMap<vscode.Tab, number>();
  private lastId = 0;
  private readonly subscription: vscode.Disposable;
  readonly changed = new vscode.EventEmitter<void>();

  constructor(inUse: () => InUse) {
    this.states = new TabStates(() => inUse().dir);
    for (const tab of openClaudeTabs()) this.states.record(tab);
    this.subscription = vscode.window.tabGroups.onDidChangeTabs((e) => {
      let changed = false;
      for (const tab of e.opened.filter(isClaudeTab)) {
        this.states.record(tab);
        changed = true;
      }
      for (const tab of e.changed.filter(isClaudeTab))
        changed = this.states.changed(tab) || changed;
      for (const tab of e.closed) changed = this.states.forget(tab) || changed;
      if (changed) this.changed.fire();
    });
  }

  /** Identifies `tab` to the switcher, which gives it back to close it. */
  idOf(tab: vscode.Tab): number {
    let id = this.ids.get(tab);
    if (id === undefined) {
      id = ++this.lastId;
      this.ids.set(tab, id);
    }
    return id;
  }

  /** The open tabs `ids` identify. */
  byIds(ids: readonly number[]): vscode.Tab[] {
    const wanted = new Set(ids);
    return openClaudeTabs().filter((tab) => wanted.has(this.idOf(tab)));
  }

  /**
   * Open Claude tabs that were shown and did not start with `dir`, with what
   * they started with.
   */
  notUsing(dir: string | undefined, includeUnknown: boolean): [vscode.Tab, TabAccount][] {
    return this.states.notUsing(openClaudeTabs(), dir, includeUnknown);
  }

  /** Open Claude tabs no one has shown since they were restored. */
  unstarted(): vscode.Tab[] {
    return this.states.unstarted(openClaudeTabs());
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }
}

function icon(spec: PickItem<unknown>["icon"]): vscode.ThemeIcon | undefined {
  if (!spec) return undefined;
  if ("codicon" in spec) return new vscode.ThemeIcon(spec.codicon);
  const color = ACCOUNT_THEME_COLORS[spec.color];
  return new vscode.ThemeIcon("circle-filled", color ? new vscode.ThemeColor(color) : undefined);
}

interface Manage {
  addAccount(): Promise<void>;
  signIn(accountId: string): Promise<boolean>;
}

/** What the switcher needs of this window's account. */
interface WindowControl {
  inUse(): InUse;
  setSelection(accountId: string | null): Promise<void>;
  projectBinding: SwitcherHost["projectBinding"];
  setProjectAccount: SwitcherHost["setProjectAccount"];
}

/** What the switcher needs of this window's workspace. */
interface WorkspaceInfo {
  /** Where Claude Code remembers this window's tabs. */
  stateDb: string | undefined;
  log(line: string): void;
}

function createHost(
  tabs: ClaudeTabs,
  manage: Manage,
  control: WindowControl,
  workspace: WorkspaceInfo,
): SwitcherHost {
  const claudeTab = (tab: vscode.Tab, account: TabAccount): ClaudeTab => ({
    account,
    label: tab.label,
    id: tabs.idOf(tab),
  });
  return {
    ...manage,
    ...control,
    tabStateDb: () => workspace.stateDb,
    log: (line) => workspace.log(line),
    hasProjectFolder: () => localFolders().length > 0,
    async pick<T>(items: PickItem<T>[], title: string, placeholder: string) {
      type Item = vscode.QuickPickItem & { value?: T };
      const picked = await vscode.window.showQuickPick<Item>(
        items.map((item) =>
          item.separator
            ? { label: item.label, kind: vscode.QuickPickItemKind.Separator }
            : {
                label: item.label,
                description: item.description,
                detail: item.detail,
                iconPath: icon(item.icon),
                value: item.value,
              },
        ),
        { title, placeHolder: placeholder, matchOnDescription: true },
      );
      return picked?.value;
    },
    claudeInstalled,
    workspaceDirs() {
      return localFolders().map((f) => f.uri.fsPath);
    },
    claudeTabsNotUsing(dir) {
      return tabs.notUsing(dir, true).map(([tab, started]) => claudeTab(tab, started));
    },
    unstartedClaudeTabs() {
      return tabs.unstarted().map((tab) => claudeTab(tab, undefined));
    },
    async closeClaudeTabs(list) {
      const closing = tabs.byIds(list.map((tab) => tab.id));
      if (closing.length === 0) return;
      await vscode.window.tabGroups.close(closing);
      // Let the Claude Code extension release those conversations first.
      await new Promise((resolve) => setTimeout(resolve, 400));
    },
    async openClaude(sessionId) {
      const message = sessionId ? settings().get<string>("continueMessage", "") : undefined;
      const link = claudeLink(vscode.env.uriScheme, sessionId, message);
      await vscode.env.openExternal(vscode.Uri.parse(link));
    },
    async reloadWindow() {
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    },
    sessionTerminalsOpen,
    notify(message) {
      vscode.window.setStatusBarMessage(`$(check) ${message}`, 3000);
    },
    async confirm(message, action) {
      return (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action;
    },
    async info(message, ...actions) {
      return vscode.window.showInformationMessage(message, ...actions);
    },
    async error(message, ...actions) {
      return vscode.window.showErrorMessage(message, ...actions);
    },
    withProgress(title, task) {
      return Promise.resolve(
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, () =>
          task(),
        ),
      );
    },
  };
}

/** What the status bar item needs of this window's account. */
interface StatusSource {
  win: WindowAccount;
  inUse(): InUse;
  /** The default account's login, when known. */
  root(): RootAccount | undefined;
  /** Accounts as the helper just reported them. */
  accounts(accounts: BridgeAccount[]): void;
}

/** The account Claude Code uses here; warns while something still uses another. */
class AccountStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(
    "claudeSwitch.account",
    vscode.StatusBarAlignment.Right,
    100,
  );
  private generation = 0;
  /** Clicking moves what still uses another account to this one. */
  fixFor: string | undefined;
  /** Project settings that were reported as unusable, once each. */
  private readonly warned = new Set<string>();
  /** Whether what runs at startup was compared with the account yet. */
  private startupChecked = false;

  constructor(
    private readonly helper: Helper,
    private readonly tabs: ClaudeTabs,
    private readonly source: StatusSource,
  ) {
    this.item.name = "Claude Code Account";
    this.item.command = "claudeSwitch.statusBarClicked";
  }

  async refresh(): Promise<void> {
    const generation = ++this.generation;
    let accounts: BridgeAccount[] | undefined;
    let open: BridgeOpenConversation[] = [];
    try {
      await this.helper.ensureRunning();
      accounts = await this.helper.accounts();
      open = await openInWindow(this.helper);
    } catch (err) {
      if (!(err instanceof HelperError)) throw err;
    }
    if (generation !== this.generation) return;
    // The accounts may name this window's project account (by email).
    if (accounts) this.source.accounts(accounts);
    const used = this.source.inUse();
    const effective = this.source.win.effective;
    const rejected = effective.rejected;
    if (rejected) this.warnRejected(rejected.binding.value, rejected.reason);
    if (!settings().get<boolean>("showStatusBar", true)) {
      this.item.hide();
      return;
    }
    const isDefault = used.dir === undefined;
    const root = this.source.root();
    const current = accounts ? accountFor(accounts, used.dir) : undefined;
    const removed =
      accounts !== undefined &&
      !current &&
      used.dir !== undefined &&
      isClaudeSwitchProfile(used.dir);
    // Only tabs this extension saw open: it cannot tell for the others.
    const tabs = this.tabs.notUsing(used.dir, false).map(([, started]) => started);
    // Conversations here on another account: all of them when the folder in
    // use is not a Claude Switch account.
    const elsewhere = openNotUsing(
      open,
      current?.id ?? (used.dir === undefined ? null : undefined),
    );
    const sidebar = inSidebar(elsewhere, this.tabs.notUsing(used.dir, true));
    const stale = tabs.length > 0 || sidebar;
    this.fixFor = stale ? (current?.id ?? (isDefault ? DEFAULT_ID : undefined)) : undefined;

    const name = isDefault ? "Default" : (current?.name ?? "Claude");
    const warn = removed || stale || rejected !== undefined;
    const glyph = warn ? "$(warning)" : used.source === "project" ? "$(folder)" : "$(account)";
    this.item.text = `${glyph} ${name}`;
    this.item.backgroundColor = warn
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    const detail = isDefault ? root?.email : current?.detail;
    const lines = [
      `Claude Code: ${describeInUse(used, current, accounts)}${detail ? ` (${detail})` : ""}`,
      sourceLine(used, effective),
    ];
    if (rejected) lines.push(`${rejected.reason} The global account applies.`);
    if (effective.missing) {
      lines.push("The account chosen for every window was removed from Claude Switch.");
    }
    if (removed) lines.push("This account was removed from Claude Switch.");
    if (stale && accounts) {
      const other = tabsAccountName(sidebar ? openAccounts(elsewhere, accounts) : tabs, accounts);
      const fix = this.fixFor ? " Click to switch it." : " Click to switch account.";
      lines.push(`${stillUsingMessage(tabs.length, sidebar, other)}${fix}`);
    } else {
      lines.push(accounts ? "Click to switch account." : "Claude Switch is not running.");
    }
    this.item.tooltip = lines.join("\n");
    this.item.show();
    if (stale && accounts && !this.startupChecked && used.source !== "window") {
      this.offerReload(
        name,
        tabsAccountName(sidebar ? openAccounts(elsewhere, accounts) : tabs, accounts),
      );
    }
    this.startupChecked = true;
  }

  /**
   * Claude Code was quicker than this extension at startup, or another window
   * switched: a Claude process still runs with another account than the one
   * this window now uses. Said once, with what fixes it.
   */
  private offerReload(name: string, other: string): void {
    const MOVE = "Move Conversations";
    const RELOAD_WINDOW = "Reload Window";
    void vscode.window
      .showWarningMessage(
        `Claude Code in this window still runs with ${other}, but this window uses ${name}.`,
        ...(this.fixFor ? [MOVE] : []),
        RELOAD_WINDOW,
      )
      .then((action) => {
        if (action === MOVE) void vscode.commands.executeCommand("claudeSwitch.statusBarClicked");
        if (action === RELOAD_WINDOW) {
          void vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      });
  }

  /** Says once that a project's settings name an account that cannot be used. */
  private warnRejected(value: string, reason: string): void {
    const key = `${value}|${reason}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    const CHOOSE = "Choose Account…";
    void vscode.window
      .showWarningMessage(`${reason} Claude Switch uses the global account instead.`, CHOOSE)
      .then((action) => {
        if (action === CHOOSE) {
          void vscode.commands.executeCommand("claudeSwitch.useAccountForProject");
        }
      });
  }

  dispose(): void {
    this.item.dispose();
  }
}

/** Where the account in use comes from, as a tooltip line. */
function sourceLine(used: InUse, effective: { binding?: { file: string } }): string {
  switch (used.source) {
    case "project":
      return effective.binding
        ? `Set by this project: .claude/${effective.binding.file}`
        : "Set by this project";
    case "global":
      return "Chosen for every window without a project account";
    case "settings":
      return "Set by claudeCode.environmentVariables, which overrides Claude Switch";
    case "window":
      return "This window's own account";
    case "default":
      return "Claude Code's default login";
  }
}

async function showAccounts(): Promise<void> {
  await vscode.commands.executeCommand("claudeSwitch.accounts.focus");
}

function claudeInstalled(): boolean {
  return vscode.extensions.getExtension(CLAUDE_EXTENSION) !== undefined;
}

/** Calls `fn` once events stop arriving for a moment. */
function debounced(fn: () => void, ms = 150): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

/** The helper inside the extension; `CLAUDE_SWITCH_HELPER` for development. */
function helperPath(context: vscode.ExtensionContext): string {
  const override = process.env.CLAUDE_SWITCH_HELPER;
  if (override) return override;
  const bundled = context.asAbsolutePath(path.join("bin", "claude-switch-helper"));
  // A .vsix does not always keep the executable bit.
  try {
    fs.accessSync(bundled, fs.constants.X_OK);
  } catch {
    try {
      fs.chmodSync(bundled, 0o755);
    } catch {
      // Starting it then reports the problem.
    }
  }
  return bundled;
}

/** Every command, so non-macOS and remote windows can explain themselves. */
const COMMANDS = [
  "claudeSwitch.switchAccount",
  "claudeSwitch.statusBarClicked",
  "claudeSwitch.useAccount",
  "claudeSwitch.useAccountForProject",
  "claudeSwitch.addAccount",
  "claudeSwitch.signIn",
  "claudeSwitch.editAccount",
  "claudeSwitch.removeAccount",
  "claudeSwitch.newSession",
  "claudeSwitch.continueConversation",
  "claudeSwitch.perWindow",
  "claudeSwitch.refresh",
  "claudeSwitch.chooseClaudeExecutable",
  "claudeSwitch.showDiagnostics",
  "claudeSwitch.showLog",
];

/**
 * Offers to uninstall an earlier copy of this extension, which registers the
 * same commands and buttons.
 */
function offerToRemoveLegacy(): void {
  const legacy = LEGACY_EXTENSIONS.find((id) => vscode.extensions.getExtension(id));
  if (!legacy) return;
  void (async () => {
    const action = await vscode.window.showWarningMessage(
      "An older Claude Switch extension is also installed. Uninstall it?",
      "Uninstall",
    );
    if (action !== "Uninstall") return;
    await vscode.commands.executeCommand("workbench.extensions.uninstallExtension", legacy);
    const reload = await vscode.window.showInformationMessage(
      "Reload the window to finish.",
      "Reload Window",
    );
    if (reload) await vscode.commands.executeCommand("workbench.action.reloadWindow");
  })();
}

export function activate(context: vscode.ExtensionContext): void {
  // Before registering commands: the earlier copy may hold the same ones.
  offerToRemoveLegacy();
  // Profiles live on this Mac; in a remote window Claude Code runs elsewhere.
  if (vscode.env.remoteName !== undefined || process.platform !== "darwin") {
    const reason =
      process.platform === "darwin"
        ? "Claude Switch works in local windows only."
        : "Claude Switch works on macOS only.";
    for (const id of COMMANDS) {
      context.subscriptions.push(
        vscode.commands.registerCommand(id, () => vscode.window.showInformationMessage(reason)),
      );
    }
    return;
  }

  const output = vscode.window.createOutputChannel("Claude Switch", { log: true });
  const manifest: unknown = context.extension.packageJSON;
  const version =
    isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : "";
  const helper = new Helper(
    () => spawnHelper(helperPath(context), version),
    (line) => output.info(line),
  );

  // The account of this window, set up before anything here waits for
  // something: the Claude Code extension reads the environment when it starts
  // a process.
  const terminals = context.environmentVariableCollection;
  terminals.description = "Claude Switch: the account this window uses for Claude Code";
  const win = new WindowAccount(process.env, terminals);
  const store = new SelectionStore(undefined, (line) => output.info(line));
  const projects = new ProjectBindings((line) => output.info(line));
  const inUse = () => inUseOf(win);
  /** Takes the selection file and the project settings into account. */
  const reapply = () => {
    win.update({ global: store.read(), binding: projects.current()?.binding });
  };
  win.update({
    global: store.read(),
    binding: projects.current()?.binding,
    accounts: parseAccounts(context.globalState.get<unknown>(ACCOUNTS_CACHE)),
  });
  /**
   * An account chosen the old way (by a version of this extension, or the
   * desktop app) is a `CLAUDE_CONFIG_DIR` in the setting every window
   * obeys: it becomes the selection, and leaves the setting.
   */
  const adoptSetting = () => {
    const config = vscode.workspace.getConfiguration(CLAUDE_SECTION);
    const plan = planSettingMigration(config.get<unknown>(ENV_SETTING), win.selection.accounts);
    if (plan?.adopt === undefined) return;
    try {
      // Other windows are told by the write; not again for what they know.
      if (store.read() !== plan.adopt) store.write(plan.adopt);
    } catch (err) {
      output.error(`could not save the selection: ${String(err)}`);
      return;
    }
    win.update({ global: plan.adopt });
    output.info(`adopted the account in claudeCode.environmentVariables (${plan.adopt})`);
    removeSettingEntry().catch((err: unknown) => {
      output.error(`could not remove CLAUDE_CONFIG_DIR from the setting: ${String(err)}`);
    });
  };

  const tabs = new ClaudeTabs(inUse);
  const accountsView = new AccountsView(helper, inUse);
  const status = new AccountStatus(helper, tabs, {
    win,
    inUse,
    root: () => accountsView.root,
    accounts: (accounts) => {
      void context.globalState.update(ACCOUNTS_CACHE, accounts);
      win.update({ accounts });
    },
  });

  let warnedOverride: string | undefined;
  /** A `CLAUDE_CONFIG_DIR` in the setting beats the account chosen here: say so. */
  const warnOverride = () => {
    const dir = settingOverride();
    if (dir === undefined || warnedOverride === dir) return;
    warnedOverride = dir;
    const REMOVE = "Remove Entry";
    void vscode.window
      .showWarningMessage(
        `The Claude Code setting claudeCode.environmentVariables sets CLAUDE_CONFIG_DIR to ${dir}, which overrides the account chosen in Claude Switch.`,
        REMOVE,
      )
      .then(async (action) => {
        if (action === REMOVE) await removeSettingEntry();
      });
  };
  const control: WindowControl = {
    inUse,
    async setSelection(accountId) {
      store.write(accountId);
      win.update({ global: accountId });
      warnOverride();
    },
    projectBinding() {
      const effective = win.effective;
      return effective.source === "project" && effective.binding
        ? { accountId: effective.accountId, file: bindingPath(effective.binding) }
        : undefined;
    },
    async setProjectAccount(value) {
      const folder = await pickFolder();
      if (folder === undefined) return "failed";
      if (folder === null) {
        await vscode.window.showErrorMessage(
          "Open a folder first: a project's account is saved in its .claude folder.",
        );
        return "failed";
      }
      const OPEN = "Open File";
      if (value === null && readBinding(folder)?.file === "settings.json") {
        // A team may share settings.json: not Claude Switch's to change.
        void vscode.window
          .showWarningMessage(
            "This project's account is set in .claude/settings.json, which Claude Switch does not change. Remove env.CLAUDE_SWITCH_ACCOUNT there, or choose an account for this project.",
            OPEN,
          )
          .then((action) => {
            if (action === OPEN) {
              void vscode.window.showTextDocument(
                vscode.Uri.file(path.join(folder, ".claude", "settings.json")),
              );
            }
          });
        return "failed";
      }
      const result = writeBinding(folder, value ?? undefined);
      if (!result.ok) {
        void vscode.window.showErrorMessage(result.reason, OPEN).then((action) => {
          if (action === OPEN) void vscode.window.showTextDocument(vscode.Uri.file(result.file));
        });
        return "failed";
      }
      projects.reload();
      reapply();
      warnOverride();
      return result.changed ? "written" : "unchanged";
    },
  };

  // Filled in below; the switcher's host needs the actions and vice versa.
  let actions: Actions | undefined;
  const switcher = new Switcher(
    helper,
    createHost(
      tabs,
      {
        addAccount: async () => actions?.addAccount(),
        signIn: async (id) => (await actions?.signInById(id)) ?? false,
      },
      control,
      {
        // `<workspaceStorage>/<hash>/<this extension>` sits next to the
        // `state.vscdb` Claude Code's tab record is in.
        stateDb: context.storageUri
          ? path.join(path.dirname(context.storageUri.fsPath), "state.vscdb")
          : undefined,
        log: (line) => output.info(line),
      },
    ),
  );
  const all = new Actions(helper, accountsView, switcher, {
    continueMessage: () => settings().get<string>("continueMessage", "") || undefined,
    claudeInstalled,
  });
  actions = all;

  const refresh = debounced(() => {
    void accountsView.refresh();
    void status.refresh();
  });
  const onChange = (scope: ChangeScope) => {
    if (scope === "accounts" || scope === "settings" || scope === "system") refresh();
  };
  const run =
    (task: (node?: Node) => Promise<unknown>) =>
    (node?: Node): Promise<void> =>
      all.guard(() => task(node));
  const switched = (task: (node?: Node) => Promise<unknown>) =>
    run(async (node) => {
      await task(node);
      await status.refresh();
    });

  context.subscriptions.push(
    output,
    { dispose: () => helper.dispose() },
    tabs,
    status,
    accountsView,
    projects,
    store.watch(reapply),
    win.onDidChange(() => refresh()),
    projects.changed.event(reapply),
    vscode.window.registerTreeDataProvider("claudeSwitch.accounts", accountsView),
    helper.on("changed", onChange),
    helper.on("show", () => void showAccounts()),
    helper.on("exited", ({ code, started }) => {
      output.warn(`helper exited (code ${code ?? "none"})`);
      // A helper that could not start would only fail again, over and over;
      // the requests that started it already show why.
      if (started) refresh();
    }),
    vscode.commands.registerCommand(
      "claudeSwitch.switchAccount",
      switched(() => switcher.run()),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.statusBarClicked",
      switched(() => (status.fixFor ? switcher.switchTo(status.fixFor) : switcher.run())),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.useAccount",
      switched((n) => all.useAccount(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.useAccountForProject",
      switched((n) => all.useAccountForProject(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.perWindow",
      switched(() => switcher.perWindow()),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.addAccount",
      run(() => all.addAccount()),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.signIn",
      run((n) => all.signIn(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.editAccount",
      run((n) => all.editAccount(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.removeAccount",
      run((n) => all.removeAccount(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.newSession",
      run((n) => all.newSession(n)),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.continueConversation",
      switched(() => all.continueConversation()),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.refresh",
      run(async () => {
        await helper.sync().catch(() => undefined);
        await all.checkAll();
        reapply();
        refresh();
      }),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.chooseClaudeExecutable",
      run(() => all.chooseClaudeExecutable()),
    ),
    vscode.commands.registerCommand(
      "claudeSwitch.showDiagnostics",
      run(() => all.showDiagnostics()),
    ),
    vscode.commands.registerCommand("claudeSwitch.showLog", () => output.show()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${CLAUDE_SECTION}.${ENV_SETTING}`)) {
        // The desktop app (or the user) may have put an account there.
        adoptSetting();
        refresh();
      } else if (e.affectsConfiguration("claudeSwitch")) {
        refresh();
      }
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) return;
      // The app, or another window's helper, may have changed something, and
      // so may a file watcher have missed something.
      helper.sync().catch(() => undefined);
      projects.reload();
      reapply();
      void status.refresh();
    }),
    tabs.changed.event(() => void status.refresh()),
  );
  // Only now: when another copy of this extension still holds the same
  // commands, registering them throws and this one never ran, so it must not
  // have moved the setting's account to the selection either.
  adoptSetting();
  helper.ensureRunning().catch((err: unknown) => {
    output.error(`Claude Switch's helper did not start: ${String(err)}`);
  });
  refresh();
}

export function deactivate(): void {}
