/**
 * Switching the account Claude Code's extension uses, in one step: pick an
 * account, and the conversations open in this window follow it. Editor APIs
 * come in through `SwitcherHost` so the flow can be tested without VS Code.
 *
 * A Claude tab, and Claude's sidebar, keep the account they started with
 * until they restart. So a switch copies each conversation open here on
 * another account to the new one, closes its tab and reopens it with the new
 * account. The sidebar cannot be closed: the window reloads instead, and it
 * reopens its conversation with the new account.
 *
 * Not every tab has a process. After a window reload only the visible tab of
 * each editor group starts one; the others wait until they are clicked, and
 * then start with the account the window uses by then. So a switch leaves
 * those tabs alone, as long as their conversations (which Claude Code
 * remembers, see `Helper.tabSessions`) were copied too. When some tab's
 * conversation cannot be told, it asks before closing anything.
 *
 * Processes keep writing to a conversation until they exit, so the copy made
 * before the switch is made again once the old processes are gone.
 *
 * Besides the accounts, the list offers the built-in default account (Claude
 * Code with no `CLAUDE_CONFIG_DIR`), and an account can be chosen for one
 * project only: it is then saved in the project's Claude settings and wins
 * over the account every window follows.
 */
import * as path from "node:path";

import {
  accountFor,
  DEFAULT_ID,
  DEFAULT_NAME,
  formatAgo,
  isClaudeSwitchProfile,
  isDuplicateStatus,
  mergeConversations,
  sameConfigDir,
  type InUse,
} from "./accounts";
import { bindingValueFor } from "./binding";
import type { BridgeAccount } from "./bindings/BridgeAccount";
import type { BridgeConversation } from "./bindings/BridgeConversation";
import type { BridgeOpenConversation } from "./bindings/BridgeOpenConversation";
import type { BridgeTabSession } from "./bindings/BridgeTabSession";
import type { RootAccount } from "./bindings/RootAccount";
import { HelperError, type Helper } from "./helper";
import { defaultAccount } from "./model";

/** What the switcher asks of Claude Switch's helper. */
export type SwitcherBackend = Pick<
  Helper,
  | "ensureRunning"
  | "accounts"
  | "rootAccount"
  | "conversations"
  | "openConversations"
  | "tabSessions"
  | "handOver"
>;

/** Where an account is chosen: for every window, or for this project only. */
export type Scope = "global" | "project";

export type Conversation = BridgeConversation & { directory: string };

export interface PickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  /** An account color (`blue`, …) or a codicon name. */
  icon?: { color: string } | { codicon: string };
  separator?: boolean;
  value?: T;
}

/**
 * The folder a Claude tab started with: a path, `null` for Claude Code's
 * default (`~/.claude`), or `undefined` when not known.
 */
export type TabAccount = string | null | undefined;

/** A Claude tab of this window. */
export interface ClaudeTab {
  /**
   * The folder its process started with; `undefined` when not known, and for
   * a tab that has not started one.
   */
  account: TabAccount;
  /** The label the editor shows. Tabs can share one. */
  label: string;
  /** Identifies the tab to the host, which closes it. */
  readonly id: number;
}

