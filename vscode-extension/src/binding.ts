/**
 * An account per project: the account a project uses is named in the
 * project's own Claude Code settings,
 *
 *     // <folder>/.claude/settings.local.json   (personal, Claude Code ignores it in git)
 *     { "env": { "CLAUDE_SWITCH_ACCOUNT": "me@work.example" } }
 *
 * `settings.local.json` wins over `settings.json`. The value is the account's
 * email, its id, or `default` for Claude Code's own default login. It sits in
 * `env`, so the file stays valid against Claude Code's settings schema (which
 * does not know a Claude Switch key); Claude Code itself ignores it. No VS
 * Code dependency, so it is tested directly.
 */
import { DEFAULT_ID, isDuplicateStatus, isRecord } from "./accounts";
import type { BridgeAccount } from "./bindings/BridgeAccount";

export const BINDING_KEY = "CLAUDE_SWITCH_ACCOUNT";

/** The files in a folder's `.claude`, in order of precedence. */
export const BINDING_FILES = ["settings.local.json", "settings.json"] as const;
export type BindingFile = (typeof BINDING_FILES)[number];

/** A project's account as its settings name it. */
export interface Binding {
  value: string;
  file: BindingFile;
}

/** The text of a settings file as JSON, without comments and trailing commas. */
function stripJsonc(text: string): { text: string; changed: boolean } {
  let out = "";
  let changed = false;
  let i = 0;
  const skipSpace = (from: number): number => {
    let j = from;
    for (;;) {
      const c = text[j];
      if (c !== undefined && /\s/.test(c)) j++;
      else if (c === "/" && text[j + 1] === "/") {
        while (j < text.length && text[j] !== "\n") j++;
      } else if (c === "/" && text[j + 1] === "*") {
        const end = text.indexOf("*/", j + 2);
        j = end === -1 ? text.length : end + 2;
      } else return j;
    }
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      changed = true;
      i = skipSpace(i);
    } else if (c === ",") {
      const next = skipSpace(i + 1);
      if (text[next] === "}" || text[next] === "]") {
        changed = true;
        i++;
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return { text: out, changed };
}

export type Parsed =
  | { ok: true; value: unknown; /** Comments or trailing commas were there. */ jsonc: boolean }
  | { ok: false };

/** Parses a settings file; Claude Code's files are JSON, sometimes with comments. */
export function parseSettings(text: string): Parsed {
  const source = text.replace(/^\uFEFF/, "");
  try {
    return { ok: true, value: JSON.parse(source), jsonc: false };
  } catch {
    // Fall through to the lenient reading.
  }
  const lenient = stripJsonc(source);
  if (!lenient.changed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(lenient.text), jsonc: true };
  } catch {
    return { ok: false };
  }
}

/** `env.CLAUDE_SWITCH_ACCOUNT` of a settings file's text, when set. */
export function bindingValue(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const parsed = parseSettings(text);
  if (!parsed.ok || !isRecord(parsed.value) || !isRecord(parsed.value.env)) return undefined;
  const value = parsed.value.env[BINDING_KEY];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The binding that applies, from the files' contents (`undefined` for a
 * missing file): `settings.local.json` first, then `settings.json`.
 */
export function pickBinding(
  files: Partial<Record<BindingFile, string | undefined>>,
): Binding | undefined {
  for (const file of BINDING_FILES) {
    const value = bindingValue(files[file]);
    if (value !== undefined) return { value, file };
  }
  return undefined;
}

export type Edit = { ok: true; text: string; changed: boolean } | { ok: false; reason: string };

function indentOf(text: string): string {
  return /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
}

/**
 * The settings file's text with `env.CLAUDE_SWITCH_ACCOUNT` set to `value`,
 * or removed when `value` is `undefined` (`env` goes with it once empty).
 * Every other key stays, in order; the file keeps its indentation, line
 * endings and final newline. A file with comments is refused rather than
 * rewritten without them. `text` is `undefined` for a file that does not
 * exist yet.
 */
export function editBinding(text: string | undefined, value: string | undefined): Edit {
  if (text === undefined || text.trim() === "") {
    if (value === undefined) return { ok: true, text: text ?? "", changed: false };
    return {
      ok: true,
      text: `${JSON.stringify({ env: { [BINDING_KEY]: value } }, null, 2)}\n`,
      changed: true,
    };
  }
  const parsed = parseSettings(text);
  if (!parsed.ok) return { ok: false, reason: "it is not valid JSON" };
  if (parsed.jsonc) return { ok: false, reason: "it has comments, which would be lost" };
  const root = parsed.value;
  if (!isRecord(root)) return { ok: false, reason: "it is not a JSON object" };
  if (root.env !== undefined && !isRecord(root.env)) {
    return { ok: false, reason: "its env is not an object" };
  }
  const next: Record<string, unknown> = { ...root };
  const env: Record<string, unknown> = isRecord(root.env) ? { ...root.env } : {};
  if (value === undefined) delete env[BINDING_KEY];
  else env[BINDING_KEY] = value;
  if (Object.keys(env).length > 0) next.env = env;
  else delete next.env;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const finalEol = /\n\s*$/.test(text) ? eol : "";
  let out = JSON.stringify(next, null, indentOf(text));
  if (eol !== "\n") out = out.replace(/\n/g, eol);
  out += finalEol;
  return { ok: true, text: out, changed: out !== text };
}

/** The value to write for `account`: its email when it has one, else its id. */
export function bindingValueFor(account: Pick<BridgeAccount, "id" | "detail">): string {
  if (account.id === DEFAULT_ID) return DEFAULT_ID;
  return account.detail?.includes("@") ? account.detail.trim() : account.id;
}

/** What a binding's value names. */
export type BindingMatch =
  | { kind: "default" }
  | { kind: "account"; account: BridgeAccount }
  | { kind: "unusable"; reason: "unknown" | "duplicate" | "signedOut"; account?: BridgeAccount };

/**
 * The account a binding names: `default`, an account id, or an email
 * (case-insensitive, against the verified email or label shown as its
 * detail). A duplicate or signed-out account is not usable.
 */
export function matchBinding(value: string, accounts: readonly BridgeAccount[]): BindingMatch {
  const wanted = value.trim().toLowerCase();
  if (wanted === DEFAULT_ID) return { kind: "default" };
  const named = accounts.filter(
    (a) => a.id.toLowerCase() === wanted || a.detail?.trim().toLowerCase() === wanted,
  );
  if (named.length === 0) return { kind: "unusable", reason: "unknown" };
  const usable = named.find((a) => a.signedIn && !isDuplicateStatus(a.status));
  if (usable) return { kind: "account", account: usable };
  const duplicate = named.find((a) => isDuplicateStatus(a.status));
  if (duplicate) return { kind: "unusable", reason: "duplicate", account: duplicate };
  return { kind: "unusable", reason: "signedOut", account: named[0] };
}

/** Why a binding was not used, for a message. */
export function bindingProblem(binding: Binding, match: BindingMatch): string {
  const where = `.claude/${binding.file}`;
  if (match.kind !== "unusable") return "";
  switch (match.reason) {
    case "unknown":
      return `${where} names “${binding.value}”, which is not a Claude Switch account.`;
    case "duplicate":
      return `${where} names “${binding.value}”, but ${match.account?.name ?? "that account"} repeats another account's email.`;
    case "signedOut":
      return `${where} names ${match.account?.name ?? binding.value}, which is not signed in.`;
  }
}
