import { describe, expect, it } from "vitest";

import { sameAccount, TabStates } from "../src/tab-state";

interface FakeTab {
  name: string;
  isActive: boolean;
}

const tab = (name: string, isActive: boolean): FakeTab => ({ name, isActive });
const names = (tabs: readonly [FakeTab, unknown][] | FakeTab[]) =>
  tabs.map((t) => ("name" in t ? t.name : t[0].name));

const WORK = "/Users/me/.claude-switch/profiles/a";
const PERSONAL = "/Users/me/.claude-switch/profiles/b";

/** `dir` is the account the window uses (`undefined`: the default). */
function setup(window: { dir: string | undefined } = { dir: WORK }) {
  const state = { dir: window.dir };
  return { state, tabs: new TabStates<FakeTab>(() => state.dir) };
}

describe("TabStates", () => {
  it("takes the visible tab of a restored window for started, the others for waiting", () => {
    const { tabs } = setup();
    const shown = tab("shown", true);
    const waiting = tab("waiting", false);
    const open = [shown, waiting];
    for (const t of open) tabs.record(t);
    // Only the shown tab has a process, and it started with the window's account.
    expect(names(tabs.notUsing(open, PERSONAL, true))).toEqual(["shown"]);
    expect(names(tabs.notUsing(open, WORK, true))).toEqual([]);
    expect(names(tabs.unstarted(open))).toEqual(["waiting"]);
  });

  it("does not count a waiting tab as using the account the window had when it was restored", () => {
    const { tabs, state } = setup({ dir: WORK });
    const waiting = tab("waiting", false);
    tabs.record(waiting);
    // The account changed while it waited: it starts with the new one.
    state.dir = PERSONAL;
    expect(tabs.notUsing([waiting], PERSONAL, true)).toEqual([]);
    expect(tabs.notUsing([waiting], WORK, true)).toEqual([]);
  });

  it("starts a waiting tab with the account in use when it is first shown", () => {
    const { tabs, state } = setup({ dir: WORK });
    const clicked = tab("clicked", false);
    tabs.record(clicked);
    expect(tabs.changed(clicked)).toBe(false);

    state.dir = PERSONAL;
    const now = { ...clicked, isActive: true };
    // The editor keeps one object per tab and updates it.
    Object.assign(clicked, now);
    expect(tabs.changed(clicked)).toBe(true);
    expect(tabs.unstarted([clicked])).toEqual([]);
    expect(tabs.notUsing([clicked], PERSONAL, false)).toEqual([]);
    expect(names(tabs.notUsing([clicked], WORK, false))).toEqual(["clicked"]);
    // Once started, later changes mean nothing.
    expect(tabs.changed(clicked)).toBe(false);
  });

  it("keeps the account of a tab that was hidden after it started", () => {
    const { tabs } = setup({ dir: WORK });
    const opened = tab("opened", true);
    tabs.record(opened);
    Object.assign(opened, { isActive: false });
    expect(tabs.changed(opened)).toBe(false);
    expect(tabs.unstarted([opened])).toEqual([]);
    expect(names(tabs.notUsing([opened], PERSONAL, false))).toEqual(["opened"]);
  });

  it("takes a tab opened hidden for waiting too", () => {
    const { tabs } = setup({ dir: WORK });
    const background = tab("background", false);
    tabs.record(background);
    expect(names(tabs.unstarted([background]))).toEqual(["background"]);
  });

  it("knows the default account as null, and a tab it never saw as unknown", () => {
    const { tabs } = setup({ dir: undefined });
    const plain = tab("plain", true);
    const stranger = tab("stranger", true);
    tabs.record(plain);
    expect(tabs.notUsing([plain], undefined, false)).toEqual([]);
    expect(tabs.notUsing([plain], WORK, false)).toEqual([[plain, null]]);
    // Not seen: only when asked for.
    expect(tabs.notUsing([plain, stranger], WORK, false)).toEqual([[plain, null]]);
    expect(tabs.notUsing([plain, stranger], WORK, true)).toEqual([
      [plain, null],
      [stranger, undefined],
    ]);
  });

  it("forgets closed tabs", () => {
    const { tabs } = setup();
    const a = tab("a", true);
    const b = tab("b", false);
    tabs.record(a);
    tabs.record(b);
    expect(tabs.forget(a)).toBe(true);
    expect(tabs.forget(b)).toBe(true);
    expect(tabs.forget(a)).toBe(false);
    expect(tabs.unstarted([a, b])).toEqual([]);
  });
});

describe("sameAccount", () => {
  it("compares folders, the default account and the unknown", () => {
    expect(sameAccount(WORK, WORK)).toBe(true);
    expect(sameAccount(`${WORK}/`, WORK)).toBe(true);
    expect(sameAccount(WORK, PERSONAL)).toBe(false);
    expect(sameAccount(null, undefined)).toBe(true);
    expect(sameAccount(null, WORK)).toBe(false);
    expect(sameAccount(WORK, undefined)).toBe(false);
    expect(sameAccount(undefined, WORK)).toBe(false);
    expect(sameAccount(undefined, undefined)).toBe(false);
  });
});
