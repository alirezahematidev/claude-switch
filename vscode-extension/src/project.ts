/**
 * The account this window's project settings name (`binding.ts`): reads the
 * `.claude` settings of the workspace folders, and watches them, so edits
 * made by hand or by another tool count as well.
 */
import * as vscode from "vscode";

import type { Binding } from "./binding";
import { readBinding } from "./project-binding";

/** Local workspace folders: the ones a `.claude` folder can be read from. */
export function localFolders(): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
}

export class ProjectBindings implements vscode.Disposable {
  private readonly watchers: vscode.Disposable[] = [];
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly found = new Map<string, Binding | undefined>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Fires when what the settings name for this window may have changed. */
  readonly changed = new vscode.EventEmitter<void>();

  constructor(private readonly log: (line: string) => void = () => undefined) {
    this.watch();
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.watch();
        this.changed.fire();
      }),
      // Which folder applies follows the file being edited.
      vscode.window.onDidChangeActiveTextEditor(() => this.changed.fire()),
    );
  }

  private watch(): void {
    for (const w of this.watchers.splice(0)) w.dispose();
    this.found.clear();
    for (const folder of localFolders()) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, ".claude/settings*.json"),
      );
      const reread = () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.found.delete(folder.uri.fsPath);
          this.log(`.claude settings of ${folder.name} changed`);
          this.changed.fire();
        }, 150);
      };
      this.watchers.push(
        watcher,
        watcher.onDidCreate(reread),
        watcher.onDidChange(reread),
        watcher.onDidDelete(reread),
      );
    }
  }

  private bindingOf(folder: string): Binding | undefined {
    if (!this.found.has(folder)) this.found.set(folder, readBinding(folder));
    return this.found.get(folder);
  }

  /** Forgets what was read, so the next `current()` reads the files again. */
  reload(): void {
    this.found.clear();
  }

  /**
   * The account the project settings name for this window, and the folder
   * they are in: the active editor's folder when it names one, else the
   * first folder that does.
   */
  current(): { binding: Binding; folder: string } | undefined {
    const folders = localFolders();
    const active = vscode.window.activeTextEditor?.document.uri;
    const first = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
    const ordered = [
      ...(first && first.uri.scheme === "file" ? [first] : []),
      ...folders.filter((f) => f.uri.fsPath !== first?.uri.fsPath),
    ];
    for (const folder of ordered) {
      const binding = this.bindingOf(folder.uri.fsPath);
      if (binding) return { binding, folder: folder.uri.fsPath };
    }
    return undefined;
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const w of this.watchers) w.dispose();
    for (const s of this.subscriptions) s.dispose();
    this.changed.dispose();
  }
}
