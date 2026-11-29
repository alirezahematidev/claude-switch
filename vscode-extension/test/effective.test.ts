import { describe, expect, it } from "vitest";

import type { Binding } from "../src/binding";
import type { BridgeAccount } from "../src/bindings/BridgeAccount";
import { resolveEffective, sourceOf, type EffectiveInput } from "../src/effective";

const HOME = "/Users/me";
const ID_WORK = "11111111-1111-4111-8111-111111111111";
const ID_HOME = "22222222-2222-4222-8222-222222222222";

const account = (id: string, email: string, extra: Partial<BridgeAccount> = {}): BridgeAccount => ({
  id,
  name: email.split("@")[0] ?? id,
  color: "blue",
  detail: email,
  configDir: `${HOME}/.claude-switch/profiles/${id}`,
  signedIn: true,
  status: "Signed in",
  ...extra,
});

const work = account(ID_WORK, "work@example.com");
const personal = account(ID_HOME, "me@home.example");
const accounts = [work, personal];

const bound = (value: string, file: Binding["file"] = "settings.local.json"): Binding => ({
  value,
  file,
});

const resolve = (input: Partial<EffectiveInput> = {}) =>
  resolveEffective({
    binding: undefined,
    global: null,
    accounts,
    launchDir: undefined,
    home: HOME,
    ...input,
  });

describe("the account of a window", () => {
  it("is the window's own when nothing else names one", () => {
    expect(resolve()).toEqual({ source: "window", accountId: "default", dir: undefined });
    expect(resolve({ launchDir: personal.configDir })).toEqual({
      source: "window",
      accountId: ID_HOME,
      dir: personal.configDir,
    });
    // A folder that is no account.
    expect(resolve({ launchDir: "/somewhere" })).toEqual({
      source: "window",
      accountId: null,
      dir: "/somewhere",
    });
  });

  it("is the account every window follows", () => {
    expect(resolve({ global: ID_WORK, launchDir: personal.configDir })).toEqual({
      source: "global",
      accountId: ID_WORK,
      dir: work.configDir,
    });
    // The default account: no variable at all, even when the window has one.
    expect(resolve({ global: "default", launchDir: personal.configDir })).toEqual({
      source: "global",
      accountId: "default",
      dir: undefined,
    });
  });

  it("is the project's account before the global one", () => {
    expect(resolve({ binding: bound("me@home.example"), global: ID_WORK })).toEqual({
      source: "project",
      accountId: ID_HOME,
      dir: personal.configDir,
      binding: bound("me@home.example"),
    });
    expect(resolve({ binding: bound(ID_WORK), global: ID_HOME })).toMatchObject({
      source: "project",
      accountId: ID_WORK,
    });
    expect(resolve({ binding: bound("default"), global: ID_WORK })).toEqual({
      source: "project",
      accountId: "default",
      dir: undefined,
      binding: bound("default"),
    });
  });

  it("falls back to the global account for a project's account it cannot use", () => {
    const unknown = resolve({ binding: bound("nobody@example.com"), global: ID_WORK });
    expect(unknown).toMatchObject({ source: "global", accountId: ID_WORK });
    expect(unknown.rejected?.reason).toBe(
      ".claude/settings.local.json names “nobody@example.com”, which is not a Claude Switch account.",
    );

    const signedOut = account(ID_HOME, "me@home.example", {
      signedIn: false,
      status: "Sign-in required",
    });
    const out = resolve({ binding: bound("me@home.example"), accounts: [work, signedOut] });
    expect(out).toMatchObject({ source: "window", accountId: "default", dir: undefined });
    expect(out.rejected?.reason).toContain("not signed in");

    const twin = account(ID_HOME, "work@example.com", {
      signedIn: false,
      status: "Duplicate account",
    });
    const dup = resolve({
      binding: bound(ID_HOME, "settings.json"),
      accounts: [twin],
      global: "default",
    });
    expect(dup).toMatchObject({ source: "global", accountId: "default" });
    expect(dup.rejected?.reason).toContain("repeats another account's email");
  });

  it("does not follow a global account that is gone, or became a duplicate", () => {
    expect(resolve({ global: "00000000-0000-4000-8000-000000000000", launchDir: "/x" })).toEqual({
      source: "window",
      accountId: null,
      dir: "/x",
      missing: "00000000-0000-4000-8000-000000000000",
    });
    const twin = account(ID_WORK, "me@home.example", {
      signedIn: false,
      status: "Duplicate account",
    });
    expect(resolve({ global: ID_WORK, accounts: [twin] })).toMatchObject({ source: "window" });
  });

  it("works before the accounts are known, from what needs no list", () => {
    // The profile folder is named after the account.
    expect(resolve({ accounts: undefined, global: ID_WORK })).toEqual({
      source: "global",
      accountId: ID_WORK,
      dir: `${HOME}/.claude-switch/profiles/${ID_WORK}`,
    });
    expect(resolve({ accounts: undefined, global: "default" })).toMatchObject({ dir: undefined });
    expect(
      resolve({ accounts: undefined, binding: bound("default"), global: ID_WORK }),
    ).toMatchObject({
      source: "project",
      accountId: "default",
    });
    // An email needs the list: the global account applies until it is known.
    const early = resolve({
      accounts: undefined,
      binding: bound("work@example.com"),
      global: ID_HOME,
    });
    expect(early).toMatchObject({ source: "global", accountId: ID_HOME });
    expect(early.rejected).toBeUndefined();
    expect(resolve({ accounts: undefined, global: "not-an-id", launchDir: "/x" })).toMatchObject({
      source: "window",
      dir: "/x",
    });
  });

  it("says where it comes from", () => {
    expect(sourceOf(resolve())).toBe("default");
    expect(sourceOf(resolve({ launchDir: "/x" }))).toBe("window");
    expect(sourceOf(resolve({ global: ID_WORK }))).toBe("global");
    expect(sourceOf(resolve({ global: "default" }))).toBe("global");
    expect(sourceOf(resolve({ binding: bound("default") }))).toBe("project");
  });
});
