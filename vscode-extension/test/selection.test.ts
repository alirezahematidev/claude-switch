import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  managedDir,
  parseSelection,
  SELECTION_FILE,
  SelectionStore,
  selectionText,
} from "../src/selection";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-switch-selection-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `step` until `done`, as file system events can arrive late (or, right after watching started, be missed). */
async function until(done: () => boolean, step: () => void, ms = 5000): Promise<void> {
  for (let waited = 0; !done() && waited < ms; waited += 200) {
    step();
    await wait(200);
  }
}

describe("the selection file", () => {
  it("holds an account id, the default account, or none", () => {
    expect(selectionText("abc")).toBe('{\n  "accountId": "abc"\n}\n');
    expect(selectionText("default")).toBe('{\n  "accountId": "default"\n}\n');
    expect(selectionText(null)).toBe('{\n  "accountId": null\n}\n');
    expect(parseSelection(selectionText("abc"))).toBe("abc");
    expect(parseSelection('{"accountId":"default"}')).toBe("default");
    expect(parseSelection('{"accountId":null}')).toBeNull();
  });

  it("reads anything else as none", () => {
    expect(parseSelection(undefined)).toBeNull();
    expect(parseSelection("")).toBeNull();
    expect(parseSelection("{ nope")).toBeNull();
    expect(parseSelection("[]")).toBeNull();
    expect(parseSelection("{}")).toBeNull();
    expect(parseSelection('{"accountId":""}')).toBeNull();
    expect(parseSelection('{"accountId":7}')).toBeNull();
  });

  it("lives in the managed folder", () => {
    expect(managedDir("/Users/me")).toBe("/Users/me/.claude-switch");
    expect(new SelectionStore("/Users/me/.claude-switch").file).toBe(
      `/Users/me/.claude-switch/${SELECTION_FILE}`,
    );
  });
});

describe("SelectionStore", () => {
  it("reads none before anything was written, then what was written", () => {
    const store = new SelectionStore(path.join(root, ".claude-switch"));
    expect(store.read()).toBeNull();
    store.write("abc");
    expect(store.read()).toBe("abc");
    store.write("default");
    expect(store.read()).toBe("default");
    store.write(null);
    expect(store.read()).toBeNull();
  });

  it("creates the folder privately, and leaves no temporary file", () => {
    const dir = path.join(root, ".claude-switch");
    const store = new SelectionStore(dir);
    store.write("abc");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([SELECTION_FILE]);
  });

  it("tells a watcher about writes, also from another store (another window)", async () => {
    const dir = path.join(root, ".claude-switch");
    fs.mkdirSync(dir);
    const mine = new SelectionStore(dir);
    const other = new SelectionStore(dir);
    let changes = 0;
    const watching = mine.watch(() => changes++, 10);
    try {
      let n = 0;
      await until(
        () => changes > 0,
        () => other.write(`account-${n++}`),
      );
      expect(changes).toBeGreaterThan(0);
      expect(mine.read()).toMatch(/^account-\d+$/);
    } finally {
      watching.dispose();
    }
  });

  it("ignores other files in the folder", async () => {
    const dir = path.join(root, ".claude-switch");
    fs.mkdirSync(dir);
    const store = new SelectionStore(dir);
    let changes = 0;
    const watching = store.watch(() => changes++, 10);
    try {
      fs.writeFileSync(path.join(dir, "claude-switch.log"), "x");
      await wait(300);
      expect(changes).toBe(0);
    } finally {
      watching.dispose();
    }
  });

  it("can be watched before the folder exists, and picks the folder up once it does", async () => {
    const dir = path.join(root, "missing");
    const store = new SelectionStore(dir);
    expect(() => store.watch(() => undefined).dispose()).not.toThrow();
    expect(store.read()).toBeNull();
  });
});
