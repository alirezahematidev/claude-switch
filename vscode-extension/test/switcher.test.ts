import { describe, expect, it } from "vitest";

import { DEFAULT_ID, type InUse } from "../src/accounts";
import type { BridgeAccount } from "../src/bindings/BridgeAccount";
import type { BridgeConversation } from "../src/bindings/BridgeConversation";
import type { BridgeOpenConversation } from "../src/bindings/BridgeOpenConversation";
import type { BridgeTabSession } from "../src/bindings/BridgeTabSession";
import type { RootAccount } from "../src/bindings/RootAccount";
import { HelperError } from "../src/helper";
import {
  CANCEL_SWITCH,
  describeInUse,
  inSidebar,
  keptWhenSkipping,
  skipConversation,
  stillUsingMessage,
  SWITCH_ANYWAY,
  Switcher,
  tabsAccountName,
  unstartedMessage,
  type PickItem,
  type SwitcherBackend,
  type SwitcherHost,
  type TabAccount,
} from "../src/switcher";

const account = (id: string, name: string, extra: Partial<BridgeAccount> = {}): BridgeAccount => ({
  id,
  name,
  color: "blue",
  detail: `${name.toLowerCase()}@example.com`,
  configDir: `/Users/me/.claude-switch/profiles/${id}`,
  signedIn: true,
  status: "Signed in",
  ...extra,
});

const work = account("a", "Work");
const personal = account("b", "Personal", { color: "green" });
const expired = account("c", "Expired", { signedIn: false, status: "Sign-in required" });
const twin = account("d", "Twin", {
  detail: "work@example.com",
  signedIn: false,
  status: "Duplicate account",
});
const root: RootAccount = {
  signedIn: true,
  email: "me@home.example",
  orgName: null,
  authMethod: "claude.ai",
  status: "Signed in",
};

const latest: BridgeConversation = {
  sessionId: "5b1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d10",
  accountId: work.id,
  modifiedAt: new Date(Date.now() - 120_000).toISOString(),
  sizeBytes: 48_000,
};
const older: BridgeConversation = {
  sessionId: "9c1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d11",
  accountId: null,
  modifiedAt: new Date(Date.now() - 7_200_000).toISOString(),
  sizeBytes: 2_000,
};

/** A conversation only the record of Claude Code's tabs knows of. */
const third: BridgeConversation = {
  sessionId: "7d1f8a5e-3a0c-4c55-9a43-0f3f2b6a9d12",
  accountId: work.id,
  modifiedAt: new Date(Date.now() - 600_000).toISOString(),
  sizeBytes: 9_000,
};
const tabOf = (c: BridgeConversation, title: string): BridgeTabSession => ({
  sessionId: c.sessionId,
  title,
});
/** The first eight characters of a session ID, as the log shows them. */
const short = (c: BridgeConversation) => c.sessionId.slice(0, 8);

const site = "/Users/me/code/site";
const openOn = (
  conversation: BridgeConversation,
  accountId = conversation.accountId,
): BridgeOpenConversation => ({ sessionId: conversation.sessionId, accountId, directory: site });

interface Log {
  picks: { title: string; labels: string[]; items: PickItem<unknown>[] }[];
  /** What every window was told to follow (`null`: each window's own). */
  selections: (string | null)[];
  /** What was written as this project's account (`null`: removed). */
  projects: (string | null)[];
  opened: (string | undefined)[];
  /** The labels of the tabs each close took. */
  closed: string[][];
  /** Everything that happened to conversations and tabs, in order. */
  events: string[];
  /** What the switcher wrote to the log. */
  lines: string[];
  /** The state files it read Claude Code's tab record from. */
  reads: string[];
  /** Times it waited for processes to exit. */
  sleeps: number;
  messages: string[];
  /** The buttons each message offered. */
  buttons: string[][];
  notices: string[];
  handedOver: unknown[][];
  signedIn: string[];
  added: number;
  reloads: number;
}

/**
 * A fake editor that answers each quick pick with the item whose label
 * starts with the next entry in `answers`.
 */
