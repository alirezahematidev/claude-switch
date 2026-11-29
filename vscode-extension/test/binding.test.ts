import { describe, expect, it } from "vitest";

import {
  bindingProblem,
  bindingValue,
  bindingValueFor,
  editBinding,
  matchBinding,
  parseSettings,
  pickBinding,
} from "../src/binding";
import type { BridgeAccount } from "../src/bindings/BridgeAccount";

const account = (id: string, extra: Partial<BridgeAccount> = {}): BridgeAccount => ({
  id,
  name: id.toUpperCase(),
  color: "blue",
  detail: `${id}@Example.com`,
  configDir: `/Users/me/.claude-switch/profiles/${id}`,
  signedIn: true,
  status: "Signed in",
  ...extra,
});

const work = account("work");
const home = account("home");

const text = (value: unknown, indent: string | number = 2) =>
  `${JSON.stringify(value, null, indent)}\n`;

describe("reading a project's settings", () => {
  it("takes env.CLAUDE_SWITCH_ACCOUNT", () => {
    expect(bindingValue(text({ env: { CLAUDE_SWITCH_ACCOUNT: "me@work.example" } }))).toBe(
      "me@work.example",
    );
    expect(bindingValue(text({ env: { CLAUDE_SWITCH_ACCOUNT: "  default " } }))).toBe("default");
  });

  it("ignores what is not a name", () => {
    expect(bindingValue(undefined)).toBeUndefined();
    expect(bindingValue("")).toBeUndefined();
    expect(bindingValue("{ not json")).toBeUndefined();
    expect(bindingValue("[]")).toBeUndefined();
    expect(bindingValue(text({}))).toBeUndefined();
    expect(bindingValue(text({ env: "x" }))).toBeUndefined();
    expect(bindingValue(text({ env: { CLAUDE_SWITCH_ACCOUNT: "" } }))).toBeUndefined();
    expect(bindingValue(text({ env: { CLAUDE_SWITCH_ACCOUNT: 3 } }))).toBeUndefined();
    expect(bindingValue(text({ CLAUDE_SWITCH_ACCOUNT: "a" }))).toBeUndefined();
  });

  it("reads files with comments and trailing commas, as Claude Code's editors write them", () => {
    const commented = `{
      // personal
      "permissions": { "allow": ["Bash(ls)",], },
      /* the account */
      "env": { "CLAUDE_SWITCH_ACCOUNT": "a@b.c", "URL": "http://x//y" },
    }`;
    expect(bindingValue(commented)).toBe("a@b.c");
    const parsed = parseSettings(commented);
    expect(parsed.ok && parsed.jsonc).toBe(true);
    expect(parseSettings("﻿{}")).toEqual({ ok: true, value: {}, jsonc: false });
    expect(parseSettings("{ nope")).toEqual({ ok: false });
  });

  it("prefers settings.local.json over settings.json", () => {
    const local = text({ env: { CLAUDE_SWITCH_ACCOUNT: "local" } });
    const shared = text({ env: { CLAUDE_SWITCH_ACCOUNT: "shared" } });
    expect(pickBinding({ "settings.local.json": local, "settings.json": shared })).toEqual({
      value: "local",
      file: "settings.local.json",
    });
    expect(pickBinding({ "settings.json": shared })).toEqual({
      value: "shared",
      file: "settings.json",
    });
    // A local file without the key does not hide the shared one.
    expect(
      pickBinding({ "settings.local.json": text({ model: "x" }), "settings.json": shared }),
    ).toEqual({
      value: "shared",
      file: "settings.json",
    });
    expect(pickBinding({})).toBeUndefined();
  });
});

