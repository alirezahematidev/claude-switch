import { describe, expect, it } from "vitest";

import {
  accountFor,
  claudeLink,
  configDirFromSetting,
  configDirInUse,
  defaultClaudeLaunch,
  formatAgo,
  isClaudeSwitchProfile,
  isDuplicateStatus,
  mergeConversations,
  parseAccounts,
  planSettingMigration,
  profileDir,
  sameConfigDir,
  withConfigDir,
} from "../src/accounts";
import type { BridgeAccount } from "../src/bindings/BridgeAccount";

const work: BridgeAccount = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Work",
  color: "blue",
  detail: "me@work.example",
  configDir: "/Users/me/.claude-switch/profiles/11111111-1111-4111-8111-111111111111",
  signedIn: true,
  status: "Signed in",
};

describe("the Claude Code setting", () => {
  it("is read the way the Claude Code extension reads it", () => {
    expect(configDirFromSetting(undefined)).toBeUndefined();
    expect(
      configDirFromSetting([
        { name: "FOO", value: "1" },
        { name: "CLAUDE_CONFIG_DIR", value: "relative" },
        { name: "CLAUDE_CONFIG_DIR", value: "/first" },
        { name: "CLAUDE_CONFIG_DIR", value: "/second" },
        "junk",
      ]),
    ).toBe("/second");
    expect(configDirFromSetting({ CLAUDE_CONFIG_DIR: "/obj" })).toBe("/obj");
  });

  it("changes only its own entry", () => {
    const proxy = { name: "HTTPS_PROXY", value: "http://proxy" };
    expect(withConfigDir(undefined, "/b")).toEqual([{ name: "CLAUDE_CONFIG_DIR", value: "/b" }]);
    expect(withConfigDir([proxy, { name: "CLAUDE_CONFIG_DIR", value: "/a" }], "/b")).toEqual([
      proxy,
      { name: "CLAUDE_CONFIG_DIR", value: "/b" },
    ]);
    expect(withConfigDir([proxy, { name: "CLAUDE_CONFIG_DIR", value: "/a" }], undefined)).toEqual([
      proxy,
    ]);
    expect(withConfigDir([{ name: "CLAUDE_CONFIG_DIR", value: "/a" }], undefined)).toBeUndefined();
    expect(withConfigDir({ CLAUDE_CONFIG_DIR: "/a", X: "1" }, "/b")).toEqual({
      X: "1",
      CLAUDE_CONFIG_DIR: "/b",
    });
    expect(withConfigDir({ CLAUDE_CONFIG_DIR: "/a" }, undefined)).toBeUndefined();
  });

  it("decides which account is in use", () => {
    const setting = [{ name: "CLAUDE_CONFIG_DIR", value: work.configDir }];
    expect(configDirInUse(setting, { CLAUDE_CONFIG_DIR: "/window" })).toEqual({
      dir: work.configDir,
      source: "settings",
    });
    expect(configDirInUse(undefined, { CLAUDE_CONFIG_DIR: "/window" })).toEqual({
      dir: "/window",
      source: "window",
    });
    expect(configDirInUse([], {})).toEqual({ dir: undefined, source: "default" });
    expect(accountFor([work], `${work.configDir}/`)).toBe(work);
    expect(accountFor([work], "/elsewhere")).toBeUndefined();
    expect(accountFor([work], undefined)).toBeUndefined();
  });
});

describe("conversations", () => {
  it("are merged across folders, newest copy first", () => {
    const merged = mergeConversations([
      {
        directory: "/a",
        conversations: [
          { sessionId: "s1", accountId: "x", modifiedAt: "2026-10-25T10:00:00Z", sizeBytes: 1 },
          { sessionId: "s2", accountId: "x", modifiedAt: "2026-10-25T08:00:00Z", sizeBytes: 1 },
        ],
      },
      {
        directory: "/b",
        conversations: [
          { sessionId: "s3", accountId: null, modifiedAt: "2026-10-25T09:00:00Z", sizeBytes: 1 },
        ],
      },
    ]);
    expect(merged.map((c) => [c.sessionId, c.directory])).toEqual([
      ["s1", "/a"],
      ["s3", "/b"],
      ["s2", "/a"],
    ]);
  });

  it("formats recency", () => {
    const now = Date.parse("2026-10-25T12:00:00Z");
    expect(formatAgo("2026-10-25T11:59:50Z", now)).toBe("just now");
    expect(formatAgo("2026-10-25T11:55:00Z", now)).toBe("5 minutes ago");
    expect(formatAgo("2026-10-24T11:00:00Z", now)).toBe("yesterday");
  });
});

describe("the Claude Code link", () => {
  it("follows the documented form", () => {
    expect(claudeLink("vscode")).toBe("vscode://anthropic.claude-code/open");
    expect(claudeLink("cursor", "abc", "Continue where you left off.")).toBe(
      "cursor://anthropic.claude-code/open?session=abc&prompt=Continue%20where%20you%20left%20off.",
    );
    // Characters that would change the query are dropped from the message.
    expect(claudeLink("vscode", "abc", "a&b=c #1 + 50%?")).toBe(
      "vscode://anthropic.claude-code/open?session=abc&prompt=a%20b%20c%201%2050",
    );
    expect(claudeLink("vscode", "abc", "   ")).toBe(
      "vscode://anthropic.claude-code/open?session=abc",
    );
  });
});