function setup({
  answers,
  accounts = [work, personal, expired],
  conversations = [latest, older],
  inUse = { dir: work.configDir, source: "window" },
  otherTabs = [],
  tabLabels = [],
  hiddenTabs = [],
  remembered = [],
  stateDb = "/storage/workspace/state.vscdb",
  open = [],
  handOverError,
  handOverFails,
  messageAction,
  signInSucceeds = true,
  terminals = false,
  claudeInstalled = true,
  rootAccount = root,
  bound,
  projectFolder = true,
}: {
  answers: string[];
  accounts?: BridgeAccount[];
  conversations?: BridgeConversation[];
  inUse?: InUse;
  /** Claude tabs in the window still on another account (shown since it opened). */
  otherTabs?: TabAccount[];
  /** Their labels (`Tab 1`, `Tab 2`, … by default). */
  tabLabels?: string[];
  /** Labels of restored Claude tabs no one has shown yet: no process. */
  hiddenTabs?: string[];
  /**
   * What Claude Code remembers of the tabs; `null`: it cannot be read.
   */
  remembered?: BridgeTabSession[] | null;
  /** Where that is kept (`null`: this window has no workspace). */
  stateDb?: string | null;
  /**
   * Conversations open in the window's Claude processes, as Claude Switch
   * reports them on each call (the last answer repeats).
   */
  open?: BridgeOpenConversation[][];
  handOverError?: HelperError;
  /** Fails a hand-over: its arguments, and how many came before it. */
  handOverFails?: (args: unknown[], before: number) => HelperError | undefined;
  /** What every message is answered with: a button, or by its text. */
  messageAction?: string | ((message: string) => string | undefined);
  signInSucceeds?: boolean;
  /** Claude Switch terminals are open. */
  terminals?: boolean;
  claudeInstalled?: boolean;
  /** `null`: the helper cannot tell. */
  rootAccount?: RootAccount | null;
  /** This window's project names this account (`null` for the default). */
  bound?: { accountId: string | null; file: string };
  projectFolder?: boolean;
}) {
  const log: Log = {
    picks: [],
    selections: [],
    projects: [],
    opened: [],
    closed: [],
    events: [],
    lines: [],
    reads: [],
    sleeps: 0,
    messages: [],
    buttons: [],
    notices: [],
    handedOver: [],
    signedIn: [],
    added: 0,
    reloads: 0,
  };
  let list = accounts;
  const queue = [...answers];
  const answer = (message: string) =>
    typeof messageAction === "function" ? messageAction(message) : messageAction;
  const host: SwitcherHost = {
    pick: <T>(items: PickItem<T>[], title: string) => {
      log.picks.push({
        title,
        labels: items.filter((i) => !i.separator).map((i) => i.label),
        items,
      });
      const want = queue.shift();
      const item = want ? items.find((i) => !i.separator && i.label.startsWith(want)) : undefined;
      return Promise.resolve(item?.value);
    },
    inUse: () => inUse,
    setSelection: (id) => {
      log.selections.push(id);
      return Promise.resolve();
    },
    projectBinding: () => bound,
    hasProjectFolder: () => projectFolder,
    setProjectAccount: (value) => {
      log.projects.push(value);
      return Promise.resolve("written");
    },
    workspaceDirs: () => [site],
    claudeTabsNotUsing: (dir) =>
      otherTabs
        .map((started, i) => ({
          account: started,
          label: tabLabels[i] ?? `Tab ${i + 1}`,
          id: i + 1,
        }))
        .filter((tab) => tab.account !== (dir ?? null)),
    unstartedClaudeTabs: () =>
      hiddenTabs.map((label, i) => ({ account: undefined, label, id: 100 + i })),
    closeClaudeTabs: (tabs) => {
      const labels = tabs.map((tab) => tab.label);
      log.closed.push(labels);
      log.events.push(`close ${labels.join(", ")}`);
      return Promise.resolve();
    },
    tabStateDb: () => stateDb ?? undefined,
    log: (line) => log.lines.push(line),
    openClaude: (sessionId) => {
      log.opened.push(sessionId);
      log.events.push(`open ${sessionId?.slice(0, 8)}`);
      return Promise.resolve();
    },
    reloadWindow: () => {
      log.reloads++;
      return Promise.resolve();
    },
    sessionTerminalsOpen: () => terminals,
    notify: (message) => log.notices.push(message),
    confirm: (message, action) => {
      log.messages.push(message);
      log.buttons.push([action]);
      return Promise.resolve(answer(message) === action);
    },
    info: (message, ...actions) => {
      log.messages.push(message);
      log.buttons.push(actions);
      return Promise.resolve(answer(message));
    },
    error: (message, ...actions) => {
      log.messages.push(`error: ${message}`);
      log.buttons.push(actions);
      return Promise.resolve(answer(message));
    },
    withProgress: (_title, task) => task(),
    claudeInstalled: () => claudeInstalled,
    addAccount: () => {
      log.added++;
      return Promise.resolve();
    },
    signIn: (id) => {
      log.signedIn.push(id);
      if (signInSucceeds) {
        list = list.map((a) => (a.id === id ? { ...a, signedIn: true, status: "Signed in" } : a));
      }
      return Promise.resolve(signInSucceeds);
    },
  };
  const backend: SwitcherBackend = {
    ensureRunning: () => Promise.resolve(),
    accounts: () => Promise.resolve(list),
    rootAccount: () =>
      rootAccount ? Promise.resolve(rootAccount) : Promise.reject(new Error("no rootAccount")),
    conversations: () => Promise.resolve(conversations),
    openConversations: () => Promise.resolve((open.length > 1 ? open.shift() : open[0]) ?? []),
    tabSessions: (path) => {
      log.reads.push(path);
      return remembered === null
        ? Promise.reject(new HelperError("notFound", "no record"))
        : Promise.resolve(remembered);
    },
    handOver: (...args: unknown[]) => {
      const error = handOverFails?.(args, log.handedOver.length) ?? handOverError;
      log.handedOver.push(args);
      log.events.push(`copy ${String(args[1]).slice(0, 8)}`);
      return error ? Promise.reject(error) : Promise.resolve({ copied: true });
    },
  };
  const sleep = () => {
    log.sleeps++;
    return Promise.resolve();
  };
  return { switcher: new Switcher(backend, host, sleep), log };
}

