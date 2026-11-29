/**
 * Which account the Claude Code extension uses, and how to read it.
 *
 * The Claude Code extension starts Claude Code with the editor window's
 * environment plus its `claudeCode.environmentVariables` setting; an entry
 * named `CLAUDE_CONFIG_DIR` with an absolute path there wins (documented). The
 * setting is machine-scoped, so VS Code keeps it in user settings and it
 * applies to every window, which is why Claude Switch no longer writes it:
 * it sets `CLAUDE_CONFIG_DIR` in the window's own extension host instead (see
 * `window-account.ts`) and only reads the setting to adopt an entry an older
 * version or the desktop app left there.
 */
import * as os from "node:os";
import * as path from "node:path";

import type { BridgeAccount } from "./bindings/BridgeAccount";
import type { BridgeConversation } from "./bindings/BridgeConversation";

export const CONFIG_DIR = "CLAUDE_CONFIG_DIR";

export interface EnvEntry {
  name: string;
  value: string;
}

/**
 * The built-in account for Claude Code's own default login: `claude` with no
 * `CLAUDE_CONFIG_DIR` (`~/.claude`, `~/.claude.json` and the un-suffixed
 * Keychain item). Setting `CLAUDE_CONFIG_DIR=~/.claude` is not the same.
 */
export const DEFAULT_ID = "default";
export const DEFAULT_NAME = "Default (~/.claude)";

/**
 * Where the account in use comes from: the project's Claude settings
 * (`project`), the selection every window follows (`global`), a
 * `CLAUDE_CONFIG_DIR` entry left in `claudeCode.environmentVariables` that
 * Claude Switch does not manage (`settings`), the environment the window was
 * opened with (`window`), or none of those (`default`).
 */
export type AccountSource = "project" | "global" | "settings" | "window" | "default";

export interface InUse {
  /** The profile folder, or `undefined` for Claude Code's default. */
  dir: string | undefined;
  source: AccountSource;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return value === null || value === undefined ? "" : JSON.stringify(value);
}

/** The setting as name/value pairs (it may be a list or an object). */
function entries(value: unknown): EnvEntry[] {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.flatMap((item) =>
      isRecord(item) && typeof item.name === "string"
        ? [{ name: item.name, value: asText(item.value) }]
        : [],
    );
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([name, v]) => ({ name, value: asText(v) }));
  }
  return [];
}

/** `CLAUDE_CONFIG_DIR` from the setting, read the way the extension reads it. */
export function configDirFromSetting(value: unknown): string | undefined {
  return entries(value)
    .filter((e) => e.name === CONFIG_DIR && path.isAbsolute(e.value))
    .map((e) => e.value)
    .at(-1);
}

/**
 * The setting with its `CLAUDE_CONFIG_DIR` entry set to `dir`, or removed.
 * Other variables are kept. `undefined` means "remove the setting".
 */
export function withConfigDir(value: unknown, dir: string | undefined): unknown {
  if (isRecord(value)) {
    const next = { ...value };
    delete next[CONFIG_DIR];
    if (dir !== undefined) next[CONFIG_DIR] = dir;
    return Object.keys(next).length > 0 ? next : undefined;
  }
  const items: unknown[] = Array.isArray(value) ? value : [];
  const kept = items.filter((item) => !(isRecord(item) && item.name === CONFIG_DIR));
  const next = dir === undefined ? kept : [...kept, { name: CONFIG_DIR, value: dir }];
  return next.length > 0 ? next : undefined;
}

export function configDirInUse(
  setting: unknown,
  windowEnv: Record<string, string | undefined>,
): InUse {
  const fromSetting = configDirFromSetting(setting);
  if (fromSetting) return { dir: fromSetting, source: "settings" };
  const fromWindow = windowEnv[CONFIG_DIR];
  if (fromWindow && path.isAbsolute(fromWindow)) return { dir: fromWindow, source: "window" };
  return { dir: undefined, source: "default" };
}