export interface SwitcherHost {
  pick<T>(items: PickItem<T>[], title: string, placeholder: string): Promise<T | undefined>;
  inUse(): InUse;
  /**
   * Makes every window without a project account follow `accountId` (an
   * account id or `default`; `null` for each window's own account), and this
   * one now.
   */
  setSelection(accountId: string | null): Promise<void>;
  /**
   * The account this window's project settings name and that is in use (not
   * one that could not be used), and the settings file that names it.
   */
  projectBinding(): { accountId: string | null; file: string } | undefined;
  /** This window has a folder that can name an account. */
  hasProjectFolder(): boolean;
  /**
   * Names `value` (an email, an account id or `default`) as this project's
   * account in its Claude settings, or removes the name for `null`. Says why
   * itself when it cannot.
   */
  setProjectAccount(value: string | null): Promise<"written" | "unchanged" | "failed">;
  /** Local workspace folders, where the Claude Code extension starts Claude. */
  workspaceDirs(): string[];
  /**
   * Claude tabs in this window that were shown since the window opened, so
   * their process runs, and did not start with `dir` (`undefined`: the
   * default account).
   */
  claudeTabsNotUsing(dir: string | undefined): ClaudeTab[];
  /**
   * Claude tabs restored with the window and not shown since: they have no
   * process, and start one with the account then in use when they are.
   */
  unstartedClaudeTabs(): ClaudeTab[];
  /** Closes these tabs. */
  closeClaudeTabs(tabs: readonly ClaudeTab[]): Promise<void>;
  /**
   * Where Claude Code remembers this window's tabs (the workspace's
   * `state.vscdb`), if this window has a workspace.
   */
  tabStateDb(): string | undefined;
  /** Adds a line to the log the user can open. */
  log(line: string): void;
  /** Opens the Claude Code extension's link in this window. */
  openClaude(sessionId?: string): Promise<void>;
  /** Reloads this window, which restarts every Claude tab and the sidebar. */
  reloadWindow(): Promise<void>;
  /** Claude Switch terminals are running here (a reload would end them). */
  sessionTerminalsOpen(): boolean;
  /** A short confirmation that goes away by itself. */
  notify(message: string): void;
  /**
   * Asks what has to be answered before anything goes on: a dialog with
   * `action` and Cancel, which is what dismissing it also answers. True for
   * `action`.
   */
  confirm(message: string, action: string): Promise<boolean>;
  info(message: string, ...actions: string[]): Promise<string | undefined>;
  error(message: string, ...actions: string[]): Promise<string | undefined>;
  withProgress<T>(title: string, task: () => Promise<T>): Promise<T>;
  /** The Claude Code extension is installed here. */
  claudeInstalled(): boolean;
  /** Adds an account (asks for its name). */
  addAccount(): Promise<void>;
  /** Signs an account in; true once it is. */
  signIn(accountId: string): Promise<boolean>;
}

type Choice =
  | { kind: "account"; account: BridgeAccount }
  | { kind: "add" }
  | { kind: "project" }
  | { kind: "global" };

export const SIGN_IN = "Sign In";
export const ADD_ACCOUNT = "Add Account";
export const RELOAD = "Reload Window";
export const THIS_PROJECT = "This Project";
export const OTHER_WINDOWS = "Other Windows";
/** How long closed tabs' processes get to exit. */
const SETTLE_MS = 3000;
const SETTLE_STEP_MS = 200;

/** The account of an open conversation: `null` for the default account. */
const openId = (account: BridgeAccount): string | null =>
  account.id === DEFAULT_ID ? null : account.id;

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Conversations open in this window's Claude tabs and sidebar. The Claude
 * Code extension starts their processes from the window's extension host,
 * which runs this extension too. Empty when Claude Switch cannot tell.
 */
export function openInWindow(
  backend: Pick<SwitcherBackend, "openConversations">,
): Promise<BridgeOpenConversation[]> {
  return backend.openConversations(process.pid).catch(() => []);
}

/**
 * The open conversations that run with another account than `accountId`
 * (`null` for the default account; `undefined` matches none).
 */
export function openNotUsing(
  open: readonly BridgeOpenConversation[],
  accountId: string | null | undefined,
): BridgeOpenConversation[] {
  return open.filter((c) => c.accountId !== accountId);
}

/** The folders open conversations run with, as `tabsAccountName` takes them. */
export function openAccounts(
  open: readonly BridgeOpenConversation[],
  accounts: readonly BridgeAccount[],
): TabAccount[] {
  return open.map((c) =>
    c.accountId === null ? null : accounts.find((a) => a.id === c.accountId)?.configDir,
  );
}

/**
 * True when some of `open` (the conversations running on another account) is
 * not in one of the `tabs`: it is in Claude's sidebar. `tabs` are the tabs
 * that could hold a running conversation, those shown since the window
 * opened; a restored tab nobody clicked has no process, and counted here it
 * would hide the sidebar.
 */
export function inSidebar(open: readonly unknown[], tabs: readonly unknown[]): boolean {
  return open.length > tabs.length;
}

/** A conversation to bring along: where it is, and the folder it runs in. */
type Moving = BridgeOpenConversation;