describe("Switcher", () => {
  it("switches in one step when nothing is open here", async () => {
    const { switcher, log } = setup({ answers: ["Personal"] });
    await switcher.run();
    expect(log.picks.map(({ title, labels }) => ({ title, labels }))).toEqual([
      {
        title: "Switch Claude Code account",
        labels: [
          "Default (~/.claude)",
          "Work",
          "Personal",
          "Expired",
          "Add Account…",
          "Use Account for This Project…",
        ],
      },
    ]);
    expect(log.selections).toEqual([personal.id]);
    expect(log.messages).toEqual([]);
    expect(log.notices).toEqual(["Claude Code: Personal"]);
  });

  it("moves the conversation of a tab on the old account along", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir],
      // Before the switch, while the closed tab's process exits, then gone.
      open: [[openOn(latest)], [openOn(latest)], []],
    });
    await switcher.run();
    // Copied before the switch, and again once the closed tab's process is gone.
    const hand = [site, latest.sessionId, work.id, personal.id];
    expect(log.handedOver).toEqual([hand, hand]);
    expect(log.selections).toEqual([personal.id]);
    expect(log.closed).toEqual([["Tab 1"]]);
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.reloads).toBe(0);
    expect(log.messages).toEqual([]);
  });

  it("reloads the window for the Claude sidebar", async () => {
    const quiet = setup({ answers: ["Personal"], open: [[openOn(latest)]] });
    await quiet.switcher.run();
    expect(quiet.log.handedOver).toEqual([[site, latest.sessionId, work.id, personal.id]]);
    expect(quiet.log.selections).toEqual([personal.id]);
    expect(quiet.log.reloads).toBe(1);
    expect(quiet.log.opened).toEqual([]);
    expect(quiet.log.messages).toEqual([]);

    // A reload would end Claude Switch terminals: ask first.
    const asked = setup({ answers: ["Personal"], open: [[openOn(latest)]], terminals: true });
    await asked.switcher.run();
    expect(asked.log.messages).toEqual([
      "Reload the window to switch the Claude sidebar to Personal? Claude Switch terminals will close.",
    ]);
    expect(asked.log.reloads).toBe(0);
    expect(asked.log.selections).toEqual([personal.id]);

    const accepted = setup({
      answers: ["Personal"],
      open: [[openOn(latest)]],
      terminals: true,
      messageAction: "Reload Window",
    });
    await accepted.switcher.run();
    expect(accepted.log.reloads).toBe(1);
  });

  it("reopens a closed tab's conversation and reloads for the sidebar", async () => {
    const tab = openOn(latest);
    const sidebar = openOn(older, work.id);
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir],
      open: [[tab, sidebar], [sidebar]],
    });
    await switcher.run();
    // Both before the switch; the tab's again after it closed.
    expect(log.handedOver).toHaveLength(3);
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.reloads).toBe(1);
  });

  it("signs an account in first, then switches to it", async () => {
    const signed = setup({ answers: ["Expired"] });
    await signed.switcher.run();
    expect(signed.log.signedIn).toEqual([expired.id]);
    expect(signed.log.selections).toEqual([expired.id]);

    const cancelled = setup({ answers: ["Expired"], signInSucceeds: false });
    await cancelled.switcher.run();
    expect(cancelled.log.selections).toEqual([]);
  });

  it("says so when the account is already in use", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      inUse: { dir: personal.configDir, source: "settings" },
    });
    await switcher.run();
    expect(log.selections).toEqual([]);
    expect(log.notices).toEqual(["Claude Code already uses Personal"]);
  });

  it("moves what still uses the old account when the account in use is chosen", async () => {
    const { switcher, log } = setup({
      answers: [],
      inUse: { dir: personal.configDir, source: "settings" },
      otherTabs: [work.configDir],
      open: [[openOn(latest)], []],
    });
    await switcher.switchTo(personal.id);
    expect(log.picks).toEqual([]);
    expect(log.selections).toEqual([]);
    expect(log.closed).toEqual([["Tab 1"]]);
    expect(log.opened).toEqual([latest.sessionId]);
  });

  it("leaves everything as it was when the copy fails", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir],
      open: [[openOn(latest)]],
      handOverError: new HelperError("conflict", "Personal has a different copy."),
    });
    await switcher.run();
    // Not answered: the switch is cancelled, nothing changed.
    expect(log.messages).toEqual([
      `error: A conversation (${short(latest)}) cannot move to Personal. Personal has a different copy.`,
    ]);
    expect(log.selections).toEqual([]);
    expect(log.closed).toEqual([]);
    expect(log.reloads).toBe(0);

    // Any other failure stops the switch too.
    const broken = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir],
      open: [[openOn(latest)]],
      handOverError: new HelperError("io", "The disk is full."),
    });
    await broken.switcher.run();
    expect(broken.log.messages).toEqual(["error: The disk is full."]);
    expect(broken.log.selections).toEqual([]);
    expect(broken.log.closed).toEqual([]);

    const signedOut = setup({
      answers: ["Personal"],
      open: [[openOn(latest)]],
      handOverError: new HelperError("authRequired", "Personal needs to sign in."),
      messageAction: "Sign In",
    });
    await signedOut.switcher.run();
    expect(signedOut.log.signedIn).toEqual([personal.id]);
  });

  it("offers to add an account", async () => {
    // Without accounts, the default account and Add Account are still there.
    const none = setup({ answers: ["Add Account"], accounts: [] });
    await none.switcher.run();
    expect(none.log.picks[0]?.labels).toEqual([
      "Default (~/.claude)",
      "Add Account…",
      "Use Account for This Project…",
    ]);
    expect(none.log.added).toBe(1);

    const picked = setup({ answers: ["Add Account"] });
    await picked.switcher.run();
    expect(picked.log.added).toBe(1);
    expect(picked.log.selections).toEqual([]);
  });

  it("needs the Claude Code extension, which owns the setting", async () => {
    const { switcher, log } = setup({ answers: [], claudeInstalled: false });
    await switcher.run();
    expect(log.picks).toEqual([]);
    expect(log.messages).toEqual(["error: Install Claude Code's VS Code extension first."]);
  });

  it("returns to per-window accounts", async () => {
    const { switcher, log } = setup({ answers: [] });
    await switcher.perWindow();
    expect(log.selections).toEqual([null]);
    expect(log.notices).toEqual(["Claude Code: each window's own account"]);
  });

  it("continues a chosen conversation in the panel", async () => {
    const panel = setup({ answers: ["Last active 2 hours ago"] });
    const conversation = await panel.switcher.pickConversation();
    expect(conversation?.sessionId).toBe(older.sessionId);
    if (!conversation) return;
    await panel.switcher.continueInPanel(personal.id, conversation);
    expect(panel.log.handedOver).toEqual([[site, older.sessionId, null, personal.id]]);
    expect(panel.log.selections).toEqual([personal.id]);
    expect(panel.log.closed).toEqual([]);
    expect(panel.log.opened).toEqual([older.sessionId]);

    // Open in the sidebar: it continues there after a reload.
    const sidebar = setup({ answers: [], open: [[openOn(latest)]] });
    await sidebar.switcher.continueInPanel(personal.id, { ...latest, directory: site });
    expect(sidebar.log.reloads).toBe(1);
    expect(sidebar.log.opened).toEqual([]);

    const empty = setup({ answers: [], conversations: [] });
    expect(await empty.switcher.pickConversation()).toBeUndefined();
    expect(empty.log.messages).toEqual(["This workspace has no Claude Code conversations yet."]);
  });
});