describe("Claude Switch profile folders", () => {
  it("are recognized whether or not an account still uses them", () => {
    const home = "/Users/me";
    const id = "0b7d4c1e-9a55-4f0e-8a51-2d3c4b5a6f70";
    expect(isClaudeSwitchProfile(`/Users/me/.claude-switch/profiles/${id}`, home)).toBe(true);
    expect(isClaudeSwitchProfile(`/Users/me/.claude-switch/profiles/${id}/`, home)).toBe(true);
    expect(isClaudeSwitchProfile(`/Users/me/.claude-switch/profiles/not-an-id`, home)).toBe(false);
    expect(isClaudeSwitchProfile(`/Users/me/.claude-switch/profiles/${id}/x`, home)).toBe(false);
    expect(isClaudeSwitchProfile(`/Users/other/.claude-switch/profiles/${id}`, home)).toBe(false);
    expect(isClaudeSwitchProfile("/Users/me/.claude", home)).toBe(false);
  });
});

describe("an account left in the Claude Code setting", () => {
  const home = "/Users/me";
  const id = "0b7d4c1e-9a55-4f0e-8a51-2d3c4b5a6f70";
  const profile = `${home}/.claude-switch/profiles/${id}`;
  const proxy = { name: "HTTPS_PROXY", value: "http://proxy" };

  it("is adopted and removed, keeping the other entries", () => {
    const setting = [proxy, { name: "CLAUDE_CONFIG_DIR", value: profile }];
    expect(planSettingMigration(setting, undefined, home)).toEqual({
      adopt: id,
      next: [proxy],
      custom: undefined,
    });
    expect(planSettingMigration([{ name: "CLAUDE_CONFIG_DIR", value: profile }], [], home)).toEqual(
      {
        adopt: id,
        next: undefined,
        custom: undefined,
      },
    );
    expect(planSettingMigration({ CLAUDE_CONFIG_DIR: `${profile}/`, X: "1" }, [], home)).toEqual({
      adopt: id,
      next: { X: "1" },
      custom: undefined,
    });
  });

  it("maps a folder to its account", () => {
    const other = { ...work, id: "renamed", configDir: "/Volumes/profiles/x" };
    expect(
      planSettingMigration(
        [{ name: "CLAUDE_CONFIG_DIR", value: "/Volumes/profiles/x" }],
        [other],
        home,
      ),
    ).toMatchObject({ adopt: "renamed" });
  });

  it("maps ~/.claude to the default account", () => {
    expect(
      planSettingMigration([{ name: "CLAUDE_CONFIG_DIR", value: `${home}/.claude` }], [], home),
    ).toMatchObject({ adopt: "default", next: undefined });
  });

  it("leaves a folder the user chose alone", () => {
    const setting = [proxy, { name: "CLAUDE_CONFIG_DIR", value: "/Volumes/mine" }];
    expect(planSettingMigration(setting, [], home)).toEqual({
      adopt: undefined,
      next: setting,
      custom: "/Volumes/mine",
    });
  });

  it("has nothing to do without an entry, or with one Claude Code ignores", () => {
    expect(planSettingMigration(undefined, [], home)).toBeUndefined();
    expect(planSettingMigration([proxy], [], home)).toBeUndefined();
    expect(
      planSettingMigration([{ name: "CLAUDE_CONFIG_DIR", value: "relative/path" }], [], home),
    ).toBeUndefined();
  });
});

describe("the default account", () => {
  it("runs Claude Code without CLAUDE_CONFIG_DIR", () => {
    expect(defaultClaudeLaunch("/Users/me/.local/bin/claude", ["auth", "login"])).toEqual({
      shellPath: "/usr/bin/env",
      shellArgs: ["-u", "CLAUDE_CONFIG_DIR", "/Users/me/.local/bin/claude", "auth", "login"],
    });
    expect(defaultClaudeLaunch("/claude").shellArgs).toEqual([
      "-u",
      "CLAUDE_CONFIG_DIR",
      "/claude",
    ]);
  });

  it("compares folders where none means the default account", () => {
    expect(sameConfigDir(undefined, undefined)).toBe(true);
    expect(sameConfigDir(undefined, "/a")).toBe(false);
    expect(sameConfigDir("/a", undefined)).toBe(false);
    expect(sameConfigDir("/a/", "/a")).toBe(true);
  });
});

describe("accounts", () => {
  it("know a duplicate by its status", () => {
    expect(isDuplicateStatus("duplicate")).toBe(true);
    expect(isDuplicateStatus("Duplicate account")).toBe(true);
    expect(isDuplicateStatus("Signed in")).toBe(false);
  });

  it("have their profile in the managed folder", () => {
    expect(profileDir("abc", "/Users/me")).toBe("/Users/me/.claude-switch/profiles/abc");
  });

  it("are read back from what was saved, or not at all", () => {
    expect(parseAccounts(JSON.parse(JSON.stringify([work])))).toEqual([work]);
    expect(parseAccounts([{ ...work, detail: null }])).toEqual([{ ...work, detail: null }]);
    expect(parseAccounts(undefined)).toBeUndefined();
    expect(parseAccounts({})).toBeUndefined();
    expect(parseAccounts([{ ...work, signedIn: "yes" }])).toBeUndefined();
    expect(parseAccounts([{ id: "x" }])).toBeUndefined();
    expect(parseAccounts([])).toEqual([]);
  });
});