export function sameDir(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** Two `CLAUDE_CONFIG_DIR` values, where `undefined` is the default account. */
export function sameConfigDir(a: string | undefined, b: string | undefined): boolean {
  return a === undefined || b === undefined ? a === b : sameDir(a, b);
}

/** True for the status of an account that repeats another account's email. */
export function isDuplicateStatus(status: string): boolean {
  return /duplicate/i.test(status);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True for a Claude Switch profile folder (`~/.claude-switch/profiles/<id>`),
 * whether or not an account still uses it.
 */
export function isClaudeSwitchProfile(dir: string, home = os.homedir()): boolean {
  const resolved = path.resolve(dir);
  return (
    path.dirname(resolved) === path.join(home, ".claude-switch", "profiles") &&
    UUID.test(path.basename(resolved))
  );
}

export function accountFor(
  accounts: readonly BridgeAccount[],
  dir: string | undefined,
): BridgeAccount | undefined {
  return dir === undefined ? undefined : accounts.find((a) => sameDir(a.configDir, dir));
}

/**
 * How to run `claude` (with `args`) as the default account: `env -u
 * CLAUDE_CONFIG_DIR <claude> …`, which holds even when the window sets
 * `CLAUDE_CONFIG_DIR` for the account it uses. A terminal's own `env` option
 * would be set again by the variable collection of this window.
 */
export function defaultClaudeLaunch(
  claude: string,
  args: readonly string[] = [],
): { shellPath: string; shellArgs: string[] } {
  return { shellPath: "/usr/bin/env", shellArgs: ["-u", CONFIG_DIR, claude, ...args] };
}

/** `~/.claude-switch/profiles/<id>`: where an account's profile lives. */
export function profileDir(id: string, home = os.homedir()): string {
  return path.join(home, ".claude-switch", "profiles", id);
}

export function isProfileId(id: string): boolean {
  return UUID.test(id);
}

/** What to do about a `CLAUDE_CONFIG_DIR` entry in the Claude Code setting. */
export interface SettingMigration {
  /**
   * The selection the entry stands for (an account id, or `DEFAULT_ID`);
   * `undefined` when the entry is a folder Claude Switch does not manage.
   */
  adopt: string | undefined;
  /** The setting without the entry; `undefined` means "remove the setting". */
  next: unknown;
  /** The folder, when the entry is one the user set and is left in place. */
  custom: string | undefined;
}

/**
 * Older versions, and the desktop app, select an account by writing
 * `CLAUDE_CONFIG_DIR` into the machine-scoped Claude Code setting, which wins
 * over every window's own environment. Claude Switch now keeps the selection
 * in its own file and sets the variable per window, so such an entry is
 * adopted as the selection and removed. A Claude Switch profile maps to its
 * account, `~/.claude` to the default account, and any other folder is the
 * user's own choice and stays. `undefined` when there is no entry.
 */
export function planSettingMigration(
  value: unknown,
  accounts: readonly BridgeAccount[] | undefined,
  home = os.homedir(),
): SettingMigration | undefined {
  const dir = configDirFromSetting(value);
  if (dir === undefined) return undefined;
  const known = accounts && accountFor(accounts, dir);
  let adopt: string | undefined;
  if (known) adopt = known.id;
  else if (isClaudeSwitchProfile(dir, home)) adopt = path.basename(path.resolve(dir));
  else if (sameDir(dir, path.join(home, ".claude"))) adopt = DEFAULT_ID;
  if (adopt === undefined) return { adopt, next: value, custom: dir };
  return { adopt, next: withConfigDir(value, undefined), custom: undefined };
}

/** Accounts as `parseAccounts` reads them back; `undefined` when they do not fit. */
export function parseAccounts(value: unknown): BridgeAccount[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: unknown[] = value;
  const accounts: BridgeAccount[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.color !== "string" ||
      typeof item.configDir !== "string" ||
      typeof item.signedIn !== "boolean" ||
      typeof item.status !== "string" ||
      !(item.detail === null || typeof item.detail === "string")
    ) {
      return undefined;
    }
    accounts.push({
      id: item.id,
      name: item.name,
      color: item.color,
      detail: item.detail,
      configDir: item.configDir,
      signedIn: item.signedIn,
      status: item.status,
    });
  }
  return accounts;
}

/** Theme colors closest to Claude Switch's account colors. */
export const ACCOUNT_THEME_COLORS: Record<string, string> = {
  blue: "charts.blue",
  violet: "charts.purple",
  green: "charts.green",
  orange: "charts.orange",
  pink: "terminal.ansiMagenta",
  teal: "terminal.ansiCyan",
  amber: "charts.yellow",
  red: "charts.red",
  sky: "terminal.ansiBrightBlue",
  slate: "descriptionForeground",
};

/** Conversations from several folders, newest first, each session once. */
export function mergeConversations(
  lists: readonly { directory: string; conversations: readonly BridgeConversation[] }[],
): (BridgeConversation & { directory: string })[] {
  const seen = new Map<string, BridgeConversation & { directory: string }>();
  for (const { directory, conversations } of lists) {
    for (const c of conversations) {
      const prev = seen.get(c.sessionId);
      if (!prev || prev.modifiedAt < c.modifiedAt) seen.set(c.sessionId, { ...c, directory });
    }
  }
  return [...seen.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];

/** "just now", "5 minutes ago", "yesterday". */
export function formatAgo(iso: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (Number.isNaN(seconds) || Math.abs(seconds) < 45) return "just now";
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return relative.format(Math.round(seconds / 60), "minute");
}

/**
 * The Claude Code extension's documented link for opening a conversation of
 * the focused window's workspace in a tab, with a message placed (not sent)
 * in its message box. Characters that change the meaning of a link query are
 * dropped from the message, which is only a nudge.
 */
export function claudeLink(scheme: string, sessionId?: string, message?: string): string {
  const query: string[] = [];
  if (sessionId) query.push(`session=${encodeURIComponent(sessionId)}`);
  const text = message
    ?.replace(/[&=#+%?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text) query.push(`prompt=${encodeURIComponent(text)}`);
  return `${scheme}://anthropic.claude-code/open${query.length > 0 ? `?${query.join("&")}` : ""}`;
}