describe("Switcher: the default account", () => {
  it("lists it first, with its email", async () => {
    const { switcher, log } = setup({ answers: [], inUse: { dir: undefined, source: "default" } });
    await switcher.run();
    const [first, second] = log.picks[0]?.items ?? [];
    expect(first?.label).toBe("Default (~/.claude)");
    expect(first?.description).toBe("me@home.example · current");
    expect(second?.description).toBe("work@example.com");
  });

  it("is still listed when the helper cannot tell its login", async () => {
    const { switcher, log } = setup({ answers: [], rootAccount: null });
    await switcher.run();
    expect(log.picks[0]?.items[0]?.description).toBe("Status unknown");
  });

  it("takes the conversation of a tab on another account along", async () => {
    const { switcher, log } = setup({
      answers: ["Default"],
      otherTabs: [work.configDir],
      open: [[openOn(latest)], []],
    });
    await switcher.run();
    // The helper knows the default account as `default`.
    const hand = [site, latest.sessionId, work.id, DEFAULT_ID];
    expect(log.handedOver).toEqual([hand, hand]);
    expect(log.selections).toEqual([DEFAULT_ID]);
    expect(log.closed).toEqual([["Tab 1"]]);
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.reloads).toBe(0);
    expect(log.notices).toEqual(["Claude Code: Default (~/.claude)"]);
    expect(log.messages).toEqual([]);
  });

  it("reloads the window for the Claude sidebar, like any account", async () => {
    const { switcher, log } = setup({ answers: ["Default"], open: [[openOn(latest)]] });
    await switcher.run();
    expect(log.handedOver).toEqual([[site, latest.sessionId, work.id, DEFAULT_ID]]);
    expect(log.reloads).toBe(1);
  });

  it("does not copy what already runs on it", async () => {
    const { switcher, log } = setup({
      answers: ["Default"],
      inUse: { dir: work.configDir, source: "window" },
      open: [[openOn(older)], []],
    });
    await switcher.run();
    expect(log.handedOver).toEqual([]);
    expect(log.selections).toEqual([DEFAULT_ID]);
  });

  it("stays unswitched when it is not signed in and a conversation needs copying", async () => {
    const { switcher, log } = setup({
      answers: ["Default"],
      open: [[openOn(latest)]],
      handOverError: new HelperError("authRequired", "Sign in to Default (~/.claude) first."),
      messageAction: "Sign In",
    });
    await switcher.run();
    expect(log.selections).toEqual([]);
    expect(log.signedIn).toEqual([DEFAULT_ID]);
  });

  it("is switched to even when it is not signed in", async () => {
    const { switcher, log } = setup({
      answers: ["Default"],
      rootAccount: { ...root, signedIn: false, email: null, status: "Not signed in" },
    });
    await switcher.run();
    expect(log.signedIn).toEqual([]);
    expect(log.selections).toEqual([DEFAULT_ID]);
  });

  it("is left as the source of a conversation for another account", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      inUse: { dir: undefined, source: "default" },
      otherTabs: [null],
      open: [[openOn(older)], []],
    });
    await switcher.run();
    const hand = [site, older.sessionId, null, personal.id];
    expect(log.handedOver).toEqual([hand, hand]);
    expect(log.selections).toEqual([personal.id]);
  });
});

describe("Switcher: continuing a conversation with the default account", () => {
  it("names the account that holds each conversation, the default account's too", async () => {
    const { switcher, log } = setup({ answers: [] });
    await switcher.pickConversation();
    expect(log.picks[0]?.items.map((i) => i.description)).toEqual([
      "47 KB · site · Work",
      "2 KB · site · Default (~/.claude)",
    ]);
  });

  it("takes a conversation of an account to it", async () => {
    const { switcher, log } = setup({ answers: [] });
    await switcher.continueInPanel(DEFAULT_ID, { ...latest, directory: site });
    expect(log.handedOver).toEqual([[site, latest.sessionId, work.id, DEFAULT_ID]]);
    expect(log.selections).toEqual([DEFAULT_ID]);
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([latest.sessionId]);
  });

  it("signs it in first when it is not", async () => {
    const { switcher, log } = setup({
      answers: [],
      rootAccount: { ...root, signedIn: false, email: null, status: "Not signed in" },
      signInSucceeds: false,
    });
    await switcher.continueInPanel(DEFAULT_ID, { ...latest, directory: site });
    expect(log.signedIn).toEqual([DEFAULT_ID]);
    expect(log.handedOver).toEqual([]);
    expect(log.selections).toEqual([]);
  });
});

describe("Switcher: duplicate accounts", () => {
  it("are listed with their status, and cannot be switched to", async () => {
    const { switcher, log } = setup({ answers: ["Twin"], accounts: [work, twin] });
    await switcher.run();
    const item = log.picks[0]?.items.find((i) => i.label === "Twin");
    expect(item?.icon).toEqual({ codicon: "warning" });
    expect(item?.description).toBe("work@example.com · Duplicate account");
    expect(log.selections).toEqual([]);
    expect(log.signedIn).toEqual([]);
    expect(log.messages).toEqual([
      "error: Twin cannot be used: Duplicate account. Sign it in with a different account, or remove it.",
    ]);
  });

  it("cannot be bound to a project either", async () => {
    const { switcher, log } = setup({ answers: [], accounts: [work, twin] });
    await switcher.useForProject(twin.id);
    expect(log.projects).toEqual([]);
    expect(log.messages[0]).toContain("Twin cannot be used");
  });
});