describe("editing a project's settings", () => {
  it("creates the file", () => {
    expect(editBinding(undefined, "me@work.example")).toEqual({
      ok: true,
      changed: true,
      text: text({ env: { CLAUDE_SWITCH_ACCOUNT: "me@work.example" } }),
    });
    expect(editBinding("  \n", "default")).toMatchObject({ ok: true, changed: true });
    // Nothing to remove, nothing to create.
    expect(editBinding(undefined, undefined)).toEqual({ ok: true, changed: false, text: "" });
  });

  it("keeps every other key, in order", () => {
    const before = text({
      model: "opus",
      permissions: { allow: ["Bash(ls)"], deny: [] },
      env: { FOO: "1" },
      hooks: {},
    });
    const edit = editBinding(before, "me@work.example");
    expect(edit.ok ? JSON.parse(edit.text) : undefined).toEqual({
      model: "opus",
      permissions: { allow: ["Bash(ls)"], deny: [] },
      env: { FOO: "1", CLAUDE_SWITCH_ACCOUNT: "me@work.example" },
      hooks: {},
    });
    expect(edit.ok ? Object.keys(JSON.parse(edit.text) as object) : undefined).toEqual([
      "model",
      "permissions",
      "env",
      "hooks",
    ]);
  });

  it("replaces the value where it is", () => {
    const before = text({ env: { A: "1", CLAUDE_SWITCH_ACCOUNT: "old", B: "2" } });
    const edit = editBinding(before, "new");
    expect(edit).toEqual({
      ok: true,
      changed: true,
      text: text({ env: { A: "1", CLAUDE_SWITCH_ACCOUNT: "new", B: "2" } }),
    });
    expect(editBinding(edit.ok ? edit.text : "", "new")).toMatchObject({ changed: false });
  });

  it("keeps the file's indentation, line endings and final newline", () => {
    const tabs = JSON.stringify({ model: "x" }, null, "\t");
    expect(editBinding(tabs, "a")).toEqual({
      ok: true,
      changed: true,
      text: JSON.stringify({ model: "x", env: { CLAUDE_SWITCH_ACCOUNT: "a" } }, null, "\t"),
    });
    const four = text({ model: "x" }, 4);
    expect(editBinding(four, "a")).toMatchObject({
      text: text({ model: "x", env: { CLAUDE_SWITCH_ACCOUNT: "a" } }, 4),
    });
    const crlf = text({ model: "x" }).replace(/\n/g, "\r\n");
    expect(editBinding(crlf, "a")).toMatchObject({
      text: text({ model: "x", env: { CLAUDE_SWITCH_ACCOUNT: "a" } }).replace(/\n/g, "\r\n"),
    });
    const bare = JSON.stringify({ model: "x" });
    const edit = editBinding(bare, "a");
    expect(edit.ok && edit.text.endsWith("\n")).toBe(false);
  });

  it("removes the key, and env with it once empty", () => {
    expect(
      editBinding(text({ model: "x", env: { CLAUDE_SWITCH_ACCOUNT: "a" } }), undefined),
    ).toEqual({
      ok: true,
      changed: true,
      text: text({ model: "x" }),
    });
    expect(
      editBinding(text({ env: { CLAUDE_SWITCH_ACCOUNT: "a", FOO: "1" } }), undefined),
    ).toMatchObject({ text: text({ env: { FOO: "1" } }) });
    expect(editBinding(text({ env: { CLAUDE_SWITCH_ACCOUNT: "a" } }), undefined)).toMatchObject({
      text: "{}\n",
    });
    expect(editBinding(text({ model: "x" }), undefined)).toMatchObject({ changed: false });
  });

  it("refuses a file it cannot rewrite without losing something", () => {
    expect(editBinding("{ nope", "a")).toEqual({ ok: false, reason: "it is not valid JSON" });
    expect(editBinding("[]", "a")).toEqual({ ok: false, reason: "it is not a JSON object" });
    expect(editBinding(text({ env: [] }), "a")).toEqual({
      ok: false,
      reason: "its env is not an object",
    });
    expect(editBinding('{ // mine\n "model": "x" }', "a")).toEqual({
      ok: false,
      reason: "it has comments, which would be lost",
    });
  });
});

describe("naming an account", () => {
  it("writes the email when there is one, else the id", () => {
    expect(bindingValueFor(work)).toBe("work@Example.com");
    expect(bindingValueFor({ id: "x", detail: "my label" })).toBe("x");
    expect(bindingValueFor({ id: "x", detail: null })).toBe("x");
    expect(bindingValueFor({ id: "default", detail: "me@home.example" })).toBe("default");
  });

  it("matches the email without regard to case, the id, or default", () => {
    const accounts = [work, home];
    expect(matchBinding("WORK@example.COM", accounts)).toEqual({ kind: "account", account: work });
    expect(matchBinding("home", accounts)).toEqual({ kind: "account", account: home });
    expect(matchBinding("Default", accounts)).toEqual({ kind: "default" });
    expect(matchBinding("nobody@example.com", accounts)).toEqual({
      kind: "unusable",
      reason: "unknown",
    });
    expect(matchBinding("default", [])).toEqual({ kind: "default" });
  });

  it("does not use a duplicate or a signed-out account", () => {
    const twin = account("twin", {
      detail: "work@Example.com",
      signedIn: false,
      status: "Duplicate account",
    });
    const out = account("out", { signedIn: false, status: "Sign-in required" });
    expect(matchBinding("twin", [twin])).toEqual({
      kind: "unusable",
      reason: "duplicate",
      account: twin,
    });
    // The signed-in account that has the email is the one.
    expect(matchBinding("work@example.com", [twin, work])).toEqual({
      kind: "account",
      account: work,
    });
    expect(matchBinding("out", [out])).toEqual({
      kind: "unusable",
      reason: "signedOut",
      account: out,
    });
  });

  it("says why a name was not used", () => {
    const binding = { value: "x@y.z", file: "settings.local.json" } as const;
    expect(bindingProblem(binding, { kind: "unusable", reason: "unknown" })).toBe(
      ".claude/settings.local.json names “x@y.z”, which is not a Claude Switch account.",
    );
    expect(bindingProblem(binding, { kind: "unusable", reason: "signedOut", account: work })).toBe(
      ".claude/settings.local.json names WORK, which is not signed in.",
    );
    expect(
      bindingProblem(binding, { kind: "unusable", reason: "duplicate", account: work }),
    ).toContain("repeats another account's email");
    expect(bindingProblem(binding, { kind: "default" })).toBe("");
  });
});
