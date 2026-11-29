import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindingPath, claudeSettingsPath, readBinding, writeBinding } from "../src/project-binding";

let folder: string;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "claude-switch-project-"));
});
afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

const local = () => claudeSettingsPath(folder, "settings.local.json");
const shared = () => claudeSettingsPath(folder, "settings.json");
const put = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

describe("a project's account in its folder", () => {
  it("is read from settings.local.json before settings.json", () => {
    expect(readBinding(folder)).toBeUndefined();
    put(shared(), '{"env":{"CLAUDE_SWITCH_ACCOUNT":"team@example.com"}}');
    expect(readBinding(folder)).toEqual({ value: "team@example.com", file: "settings.json" });
    put(local(), '{"env":{"CLAUDE_SWITCH_ACCOUNT":"me@example.com"}}');
    expect(readBinding(folder)).toEqual({ value: "me@example.com", file: "settings.local.json" });
    expect(bindingPath({ value: "x", file: "settings.local.json" })).toBe(
      ".claude/settings.local.json",
    );
  });

  it("is written to a new settings.local.json, creating .claude", () => {
    expect(writeBinding(folder, "me@example.com")).toEqual({
      ok: true,
      file: local(),
      changed: true,
    });
    expect(JSON.parse(fs.readFileSync(local(), "utf8"))).toEqual({
      env: { CLAUDE_SWITCH_ACCOUNT: "me@example.com" },
    });
    expect(readBinding(folder)?.value).toBe("me@example.com");
    expect(fs.readdirSync(path.dirname(local()))).toEqual(["settings.local.json"]);
  });

  it("keeps the other keys of an existing file, and its mode", () => {
    put(
      local(),
      JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, env: { FOO: "1" } }, null, 2),
    );
    fs.chmodSync(local(), 0o600);
    expect(writeBinding(folder, "default")).toMatchObject({ ok: true, changed: true });
    expect(JSON.parse(fs.readFileSync(local(), "utf8"))).toEqual({
      permissions: { allow: ["Bash(ls)"] },
      env: { FOO: "1", CLAUDE_SWITCH_ACCOUNT: "default" },
    });
    expect(fs.statSync(local()).mode & 0o777).toBe(0o600);
    expect(writeBinding(folder, "default")).toMatchObject({ ok: true, changed: false });
  });

  it("is removed again, without deleting the file", () => {
    put(local(), JSON.stringify({ model: "opus", env: { CLAUDE_SWITCH_ACCOUNT: "a" } }));
    expect(writeBinding(folder, undefined)).toMatchObject({ ok: true, changed: true });
    expect(JSON.parse(fs.readFileSync(local(), "utf8"))).toEqual({ model: "opus" });
    expect(readBinding(folder)).toBeUndefined();
    // Nothing to remove from a folder without the file: nothing is created.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "claude-switch-empty-"));
    try {
      expect(writeBinding(empty, undefined)).toMatchObject({ ok: true, changed: false });
      expect(fs.existsSync(path.join(empty, ".claude"))).toBe(false);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("never touches the shared settings.json", () => {
    const text = '{\n  "env": { "CLAUDE_SWITCH_ACCOUNT": "team@example.com" }\n}\n';
    put(shared(), text);
    expect(writeBinding(folder, "me@example.com")).toMatchObject({ ok: true });
    expect(fs.readFileSync(shared(), "utf8")).toBe(text);
    expect(readBinding(folder)?.file).toBe("settings.local.json");
  });

  it("leaves a file it cannot edit as it is", () => {
    const text = '{ // mine\n  "model": "x" }';
    put(local(), text);
    const result = writeBinding(folder, "me@example.com");
    expect(result).toEqual({
      ok: false,
      file: local(),
      reason: "settings.local.json cannot be edited: it has comments, which would be lost.",
    });
    expect(fs.readFileSync(local(), "utf8")).toBe(text);
  });
});