describe("Switcher: an account per project", () => {
  it("names an account by its email in the project's settings", async () => {
    const { switcher, log } = setup({ answers: ["Personal"] });
    await switcher.useForProject();
    expect(log.picks[0]?.title).toBe("Use account for this project");
    expect(log.picks[0]?.labels).toEqual([
      "Default (~/.claude)",
      "Work",
      "Personal",
      "Expired",
      "Follow the global account",
    ]);
    expect(log.projects).toEqual(["personal@example.com"]);
    // The account of every window is left alone.
    expect(log.selections).toEqual([]);
    expect(log.notices).toEqual(["Claude Code: Personal (this project)"]);
  });

  it("names an account without an email by its id, and the default by its name", async () => {
    const plain = account("e", "Plain", { detail: "my label" });
    const { switcher, log } = setup({ answers: [], accounts: [plain] });
    await switcher.useForProject(plain.id);
    await switcher.useForProject(DEFAULT_ID);
    expect(log.projects).toEqual(["e", "default"]);
  });

  it("saves the account in use too, so a later switch elsewhere leaves this project alone", async () => {
    const { switcher, log } = setup({ answers: [] });
    await switcher.useForProject(work.id);
    expect(log.projects).toEqual(["work@example.com"]);
    expect(log.notices).toEqual(["Claude Code: Work (this project)"]);
  });

  it("moves the conversations open here along, like a switch", async () => {
    const { switcher, log } = setup({
      answers: [],
      otherTabs: [work.configDir],
      open: [[openOn(latest)], []],
    });
    await switcher.useForProject(personal.id);
    const hand = [site, latest.sessionId, work.id, personal.id];
    expect(log.handedOver).toEqual([hand, hand]);
    expect(log.projects).toEqual(["personal@example.com"]);
    expect(log.opened).toEqual([latest.sessionId]);
  });

  it("goes back to the global account", async () => {
    const { switcher, log } = setup({ answers: ["Follow"] });
    await switcher.useForProject();
    expect(log.projects).toEqual([null]);
    expect(log.notices).toEqual(["This project follows the global account"]);
  });

  it("is offered by the switcher, and marks the account the project names", async () => {
    const { switcher, log } = setup({
      answers: ["Use Account for This Project"],
      bound: { accountId: work.id, file: ".claude/settings.local.json" },
    });
    await switcher.run();
    expect(log.picks.map((p) => p.title)).toEqual([
      "Switch Claude Code account",
      "Use account for this project",
    ]);
    expect(log.picks[0]?.items.find((i) => i.label === "Work")?.description).toBe(
      "work@example.com · current · this project",
    );
    expect(log.picks[1]?.items.find((i) => i.label === "Work")?.description).toBe(
      "work@example.com · this project",
    );
  });

  it("needs a folder", async () => {
    const none = setup({ answers: [], projectFolder: false });
    await none.switcher.run();
    expect(none.log.picks[0]?.labels).not.toContain("Use Account for This Project…");
    await none.switcher.useForProject();
    expect(none.log.messages).toEqual([
      "error: Open a folder first: a project's account is saved in its .claude folder.",
    ]);
    expect(none.log.projects).toEqual([]);
  });

  it("asks where a switch applies when the project names another account", async () => {
    const bound = { accountId: work.id, file: ".claude/settings.local.json" };
    const here = setup({ answers: ["Personal"], bound, messageAction: "This Project" });
    await here.switcher.run();
    expect(here.log.messages).toEqual([
      "This project uses Work (.claude/settings.local.json). Use Personal for…",
    ]);
    expect(here.log.projects).toEqual(["personal@example.com"]);
    expect(here.log.selections).toEqual([]);

    // Only the other windows: this window keeps its project's account.
    const elsewhere = setup({ answers: ["Personal"], bound, messageAction: "Other Windows" });
    await elsewhere.switcher.run();
    expect(elsewhere.log.selections).toEqual([personal.id]);
    expect(elsewhere.log.projects).toEqual([]);
    expect(elsewhere.log.notices).toEqual(["Claude Code: Personal in other windows"]);

    // Dismissed: nothing changes.
    const dismissed = setup({ answers: ["Personal"], bound });
    await dismissed.switcher.run();
    expect(dismissed.log.selections).toEqual([]);
    expect(dismissed.log.projects).toEqual([]);

    // The account the project names is simply in use.
    const same = setup({ answers: ["Work"], bound });
    await same.switcher.run();
    expect(same.log.messages).toEqual([]);
    expect(same.log.notices).toEqual(["Claude Code already uses Work"]);
  });

  it("uses the account chosen for a conversation in this project", async () => {
    const bound = { accountId: work.id, file: ".claude/settings.json" };
    const { switcher, log } = setup({ answers: [], bound, messageAction: "This Project" });
    await switcher.continueInPanel(personal.id, { ...older, directory: site });
    expect(log.messages).toEqual([
      "This project uses Work (.claude/settings.json). Use Personal for…",
    ]);
    expect(log.projects).toEqual(["personal@example.com"]);
    expect(log.selections).toEqual([]);
    expect(log.opened).toEqual([older.sessionId]);
  });
});

