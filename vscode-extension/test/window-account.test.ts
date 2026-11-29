import { describe, expect, it } from "vitest";

import type { BridgeAccount } from "../src/bindings/BridgeAccount";
import { applyConfigDir, WindowAccount, type EnvCollection } from "../src/window-account";

const HOME = "/Users/me";
const ID = "11111111-1111-4111-8111-111111111111";
const dir = `${HOME}/.claude-switch/profiles/${ID}`;
const work: BridgeAccount = {
  id: ID,
  name: "Work",
  color: "blue",
  detail: "work@example.com",
  configDir: dir,
  signedIn: true,
  status: "Signed in",
};

class FakeTerminals implements EnvCollection {
  readonly values = new Map<string, string>();
  replace(name: string, value: string) {
    this.values.set(name, value);
  }
  delete(name: string) {
    this.values.delete(name);
  }
}

function setup(env: Record<string, string | undefined> = {}) {
  const terminals = new FakeTerminals();
  const win = new WindowAccount(env, terminals, HOME);
  return { env, terminals, win };
}

describe("WindowAccount", () => {
  it("remembers the variable the window was opened with", () => {
    const opened = setup({ CLAUDE_CONFIG_DIR: "/opened/with" });
    expect(opened.win.launch).toBe("/opened/with");
    expect(opened.win.launchDir).toBe("/opened/with");
    expect(opened.win.inUse).toEqual({ dir: "/opened/with", source: "window" });
    // Claude Code ignores a relative folder there.
    expect(setup({ CLAUDE_CONFIG_DIR: "relative" }).win.launchDir).toBeUndefined();
    expect(setup().win.inUse).toEqual({ dir: undefined, source: "default" });
  });

  it("sets CLAUDE_CONFIG_DIR for the account every window follows", () => {
    const { env, terminals, win } = setup();
    expect(win.update({ accounts: [work], global: ID })).toBe(true);
    expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
    expect(terminals.values.get("CLAUDE_CONFIG_DIR")).toBe(dir);
    expect(win.inUse).toEqual({ dir, source: "global" });
  });

  it("removes the variable for the default account", () => {
    const { env, terminals, win } = setup({ CLAUDE_CONFIG_DIR: "/opened/with" });
    win.update({ global: ID, accounts: [work] });
    win.update({ global: "default" });
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
    expect(terminals.values.has("CLAUDE_CONFIG_DIR")).toBe(false);
    expect(win.effective).toMatchObject({ accountId: "default", dir: undefined });
  });

  it("goes back to the variable the window was opened with", () => {
    const { env, terminals, win } = setup({ CLAUDE_CONFIG_DIR: "/opened/with" });
    win.update({ global: ID, accounts: [work] });
    expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
    win.update({ global: null });
    expect(env.CLAUDE_CONFIG_DIR).toBe("/opened/with");
    // A terminal has it already.
    expect(terminals.values.has("CLAUDE_CONFIG_DIR")).toBe(false);

    const bare = setup();
    bare.win.update({ global: ID, accounts: [work] });
    bare.win.update({ global: null });
    expect("CLAUDE_CONFIG_DIR" in bare.env).toBe(false);
  });

  it("lets the project's account win", () => {
    const { env, win } = setup();
    win.update({ accounts: [work], global: "default" });
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
    win.update({ binding: { value: "WORK@example.com", file: "settings.local.json" } });
    expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
    expect(win.inUse).toEqual({ dir, source: "project" });
    win.update({ binding: undefined });
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
  });

  it("tells when the account in use changes, and not when it stays", () => {
    const { win } = setup();
    const seen: (string | null)[] = [];
    win.onDidChange((e) => seen.push(e.accountId));
    win.update({ accounts: [work] });
    win.update({ global: ID });
    win.update({ global: ID });
    win.update({ global: "default" });
    win.update({ global: "default", accounts: [] });
    expect(seen).toEqual([ID, "default"]);
  });

  it("sets the variable again when something else changed it", () => {
    const { env, win } = setup();
    win.update({ accounts: [work], global: ID });
    env.CLAUDE_CONFIG_DIR = "/tampered";
    expect(win.update({})).toBe(false);
    expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
  });
});

describe("applyConfigDir", () => {
  it("works without terminals", () => {
    const env: Record<string, string | undefined> = {};
    applyConfigDir(env, undefined, { source: "global", dir }, undefined);
    expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
    applyConfigDir(env, undefined, { source: "global", dir: undefined }, undefined);
    expect(env).toEqual({});
  });
});
