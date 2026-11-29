/**
 * Reads and writes a project's account (`binding.ts`) in the settings files
 * of its folder. No VS Code dependency, so it is tested with real folders.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { editBinding, pickBinding, type Binding, type BindingFile } from "./binding";

export function claudeSettingsPath(folder: string, file: BindingFile): string {
  return path.join(folder, ".claude", file);
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The account the folder's settings name, if any. */
export function readBinding(folder: string): Binding | undefined {
  return pickBinding({
    "settings.local.json": readText(claudeSettingsPath(folder, "settings.local.json")),
    "settings.json": readText(claudeSettingsPath(folder, "settings.json")),
  });
}

export type WriteResult =
  | { ok: true; file: string; changed: boolean }
  | { ok: false; file: string; reason: string };

/**
 * Names `value` as the folder's account in `.claude/settings.local.json`
 * (created, with `.claude`, when missing), or removes the key when `value` is
 * `undefined`. Other keys stay. `settings.json`, which a team may share, is
 * never written.
 */
export function writeBinding(folder: string, value: string | undefined): WriteResult {
  const file = claudeSettingsPath(folder, "settings.local.json");
  const edit = editBinding(readText(file), value);
  if (!edit.ok) {
    return { ok: false, file, reason: `${path.basename(file)} cannot be edited: ${edit.reason}.` };
  }
  if (!edit.changed) return { ok: true, file, changed: false };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let mode = 0o644;
    try {
      mode = fs.statSync(file).mode & 0o777;
    } catch {
      // A new file.
    }
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, edit.text, { mode });
    fs.renameSync(temp, file);
  } catch (err) {
    return {
      ok: false,
      file,
      reason: `${path.basename(file)} could not be written: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, file, changed: true };
}

/** Where a binding is set, for a message: `.claude/settings.local.json`. */
export function bindingPath(binding: Binding): string {
  return path.join(".claude", binding.file);
}