describe("Switcher: tabs that have not started", () => {
  /** A started tab per live conversation, on Work. */
  const started = (...titles: string[]) => ({
    otherTabs: titles.map(() => work.configDir),
    tabLabels: titles,
  });

  it("hands over the conversations of restored tabs no one has shown, and leaves those tabs open", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      ...started("Fix the build"),
      hiddenTabs: ["Add tests", "Docs"],
      conversations: [latest, older, third],
      remembered: [tabOf(latest, "Fix the build"), tabOf(older, "Add tests"), tabOf(third, "Docs")],
      open: [[openOn(latest)], []],
    });
    await switcher.run();
    expect(log.messages).toEqual([]);
    expect(log.reads).toEqual(["/storage/workspace/state.vscdb"]);
    // The running conversation, then each remembered one from the account that
    // holds it, then the running one again after its tab closed.
    expect(log.handedOver).toEqual([
      [site, latest.sessionId, work.id, personal.id],
      [site, older.sessionId, null, personal.id],
      [site, third.sessionId, work.id, personal.id],
      [site, latest.sessionId, work.id, personal.id],
    ]);
    // Only the tab with a process closes and reopens. The others have none:
    // they start with Personal when clicked, and its copy of their conversation.
    expect(log.closed).toEqual([["Fix the build"]]);
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.selections).toEqual([personal.id]);
    expect(log.reloads).toBe(0);
    expect(log.notices).toEqual(["Claude Code: Personal"]);
    expect(log.lines.join("\n")).toContain(`${short(older)}: copied (default to ${personal.id})`);
  });

  it("does not copy what the target already holds, nor what was never written", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      hiddenTabs: ["Held", "New"],
      conversations: [{ ...older, accountId: personal.id }],
      remembered: [tabOf(older, "Held"), tabOf(third, "New")],
      handOverError: new HelperError("notFound", "Conversation was not found."),
    });
    await switcher.run();
    expect(log.messages).toEqual([]);
    // `third` is in no list: Claude Code remembers a tab with nothing in it.
    expect(log.handedOver).toEqual([]);
    expect(log.closed).toEqual([]);
    expect(log.selections).toEqual([personal.id]);
  });

  it("asks before closing tabs whose conversations it cannot tell", async () => {
    // Claude Code's record cannot be read, and two restored tabs have no process.
    const cancelled = setup({
      answers: ["Personal"],
      hiddenTabs: ["A", "B"],
      remembered: null,
    });
    await cancelled.switcher.run();
    expect(cancelled.log.messages).toEqual([unstartedMessage(2, "Work")]);
    expect(unstartedMessage(2, "Work")).toBe(
      "2 Claude tabs haven't started since the window opened, so their conversations can't be moved. Click each once and switch again, or switch anyway (those tabs close; their conversations stay in Work).",
    );
    expect(cancelled.log.buttons).toEqual([[SWITCH_ANYWAY]]);
    // Not answered: Cancel. Nothing changed, nothing closed.
    expect(cancelled.log.selections).toEqual([]);
    expect(cancelled.log.closed).toEqual([]);
    expect(cancelled.log.handedOver).toEqual([]);
    expect(cancelled.log.notices).toEqual([]);

    const anyway = setup({
      answers: ["Personal"],
      hiddenTabs: ["A", "B"],
      remembered: null,
      messageAction: SWITCH_ANYWAY,
    });
    await anyway.switcher.run();
    expect(anyway.log.selections).toEqual([personal.id]);
    expect(anyway.log.closed).toEqual([["A", "B"]]);
    expect(anyway.log.opened).toEqual([]);

    const dismissed = setup({
      answers: ["Personal"],
      hiddenTabs: ["A"],
      remembered: null,
      messageAction: "Cancel",
    });
    await dismissed.switcher.run();
    expect(dismissed.log.selections).toEqual([]);
    expect(dismissed.log.closed).toEqual([]);
  });

  it("asks when no workspace tells where the record is", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      hiddenTabs: ["A"],
      stateDb: null,
    });
    await switcher.run();
    expect(log.reads).toEqual([]);
    expect(log.messages).toEqual([unstartedMessage(1, "Work")]);
    expect(unstartedMessage(1, "Work")).toBe(
      "1 Claude tab hasn't started since the window opened, so its conversation can't be moved. Click it once and switch again, or switch anyway (that tab closes; its conversation stays in Work).",
    );
    expect(log.selections).toEqual([]);
  });

  it("goes on without the ones it does not know when told to, and moves the known ones", async () => {
    // The record lags: it knows one of the two restored tabs.
    const { switcher, log } = setup({
      answers: ["Personal"],
      hiddenTabs: ["A", "B"],
      conversations: [older],
      remembered: [tabOf(older, "A")],
      messageAction: SWITCH_ANYWAY,
    });
    await switcher.run();
    expect(log.messages).toEqual([unstartedMessage(1, "Work")]);
    // Both tabs close; the one whose conversation was copied opens again.
    expect(log.events).toEqual([`copy ${short(older)}`, "close A, B", `open ${short(older)}`]);
    expect(log.selections).toEqual([personal.id]);
  });

  it("asks about a tab that was shown but has no running conversation", async () => {
    // Closing it would lose it: it was never reopened.
    const { switcher, log } = setup({
      answers: ["Personal"],
      ...started("Fix the build"),
      open: [[]],
    });
    await switcher.run();
    expect(log.messages).toEqual([unstartedMessage(1, "Work")]);
    expect(log.closed).toEqual([]);
    expect(log.selections).toEqual([]);
  });

  it("does not ask when every tab is accounted for, whatever it can read", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      ...started("Fix the build"),
      remembered: null,
      open: [[openOn(latest)], []],
    });
    await switcher.run();
    expect(log.messages).toEqual([]);
    expect(log.closed).toEqual([["Fix the build"]]);
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.lines.join("\n")).toContain("could not read the tabs Claude Code remembers");
  });

  it("still reloads the window for the sidebar when restored tabs wait", async () => {
    // Open conversations outnumber the tabs that run one; the waiting tabs do not count.
    const { switcher, log } = setup({
      answers: ["Personal"],
      hiddenTabs: ["Add tests"],
      conversations: [latest, older],
      remembered: [tabOf(older, "Add tests")],
      open: [[openOn(latest)]],
    });
    await switcher.run();
    expect(log.closed).toEqual([]);
    expect(log.handedOver).toEqual([
      [site, latest.sessionId, work.id, personal.id],
      [site, older.sessionId, null, personal.id],
    ]);
    expect(log.reloads).toBe(1);
  });

  it("copies again after the old tabs are gone, before reopening them", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      ...started("Fix the build"),
      remembered: [tabOf(latest, "Fix the build")],
      // The process is still exiting once, then gone.
      open: [[openOn(latest)], [openOn(latest)], []],
    });
    await switcher.run();
    expect(log.events).toEqual([
      `copy ${short(latest)}`,
      "close Fix the build",
      `copy ${short(latest)}`,
      `open ${short(latest)}`,
    ]);
    expect(log.sleeps).toBe(1);
    expect(log.lines.some((line) => line.startsWith("switch to Personal"))).toBe(true);
    expect(log.lines.join("\n")).toContain("closing 1 Claude tab(s)");
    expect(log.lines.join("\n")).toContain(`reopening ${short(latest)}`);
  });

  it("reopens a conversation even when its last lines could not be copied", async () => {
    const conflict = new HelperError("conflict", "Personal continued it separately.");
    const { switcher, log } = setup({
      answers: ["Personal"],
      ...started("Fix the build"),
      open: [[openOn(latest)], []],
      handOverFails: (_args, before) => (before >= 1 ? conflict : undefined),
    });
    await switcher.run();
    expect(log.opened).toEqual([latest.sessionId]);
    expect(log.messages).toEqual([
      "error: The last messages of a conversation could not be copied to Personal. It was moved as it was when you switched.",
    ]);
    expect(log.selections).toEqual([personal.id]);
  });
});