/** A conversation that could not be copied because the target continued it. */
interface Copied {
  conversation: Moving;
  conflict?: HelperError;
}

export const SWITCH_ANYWAY = "Switch anyway";
export const CANCEL_SWITCH = "Cancel switch";
/** The button that goes on without one conversation, which stays on `account`. */
export const skipConversation = (account: string): string =>
  `Skip this conversation (keep it in ${account})`;

/** Asked when tabs' conversations cannot be told, so they could not be moved. */
export function unstartedMessage(count: number, account: string): string {
  return count === 1
    ? `1 Claude tab hasn't started since the window opened, so its conversation can't be moved. Click it once and switch again, or switch anyway (that tab closes; its conversation stays in ${account}).`
    : `${count} Claude tabs haven't started since the window opened, so their conversations can't be moved. Click each once and switch again, or switch anyway (those tabs close; their conversations stay in ${account}).`;
}

/** Which tabs stay open when conversations were skipped. */
export interface Kept {
  /** Nothing can be closed: a skipped conversation's tab cannot be told. */
  all: boolean;
  /** Tabs with these labels stay. */
  labels: ReadonlySet<string>;
}

/**
 * A skipped conversation keeps running with the old account, so its tab must
 * stay open. Tabs are told apart by their label, which Claude Code records as
 * the conversation's title and which can repeat: every tab with the label of
 * a skipped conversation stays, and so do the conversations that have it.
 * When some title is not known the tabs cannot be told apart at all, and
 * none is closed.
 */
export function keptWhenSkipping(
  skipped: ReadonlySet<string>,
  live: readonly BridgeOpenConversation[],
  titles: ReadonlyMap<string, string>,
): Kept {
  if (skipped.size === 0) return { all: false, labels: new Set() };
  const unknown =
    [...skipped].some((id) => !titles.has(id)) || live.some((c) => !titles.has(c.sessionId));
  const labels = new Set<string>();
  for (const id of skipped) {
    const title = titles.get(id);
    if (title !== undefined) labels.add(title);
  }
  return { all: unknown, labels };
}

const shortId = (sessionId: string): string => sessionId.slice(0, 8);

/**
 * How the account in use reads in titles and tooltips. `accounts` is
 * `undefined` when Claude Switch could not be asked.
 */
export function describeInUse(
  inUse: InUse,
  current: BridgeAccount | undefined,
  accounts?: readonly BridgeAccount[],
): string {
  if (current) return current.name;
  if (inUse.dir === undefined) return "Claude Code's default account";
  if (accounts && inUse.dir && isClaudeSwitchProfile(inUse.dir)) {
    return "an account removed from Claude Switch";
  }
  return "a folder that is not a Claude Switch account";
}

/** One name for the account(s) a set of tabs uses, for messages. */
export function tabsAccountName(
  tabs: readonly TabAccount[],
  accounts: readonly BridgeAccount[],
): string {
  const names = new Set(
    tabs.map((dir) => {
      if (dir === null) return "Claude Code's default account";
      return dir === undefined ? undefined : accountFor(accounts, dir)?.name;
    }),
  );
  const [only] = names;
  return names.size === 1 && only !== undefined ? only : "another account";
}

/** "2 Claude tabs still use Work." or "The Claude sidebar still uses Work." */
export function stillUsingMessage(tabs: number, sidebar: boolean, name: string): string {
  const parts = [
    ...(sidebar ? ["The Claude sidebar"] : []),
    ...(tabs > 0 ? [tabs === 1 ? "a Claude tab" : `${tabs} Claude tabs`] : []),
  ];
  const where = parts.join(" and ");
  const one = parts.length === 1 && (sidebar || tabs === 1);
  return `${where.charAt(0).toUpperCase()}${where.slice(1)} still ${one ? "uses" : "use"} ${name}.`;
}

export class Switcher {
  constructor(
    private readonly bridge: SwitcherBackend,
    private readonly host: SwitcherHost,
    private readonly sleep: (ms: number) => Promise<void> = delay,
  ) {}

