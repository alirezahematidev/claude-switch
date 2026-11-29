/**
 * The account every window follows, kept in `~/.claude-switch/editor-selection.json`:
 *
 *     { "accountId": "<account id>" }   an account
 *     { "accountId": "default" }        Claude Code's default login (no CLAUDE_CONFIG_DIR)
 *     { "accountId": null }             each window's own account
 *
 * Every window watches the file, so a switch in one window reaches the rest.
 * (The Claude Code setting `claudeCode.environmentVariables` cannot do this
 * per window; see `window-account.ts`.)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { isRecord } from "./accounts";
import type { Selection } from "./effective";

export const SELECTION_FILE = "editor-selection.json";

/** Claude Switch's managed folder, shared with the desktop app. */
export function managedDir(home = os.homedir()): string {
  return path.join(home, ".claude-switch");
}

/** The selection a file's text holds; anything unreadable means "none". */
export function parseSelection(text: string | undefined): Selection {
  if (text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return null;
    const id = value.accountId;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

export function selectionText(selection: Selection): string {
  return `${JSON.stringify({ accountId: selection }, null, 2)}\n`;
}

/** Reads, writes and watches the selection file. */
export class SelectionStore {
  readonly file: string;
  private watcher: fs.FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly dir: string = managedDir(),
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.file = path.join(dir, SELECTION_FILE);
  }

  read(): Selection {
    try {
      return parseSelection(fs.readFileSync(this.file, "utf8"));
    } catch {
      return null;
    }
  }

  /** Writes atomically, creating the managed folder (0700) when missing. */
  write(selection: Selection): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, selectionText(selection), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  /**
   * Calls `onChange` (after a short pause) whenever the file may have
   * changed. The folder is watched, not the file, so it works while the file
   * is replaced or does not exist yet.
   */
  watch(onChange: () => void, delayMs = 100): { dispose(): void } {
    const start = (): void => {
      if (this.watcher) return;
      try {
        this.watcher = fs.watch(this.dir, { persistent: false }, (_event, name) => {
          if (name !== null && name !== SELECTION_FILE) return;
          clearTimeout(this.timer);
          this.timer = setTimeout(onChange, delayMs);
        });
        this.watcher.on("error", (err) => {
          this.log(`watching ${this.dir} failed: ${err.message}`);
          this.watcher?.close();
          this.watcher = undefined;
        });
      } catch {
        // The folder does not exist yet; the first write creates it.
      }
    };
    start();
    // A window that started before the folder existed picks it up here.
    const retry = setInterval(start, 30_000);
    retry.unref();
    return {
      dispose: () => {
        clearInterval(retry);
        clearTimeout(this.timer);
        this.watcher?.close();
        this.watcher = undefined;
      },
    };
  }
}