describe("Switcher: a conversation the other account continued", () => {
  const conflict = new HelperError(
    "conflict",
    "The other account already continued this conversation separately.",
  );
  const onLatest = (args: unknown[]) => (args[1] === latest.sessionId ? conflict : undefined);
  const twoTabs = {
    answers: ["Personal"],
    otherTabs: [work.configDir, work.configDir],
    tabLabels: ["Fix the build", "Other"],
    remembered: [tabOf(latest, "Fix the build"), tabOf(older, "Other")],
    handOverFails: onLatest,
  };
  const prompt = `error: “Fix the build” cannot move to Personal. ${conflict.message}`;

  it("can be skipped: it stays with its account, tab and all, and the switch goes on", async () => {
    const { switcher, log } = setup({
      ...twoTabs,
      // Running with Work: both conversations; the skipped one stays running.
      open: [[openOn(latest), openOn(older, work.id)], [openOn(latest)]],
      messageAction: skipConversation("Work"),
    });
    await switcher.run();
    expect(log.messages).toEqual([prompt]);
    expect(log.buttons).toEqual([[skipConversation("Work"), CANCEL_SWITCH]]);
    expect(skipConversation("Work")).toBe("Skip this conversation (keep it in Work)");
    expect(log.selections).toEqual([personal.id]);
    // Its tab stays; the other tab's conversation moves.
    expect(log.closed).toEqual([["Other"]]);
    expect(log.events).toEqual([
      `copy ${short(latest)}`,
      `copy ${short(older)}`,
      "close Other",
      `copy ${short(older)}`,
      `open ${short(older)}`,
    ]);
    // Its process still runs, and is not taken for the sidebar.
    expect(log.reloads).toBe(0);
    expect(log.notices).toEqual(["Claude Code: Personal"]);
  });

  it("can cancel the whole switch", async () => {
    const { switcher, log } = setup({
      ...twoTabs,
      open: [[openOn(latest), openOn(older, work.id)]],
      messageAction: CANCEL_SWITCH,
    });
    await switcher.run();
    expect(log.messages).toEqual([prompt]);
    expect(log.selections).toEqual([]);
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([]);

    // Not answered is the same.
    const dismissed = setup({ ...twoTabs, open: [[openOn(latest), openOn(older, work.id)]] });
    await dismissed.switcher.run();
    expect(dismissed.log.selections).toEqual([]);
    expect(dismissed.log.closed).toEqual([]);
  });

  it("asks for each conversation", async () => {
    const both = new HelperError("conflict", "Continued elsewhere.");
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir, work.configDir],
      tabLabels: ["Fix the build", "Other"],
      remembered: [tabOf(latest, "Fix the build"), tabOf(older, "Other")],
      handOverFails: () => both,
      open: [
        [openOn(latest), openOn(older, work.id)],
        [openOn(latest), openOn(older, work.id)],
      ],
      messageAction: skipConversation("Work"),
    });
    await switcher.run();
    expect(log.messages).toHaveLength(2);
    expect(log.messages[1]).toBe("error: “Other” cannot move to Personal. Continued elsewhere.");
    // Both stay: nothing to close, reopen or reload for.
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([]);
    expect(log.reloads).toBe(0);
    expect(log.selections).toEqual([personal.id]);
  });

  it("names the account that holds the conversation", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [null],
      inUse: { dir: undefined, source: "default" },
      tabLabels: ["Old one"],
      remembered: [tabOf(older, "Old one")],
      handOverFails: () => conflict,
      open: [[openOn(older)]],
      messageAction: (message) => (message.includes("cannot move") ? "x" : undefined),
    });
    await switcher.run();
    expect(log.buttons[0]).toEqual([
      "Skip this conversation (keep it in Default (~/.claude))",
      CANCEL_SWITCH,
    ]);
  });

  it("leaves every tab open when it cannot tell which is the skipped one", async () => {
    // Claude Code's record does not name the conversations.
    const { switcher, log } = setup({
      ...twoTabs,
      remembered: [],
      open: [[openOn(latest), openOn(older, work.id)]],
      messageAction: skipConversation("Work"),
    });
    await switcher.run();
    expect(log.messages).toEqual([
      `error: A conversation (${short(latest)}) cannot move to Personal. ${conflict.message}`,
    ]);
    expect(log.selections).toEqual([personal.id]);
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([]);
    expect(log.reloads).toBe(0);
  });

  it("keeps every tab that shares the skipped conversation's title", async () => {
    const { switcher, log } = setup({
      answers: ["Personal"],
      otherTabs: [work.configDir, work.configDir],
      tabLabels: ["Chat", "Chat"],
      remembered: [tabOf(latest, "Chat"), tabOf(older, "Chat")],
      handOverFails: onLatest,
      open: [[openOn(latest), openOn(older, work.id)]],
      messageAction: skipConversation("Work"),
    });
    await switcher.run();
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([]);
    expect(log.reloads).toBe(0);
  });

  it("is an error, with nothing changed, for the conversation being continued", async () => {
    const { switcher, log } = setup({
      answers: [],
      handOverError: new HelperError("conflict", "Personal has a different copy."),
    });
    await switcher.continueInPanel(personal.id, { ...older, directory: site });
    expect(log.messages).toEqual(["error: Personal has a different copy."]);
    expect(log.selections).toEqual([]);
    expect(log.opened).toEqual([]);
  });
});

