/**
 * What is known about the account each Claude tab in a window started with.
 * Claude Code starts a tab's process with the account in use when the tab is
 * first shown, and keeps it until the tab closes.
 *
 * Not every tab has a process: after a window reload VS Code revives only the
 * visible tab of each editor group. The others have none until they are
 * shown, and then start one with the account in use by then, whatever the
 * window used when it opened. Those are kept apart (`unstarted`), so they are
 * neither taken for tabs that run with the window's first account nor counted
 * with the ones that do run. Editor APIs stay out of here so it can be tested.
 */
import { sameDir } from "./accounts";
import type { TabAccount } from "./switcher";

/** A tab, as far as this needs to know. */
export interface TabLike {
  /** Shown in its editor group. */
  readonly isActive: boolean;
}

/** True when a tab that started with `started` uses `dir` (`undefined`: the default account). */
export function sameAccount(started: TabAccount, dir: string | undefined): boolean {
  if (started === undefined) return false;
  if (started === null || dir === undefined) return started === null && dir === undefined;
  return sameDir(started, dir);
}

export class TabStates<T extends TabLike> {
  private readonly started = new Map<T, string | null>();
  /** Tabs no one has shown yet. */
  private readonly unshown = new Set<T>();

  /** `inUse` is the account the window uses now (`undefined`: the default). */
  constructor(private readonly inUse: () => string | undefined) {}

  /**
   * Takes note of a tab as it appears (restored with the window, or opened).
   * One that is shown has started its process now; one that is not, has not.
   */
  record(tab: T): void {
    if (tab.isActive) {
      this.unshown.delete(tab);
      this.started.set(tab, this.inUse() ?? null);
    } else {
      this.started.delete(tab);
      this.unshown.add(tab);
    }
  }

  /** A tab changed: a restored tab starts its process when it is first shown. True if so. */
  changed(tab: T): boolean {
    if (!this.unshown.has(tab) || !tab.isActive) return false;
    this.record(tab);
    return true;
  }

  /** A tab closed. True if it was known. */
  forget(tab: T): boolean {
    const started = this.started.delete(tab);
    return this.unshown.delete(tab) || started;
  }

  /**
   * The `open` tabs that were shown and did not start with `dir`, with what
   * they started with. A tab seen by nobody has an unknown account
   * (`undefined`): kept only when `includeUnknown`.
   */
  notUsing(
    open: readonly T[],
    dir: string | undefined,
    includeUnknown: boolean,
  ): [T, TabAccount][] {
    return open
      .filter((tab) => !this.unshown.has(tab))
      .map((tab): [T, TabAccount] => [tab, this.started.get(tab)])
      .filter(([, started]) =>
        started === undefined ? includeUnknown : !sameAccount(started, dir),
      );
  }

  /** The `open` tabs no one has shown since they appeared. */
  unstarted(open: readonly T[]): T[] {
    return open.filter((tab) => this.unshown.has(tab));
  }
}
