/**
 * Gives each editor window its own account.
 *
 * The Claude Code extension builds the environment of every `claude` process
 * it starts, when it starts it, from the extension host's `process.env`, and
 * then from its machine-scoped `claudeCode.environmentVariables` setting; a
 * `CLAUDE_CONFIG_DIR` there wins over the host's, but it applies to every
 * window and cannot be set per workspace. Every window has its own extension
 * host, shared by Claude Switch and Claude Code, so Claude Switch sets
 * `process.env.CLAUDE_CONFIG_DIR` in its window instead (and removes it for
 * the default account, whose login is the one `claude` finds without the
 * variable), and keeps the setting free of it.
 *
 * No VS Code dependency, so it is tested directly.
 */
import * as os from "node:os";
import * as path from "node:path";

import { CONFIG_DIR, sameConfigDir, type AccountSource } from "./accounts";
import type { Binding } from "./binding";
import type { BridgeAccount } from "./bindings/BridgeAccount";
import { resolveEffective, sourceOf, type Effective, type Selection } from "./effective";

/** What of VS Code's `EnvironmentVariableCollection` is used (terminals). */
export interface EnvCollection {
  replace(name: string, value: string): void;
  delete(name: string): void;
}

export interface WindowState {
  global: Selection;
  binding: Binding | undefined;
  accounts: readonly BridgeAccount[] | undefined;
}

/**
 * Sets `CLAUDE_CONFIG_DIR` for what this window starts: the host's
 * environment (Claude Code's processes) and, for a folder, the integrated
 * terminals. The default account has no variable at all (`~/.claude` set
 * explicitly is another Keychain entry, and an empty value makes Claude Code
 * use the current folder); a terminal then keeps the variable the window was
 * opened with, if any, since a collection can only set a value.
 */
export function applyConfigDir(
  env: Record<string, string | undefined>,
  terminals: EnvCollection | undefined,
  effective: Pick<Effective, "source" | "dir">,
  launch: string | undefined,
): void {
  if (effective.source === "window") {
    if (launch === undefined) delete env[CONFIG_DIR];
    else env[CONFIG_DIR] = launch;
    terminals?.delete(CONFIG_DIR);
  } else if (effective.dir === undefined) {
    delete env[CONFIG_DIR];
    terminals?.delete(CONFIG_DIR);
  } else {
    env[CONFIG_DIR] = effective.dir;
    terminals?.replace(CONFIG_DIR, effective.dir);
  }
}

/** The same account, from the same place. */
function same(a: Effective, b: Effective): boolean {
  return a.source === b.source && a.accountId === b.accountId && sameConfigDir(a.dir, b.dir);
}

/**
 * The account of one window: where it comes from, and the environment that
 * follows it. Create it once, before anything starts Claude Code.
 */
export class WindowAccount {
  /** `CLAUDE_CONFIG_DIR` as this window was opened with it. */
  readonly launch: string | undefined;
  /** …when it is an absolute path, as Claude Code requires. */
  readonly launchDir: string | undefined;
  private state: WindowState = { global: null, binding: undefined, accounts: undefined };
  private current: Effective;
  private readonly listeners = new Set<(effective: Effective) => void>();

  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly terminals?: EnvCollection,
    private readonly home = os.homedir(),
  ) {
    this.launch = env[CONFIG_DIR];
    this.launchDir = this.launch && path.isAbsolute(this.launch) ? this.launch : undefined;
    this.current = this.resolve();
  }

  private resolve(): Effective {
    return resolveEffective({ ...this.state, launchDir: this.launchDir, home: this.home });
  }

  get effective(): Effective {
    return this.current;
  }

  get selection(): WindowState {
    return this.state;
  }

  /** The account in use, as the rest of the extension reads it. */
  get inUse(): { dir: string | undefined; source: AccountSource } {
    return { dir: this.current.dir, source: sourceOf(this.current) };
  }

  /** Calls `listener` whenever the account in use changes. */
  onDidChange(listener: (effective: Effective) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * Takes new information in, and sets the environment to match. True when
   * the account in use changed.
   */
  update(patch: Partial<WindowState>): boolean {
    this.state = { ...this.state, ...patch };
    const next = this.resolve();
    // Applied every time: another extension may have touched the variable.
    const changed = !same(this.current, next);
    this.current = next;
    applyConfigDir(this.env, this.terminals, next, this.launch);
    if (changed) for (const listener of this.listeners) listener(next);
    return changed;
  }
}