  /** Shows an error, offering to sign in where that helps. */
  private async fail(err: unknown, accountId?: string): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const signIn = err instanceof HelperError && err.kind === "authRequired" && accountId;
    const action = await this.host.error(message, ...(signIn ? [SIGN_IN] : []));
    if (action === SIGN_IN && accountId) await this.host.signIn(accountId);
  }

  /**
   * The accounts and the default account's login, once Claude Code's
   * extension is there; `undefined` after saying what is missing. `all` has
   * the default account first.
   */
  private async load(): Promise<
    { accounts: BridgeAccount[]; root: RootAccount | undefined; all: BridgeAccount[] } | undefined
  > {
    if (!this.host.claudeInstalled()) {
      await this.host.error("Install Claude Code's VS Code extension first.");
      return undefined;
    }
    try {
      await this.bridge.ensureRunning();
      const accounts = await this.bridge.accounts();
      // An older helper does not know the default account's login.
      const root = await this.bridge.rootAccount().catch(() => undefined);
      return { accounts, root, all: [defaultAccount(root), ...accounts] };
    } catch (err) {
      await this.fail(err);
      return undefined;
    }
  }

  /** The id of the account in use, `default` for none. */
  private currentId(accounts: readonly BridgeAccount[]): string | undefined {
    const dir = this.host.inUse().dir;
    return dir === undefined ? DEFAULT_ID : accountFor(accounts, dir)?.id;
  }

  /** The accounts as picker items; `marker` is what the current one is called. */
  private accountItems(
    all: readonly BridgeAccount[],
    currentId: string | undefined,
    marker: string,
  ): PickItem<Choice>[] {
    return all.map((account) => {
      const duplicate = isDuplicateStatus(account.status);
      const state =
        account.id === currentId
          ? marker
          : duplicate || !account.signedIn
            ? account.status
            : undefined;
      return {
        label: account.name,
        description: [account.detail, state].filter(Boolean).join(" · "),
        icon: duplicate ? { codicon: "warning" } : { color: account.color },
        value: { kind: "account" as const, account },
      };
    });
  }

  /** Picks an account and switches to it. */
  async run(): Promise<void> {
    const loaded = await this.load();
    if (!loaded) return;
    const bound = this.host.projectBinding();
    const choice = await this.host.pick<Choice>(
      [
        ...this.accountItems(
          loaded.all,
          this.currentId(loaded.accounts),
          bound ? "current · this project" : "current",
        ),
        { label: "", separator: true },
        { label: "Add Account…", icon: { codicon: "add" }, value: { kind: "add" as const } },
        ...(this.host.hasProjectFolder()
          ? [
              {
                label: "Use Account for This Project…",
                icon: { codicon: "folder" },
                value: { kind: "project" as const },
              },
            ]
          : []),
      ],
      "Switch Claude Code account",
      "Claude Code in VS Code uses the account you choose",
    );
    if (!choice) return;
    if (choice.kind === "add") {
      await this.host.addAccount();
    } else if (choice.kind === "project") {
      await this.useForProject();
    } else if (choice.kind === "account") {
      await this.switchTo(choice.account.id);
    }
  }

  /**
   * Where `target` is to be used when this window's project already names
   * another account: asks. `undefined` when cancelled. Without such a name,
   * it is every window's.
   */
  private async chooseScope(
    target: BridgeAccount,
    all: readonly BridgeAccount[],
    elsewhere: boolean,
  ): Promise<Scope | "elsewhere" | undefined> {
    const bound = this.host.projectBinding();
    if (!bound || bound.accountId === target.id) return "global";
    const name = all.find((a) => a.id === bound.accountId)?.name ?? "another account";
    const picked = await this.host.info(
      `This project uses ${name} (${bound.file}). Use ${target.name} for…`,
      THIS_PROJECT,
      ...(elsewhere ? [OTHER_WINDOWS] : []),
    );
    if (picked === THIS_PROJECT) return "project";
    return picked === OTHER_WINDOWS ? "elsewhere" : undefined;
  }

  /** Picks the account this project uses (or the global one) and applies it. */
  async useForProject(accountId?: string): Promise<void> {
    if (!this.host.hasProjectFolder()) {
      await this.host.error(
        "Open a folder first: a project's account is saved in its .claude folder.",
      );
      return;
    }
    let id = accountId;
    if (id === undefined) {
      const loaded = await this.load();
      if (!loaded) return;
      const bound = this.host.projectBinding();
      const choice = await this.host.pick<Choice>(
        [
          ...this.accountItems(
            loaded.all,
            bound ? (bound.accountId ?? undefined) : undefined,
            "this project",
          ),
          { label: "", separator: true },
          {
            label: "Follow the global account",
            description: "Removes this project's account",
            icon: { codicon: "discard" },
            value: { kind: "global" as const },
          },
        ],
        "Use account for this project",
        "Saved in .claude/settings.local.json of this project's folder",
      );
      if (!choice) return;
      if (choice.kind === "global") {
        const result = await this.host.setProjectAccount(null);
        if (result !== "failed") {
          this.host.notify(
            result === "written"
              ? "This project follows the global account"
              : "This project already follows the global account",
          );
        }
        return;
      }
      if (choice.kind !== "account") return;
      id = choice.account.id;
    }
    await this.switchTo(id, "project");
  }

  /**
   * Makes Claude Code use `accountId`, moving the conversations open here on
   * another account along with it. `scope` is where: every window's account,
   * or this project's only; asked when this project names another account.
   */
  async switchTo(accountId: string, scope?: Scope): Promise<void> {
    const loaded = await this.load();
    let found = loaded?.all.find((a) => a.id === accountId);
    if (!loaded || !found) return;
    if (isDuplicateStatus(found.status)) {
      await this.host.error(
        `${found.name} cannot be used: ${found.status}. Sign it in with a different account, or remove it.`,
      );
      return;
    }
    // The default account signs in where Claude Code is, so it is not held back.
    if (found.id !== DEFAULT_ID && !found.signedIn) {
      if (!(await this.host.signIn(found.id))) return;
      found = (await this.bridge.accounts()).find((a) => a.id === accountId);
      if (!found?.signedIn) return;
    }
    const target = found;
    const chosen = scope ?? (await this.chooseScope(target, loaded.all, true));
    if (chosen === undefined) return;
    if (chosen === "elsewhere") {
      await this.host.setSelection(target.id);
      this.host.notify(`Claude Code: ${target.name} in other windows`);
      return;
    }
    await this.apply(target, loaded.all, chosen);
  }

  /**
   * Makes this window use `target` and brings its conversations along: those
   * running here with another account, those of tabs that have not started
   * yet, and `extra`, a conversation to open afterwards.
   */
  private async apply(
    target: BridgeAccount,
    all: readonly BridgeAccount[],
    chosen: Scope,
    extra?: Conversation,
  ): Promise<void> {
    const targetDir = target.id === DEFAULT_ID ? undefined : target.configDir;
    const targetId = openId(target);
    const switching = !sameConfigDir(this.host.inUse().dir, targetDir);
    const writeProject =
      chosen === "project" && this.host.projectBinding()?.accountId !== target.id;
    const tabs = this.host.claudeTabsNotUsing(targetDir);
    const hidden = this.host.unstartedClaudeTabs();
    const running = await openInWindow(this.bridge);
    const live = openNotUsing(running, targetId);
    const record = await this.rememberedTabs();
    this.host.log(
      `switch to ${target.name} (${targetId ?? DEFAULT_ID}) from ${this.currentName(all)}: ` +
        `${live.length} running conversation(s) on another account [${live.map((c) => shortId(c.sessionId)).join(", ")}], ` +
        `${tabs.length} Claude tab(s) started with another account, ${hidden.length} not started, ` +
        `Claude Code remembers ${record === undefined ? "nothing readable" : `${record.length} tab(s) [${record.map((t) => shortId(t.sessionId)).join(", ")}]`}`,
    );
    if (!extra && !switching && !writeProject && tabs.length === 0 && live.length === 0) {
      this.host.notify(`Claude Code already uses ${target.name}`);
      return;
    }

    // Tabs that have not started have no running conversation: the ones Claude
    // Code remembers are those it has no process for.
    const runningIds = new Set(running.map((c) => c.sessionId));
    const unrevived =
      hidden.length > 0 ? (record ?? []).filter((t) => !runningIds.has(t.sessionId)) : [];
    const unknownHidden = Math.max(0, hidden.length - unrevived.length);
    // A started tab with no running conversation is no better known.
    const unknown = unknownHidden + Math.max(0, tabs.length - live.length);
    let closeHidden = false;
    if (unknown > 0) {
      const anyway = await this.host.confirm(
        unstartedMessage(unknown, this.currentName(all)),
        SWITCH_ANYWAY,
      );
      this.host.log(
        `${unknown} Claude tab(s) could not be matched to a conversation: ${anyway ? "switching anyway" : "cancelled"}`,
      );
      if (!anyway) return;
      closeHidden = unknownHidden > 0;
    }

    const moving: Moving[] = [...live];
    if (unrevived.length > 0) {
      const known = await this.conversations();
      for (const tab of unrevived) {
        const c = known.find((k) => k.sessionId === tab.sessionId);
        if (c === undefined) {
          this.host.log(`${shortId(tab.sessionId)}: no conversation to copy`);
        } else if (c.accountId !== targetId) {
          moving.push({ sessionId: c.sessionId, accountId: c.accountId, directory: c.directory });
        }
      }
    }
    if (extra && !moving.some((c) => c.sessionId === extra.sessionId)) {
      moving.push({
        sessionId: extra.sessionId,
        accountId: extra.accountId,
        directory: extra.directory,
      });
    }

    const titles = new Map((record ?? []).map((t) => [t.sessionId, t.title]));
    const skipped = await this.handOver(target, all, moving, titles, extra?.sessionId);
    if (!skipped) return;

    if (chosen === "project") {
      if (
        writeProject &&
        (await this.host.setProjectAccount(bindingValueFor(target))) === "failed"
      ) {
        return;
      }
    } else if (switching) {
      await this.host.setSelection(target.id);
    }

    // Skipped conversations keep running with the old account, with their tabs.
    const keep = keptWhenSkipping(skipped, live, titles);
    const stays = (c: Moving): boolean => {
      const title = titles.get(c.sessionId);
      return skipped.has(c.sessionId) || (title !== undefined && keep.labels.has(title));
    };
    if (keep.all) {
      this.host.log("a skipped conversation's tab cannot be told: no tab is closed");
      this.host.notify(`Claude Code: ${target.name}`);
      return;
    }
    const moved = live.filter((c) => !stays(c));
    const closing = [...tabs, ...(closeHidden ? hidden : [])].filter(
      (t) => !keep.labels.has(t.label),
    );
    const started = closing.filter((t) => tabs.includes(t));
    let left = moved;
    if (closing.length > 0) {
      this.host.log(`closing ${closing.length} Claude tab(s)`);
      await this.host.closeClaudeTabs(closing);
      if (started.length > 0) {
        left = await this.leftOpen(
          target,
          new Set(live.filter(stays).map((c) => c.sessionId)),
          Math.max(0, moved.length - started.length),
        );
      }
    }
    if (left.length > 0) {
      this.host.log(
        `still running with another account: [${left.map((c) => shortId(c.sessionId)).join(", ")}]: the sidebar`,
      );
    }
    // The old processes are gone: what they wrote while exiting comes along.
    const closed = moved.filter((c) => !left.some((l) => l.sessionId === c.sessionId));
    const unsynced = await this.copyAgain(target, closed);
    const reopen = [
      ...(closeHidden
        ? unrevived
            .filter((t) => !skipped.has(t.sessionId) && !keep.labels.has(t.title))
            .map((t) => t.sessionId)
        : []),
      ...closed.map((c) => c.sessionId),
    ];
    if (
      extra &&
      !reopen.includes(extra.sessionId) &&
      !left.some((l) => l.sessionId === extra.sessionId)
    ) {
      reopen.push(extra.sessionId);
    }
    for (const sessionId of reopen) {
      this.host.log(`reopening ${shortId(sessionId)}`);
      await this.host.openClaude(sessionId);
    }
    if (unsynced.length > 0) {
      void this.host.error(
        `The last messages of ${unsynced.length === 1 ? "a conversation" : `${unsynced.length} conversations`} could not be copied to ${target.name}. ${unsynced.length === 1 ? "It was" : "They were"} moved as ${unsynced.length === 1 ? "it was" : "they were"} when you switched.`,
      );
    }
    if (left.length > 0 && (await this.reloadForSidebar(target))) return;
    this.host.notify(`Claude Code: ${target.name}${chosen === "project" ? " (this project)" : ""}`);
  }

  /**
   * Reloads the window so the Claude sidebar restarts with `target`; asks
   * first when that would end Claude Switch terminals. True if reloading.
   */
  private async reloadForSidebar(target: BridgeAccount): Promise<boolean> {
    if (this.host.sessionTerminalsOpen()) {
      const action = await this.host.info(
        `Reload the window to switch the Claude sidebar to ${target.name}? Claude Switch terminals will close.`,
        RELOAD,
      );
      if (action !== RELOAD) return false;
    }
    await this.host.reloadWindow();
    return true;
  }

  /** Uses each window's own account again (every window without a project account). */
  async perWindow(): Promise<void> {
    await this.host.setSelection(null);
    this.host.notify("Claude Code: each window's own account");
  }

  private async conversations(): Promise<Conversation[]> {
    const lists = await Promise.all(
      this.host.workspaceDirs().map(async (directory) => ({
        directory,
        conversations: await this.bridge.conversations(directory).catch(() => []),
      })),
    );
    return mergeConversations(lists);
  }

  /**
   * The conversations Claude Code's extension remembers for this window's
   * tabs, or `undefined` when they cannot be read (best effort: the record is
   * private to Claude Code).
   */
  private async rememberedTabs(): Promise<BridgeTabSession[] | undefined> {
    const stateDb = this.host.tabStateDb();
    if (stateDb === undefined) return undefined;
    try {
      return await this.bridge.tabSessions(stateDb);
    } catch (err) {
      this.host.log(`could not read the tabs Claude Code remembers: ${errorText(err)}`);
      return undefined;
    }
  }

  /** The account the window uses now, as a name. */
  private currentName(all: readonly BridgeAccount[]): string {
    const inUse = this.host.inUse();
    const current =
      inUse.dir === undefined ? all.find((a) => a.id === DEFAULT_ID) : accountFor(all, inUse.dir);
    return describeInUse(inUse, current, all);
  }

  /**
   * Copies conversations to `target` so it can resume them, once for each.
   * One nothing was written to yet has nothing to copy. A conversation the
   * target continued separately is reported, not thrown; any other error is.
   */
  private async copyTo(target: BridgeAccount, conversations: readonly Moving[]): Promise<Copied[]> {
    const done: Copied[] = [];
    const seen = new Set<string>();
    for (const c of conversations) {
      if (c.accountId === openId(target) || seen.has(c.sessionId)) continue;
      seen.add(c.sessionId);
      try {
        const { copied } = await this.bridge.handOver(
          c.directory,
          c.sessionId,
          c.accountId,
          target.id,
        );
        this.host.log(
          `${shortId(c.sessionId)}: ${copied ? "copied" : "already there"} (${c.accountId ?? DEFAULT_ID} to ${target.id})`,
        );
      } catch (err) {
        if (!(err instanceof HelperError)) throw err;
        if (err.kind === "notFound") {
          this.host.log(`${shortId(c.sessionId)}: nothing written yet, nothing to copy`);
        } else if (err.kind === "conflict") {
          this.host.log(`${shortId(c.sessionId)}: ${target.name} continued it separately`);
          done.push({ conversation: c, conflict: err });
        } else {
          throw err;
        }
      }
    }
    return done;
  }

  /**
   * Copies `conversations` ahead of the switch. A conversation `target`
   * continued separately is not moved over: asks, for each, to skip it (it
   * stays with its account, tab and all) or to cancel. The one in
   * `required` has to move. The skipped ones' IDs, or `undefined` when the
   * switch is over (cancelled, or an error shown).
   */
  private async handOver(
    target: BridgeAccount,
    all: readonly BridgeAccount[],
    conversations: readonly Moving[],
    titles: ReadonlyMap<string, string>,
    required?: string,
  ): Promise<Set<string> | undefined> {
    let copied: Copied[];
    try {
      copied = await this.host.withProgress(`Switching to ${target.name}…`, () =>
        this.copyTo(target, conversations),
      );
    } catch (err) {
      this.host.log(`could not copy: ${errorText(err)}`);
      await this.fail(err, target.id);
      return undefined;
    }
    const skipped = new Set<string>();
    for (const { conversation, conflict } of copied) {
      if (!conflict) continue;
      if (conversation.sessionId === required) {
        await this.fail(conflict, target.id);
        return undefined;
      }
      const title = titles.get(conversation.sessionId);
      const skip = skipConversation(
        conversation.accountId === null
          ? DEFAULT_NAME
          : (all.find((a) => a.id === conversation.accountId)?.name ?? "its account"),
      );
      const answer = await this.host.error(
        `${title === undefined ? `A conversation (${shortId(conversation.sessionId)})` : `“${title}”`} cannot move to ${target.name}. ${conflict.message}`,
        skip,
        CANCEL_SWITCH,
      );
      this.host.log(`${shortId(conversation.sessionId)}: ${answer ?? "dismissed"}`);
      if (answer !== skip) return undefined;
      skipped.add(conversation.sessionId);
    }
    return skipped;
  }

  /**
   * Copies the conversations again, now that the processes that ran them are
   * gone: they write their last lines as they exit. Not being able to is no
   * reason to stop; those that could not are returned.
   */
  private async copyAgain(
    target: BridgeAccount,
    conversations: readonly Moving[],
  ): Promise<Moving[]> {
    if (conversations.length === 0) return [];
    try {
      return (await this.copyTo(target, conversations)).map((c) => c.conversation);
    } catch (err) {
      this.host.log(`could not copy again: ${errorText(err)}`);
      return [...conversations];
    }
  }

  /**
   * The conversations still running here with another account than `target`
   * (those in `ignore` are meant to), once the processes of the closed tabs
   * had time to exit and no more than `expected` are left.
   */
  private async leftOpen(
    target: BridgeAccount,
    ignore: ReadonlySet<string>,
    expected: number,
  ): Promise<BridgeOpenConversation[]> {
    for (let waited = 0; ; waited += SETTLE_STEP_MS) {
      const left = openNotUsing(await openInWindow(this.bridge), openId(target)).filter(
        (c) => !ignore.has(c.sessionId),
      );
      if (left.length <= expected || waited >= SETTLE_MS) return left;
      await this.sleep(SETTLE_STEP_MS);
    }
  }

  /** Picks one of this workspace's conversations. */
  async pickConversation(): Promise<Conversation | undefined> {
    const conversations = await this.conversations();
    if (conversations.length === 0) {
      await this.host.info("This workspace has no Claude Code conversations yet.");
      return undefined;
    }
    // Which account holds each: a conversation without one is the default account's.
    const accounts = await this.bridge.accounts().catch(() => []);
    const holder = (id: string | null): string | undefined =>
      id === null ? DEFAULT_NAME : accounts.find((a) => a.id === id)?.name;
    return this.host.pick<Conversation>(
      conversations.map((c) => ({
        label: `Last active ${formatAgo(c.modifiedAt)}`,
        description: [formatSize(c.sizeBytes), path.basename(c.directory), holder(c.accountId)]
          .filter(Boolean)
          .join(" · "),
        icon: { codicon: "comment-discussion" },
        value: c,
      })),
      "Continue a conversation",
      "Choose a conversation from this workspace",
    );
  }

  /**
   * Continues `conversation` with `accountId` in Claude Code's panel: copies
   * it, switches, and reopens it there.
   */
  async continueInPanel(accountId: string, conversation: Conversation): Promise<void> {
    const loaded = await this.load();
    const target = loaded?.all.find((a) => a.id === accountId);
    if (!loaded || !target) return;
    if (isDuplicateStatus(target.status)) {
      await this.host.error(`${target.name} cannot be used: ${target.status}.`);
      return;
    }
    // The helper copies into the default account only while it is signed in.
    if (!target.signedIn && !(await this.host.signIn(target.id))) return;
    // This project's account would win over the one chosen here.
    const scope = await this.chooseScope(target, loaded.all, false);
    if (scope === undefined || scope === "elsewhere") return;
    await this.apply(target, loaded.all, scope, conversation);
  }
}

/** An error as one line for the log. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