describe("Switcher: continuing a conversation with tabs that have not started", () => {
  it("moves them along and leaves them open", async () => {
    const { switcher, log } = setup({
      answers: [],
      hiddenTabs: ["Add tests"],
      conversations: [latest, older, third],
      remembered: [tabOf(third, "Add tests")],
    });
    await switcher.continueInPanel(personal.id, { ...older, directory: site });
    expect(log.handedOver).toEqual([
      [site, third.sessionId, work.id, personal.id],
      [site, older.sessionId, null, personal.id],
    ]);
    expect(log.closed).toEqual([]);
    expect(log.opened).toEqual([older.sessionId]);
    expect(log.selections).toEqual([personal.id]);
  });

  it("asks like a switch does", async () => {
    const { switcher, log } = setup({ answers: [], hiddenTabs: ["A"], remembered: null });
    await switcher.continueInPanel(personal.id, { ...older, directory: site });
    expect(log.messages).toEqual([unstartedMessage(1, "Work")]);
    expect(log.handedOver).toEqual([]);
    expect(log.opened).toEqual([]);
  });
});

describe("tabs and the sidebar", () => {
  it("finds the sidebar among running conversations by counting the tabs that run one", () => {
    expect(inSidebar([1, 2], [1])).toBe(true);
    expect(inSidebar([1], [1, 2])).toBe(false);
    expect(inSidebar([], [])).toBe(false);
    expect(inSidebar([1], [])).toBe(true);
  });

  it("keeps the tabs of skipped conversations, as far as their titles tell", () => {
    const titles = new Map([
      [latest.sessionId, "Fix the build"],
      [older.sessionId, "Other"],
    ]);
    const live = [openOn(latest), openOn(older, work.id)];
    expect(keptWhenSkipping(new Set(), live, titles)).toEqual({ all: false, labels: new Set() });
    expect(keptWhenSkipping(new Set([latest.sessionId]), live, titles)).toEqual({
      all: false,
      labels: new Set(["Fix the build"]),
    });
    // A running conversation the record does not name: its tab cannot be told.
    const partial = new Map([[latest.sessionId, "Fix the build"]]);
    expect(keptWhenSkipping(new Set([latest.sessionId]), live, partial).all).toBe(true);
    // Nor can that of a skipped conversation it does not name.
    expect(keptWhenSkipping(new Set([third.sessionId]), live, titles).all).toBe(true);
  });
});

describe("messages", () => {
  const accounts = [work, personal];
  it("names the account the tabs use", () => {
    expect(tabsAccountName([work.configDir, work.configDir], accounts)).toBe("Work");
    expect(tabsAccountName([null], accounts)).toBe("Claude Code's default account");
    expect(tabsAccountName([work.configDir, personal.configDir], accounts)).toBe("another account");
    expect(tabsAccountName([undefined], accounts)).toBe("another account");
  });

  it("says what still uses the old account, in a few words", () => {
    expect(stillUsingMessage(1, false, "Work")).toBe("A Claude tab still uses Work.");
    expect(stillUsingMessage(2, false, "Work")).toBe("2 Claude tabs still use Work.");
    expect(stillUsingMessage(0, true, "Work")).toBe("The Claude sidebar still uses Work.");
    expect(stillUsingMessage(1, true, "Work")).toBe(
      "The Claude sidebar and a Claude tab still use Work.",
    );
  });

  it("describes the account in use", () => {
    const home = process.env.HOME ?? "/";
    const removed = `${home}/.claude-switch/profiles/0b7d4c1e-9a55-4f0e-8a51-2d3c4b5a6f70`;
    const used = { dir: removed, source: "settings" } as const;
    expect(describeInUse(used, undefined, accounts)).toBe("an account removed from Claude Switch");
    expect(describeInUse(used, undefined)).toBe("a folder that is not a Claude Switch account");
    expect(describeInUse({ dir: "/x", source: "settings" }, work, accounts)).toBe("Work");
    expect(describeInUse({ dir: undefined, source: "default" }, undefined, accounts)).toBe(
      "Claude Code's default account",
    );
  });
});
