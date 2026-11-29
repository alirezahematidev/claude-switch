/**
 * Which account a window uses, from the three places that can name one:
 *
 * 1. the project's Claude settings (`binding.ts`),
 * 2. the selection every window follows (`selection.ts`),
 * 3. the environment the window was opened with ("each window's own").
 *
 * The first that names a usable account wins. No VS Code dependency, so it is
 * tested directly.
 */
import * as os from "node:os";

import {
  accountFor,
  DEFAULT_ID,
  isDuplicateStatus,
  isProfileId,
  profileDir,
  type AccountSource,
} from "./accounts";
import { bindingProblem, matchBinding, type Binding } from "./binding";
import type { BridgeAccount } from "./bindings/BridgeAccount";

/** The selection every window follows: an account id, `default`, or none. */
export type Selection = string | null;

export interface EffectiveInput {
  /** What the project's settings name, if anything. */
  binding: Binding | undefined;
  global: Selection;
  /** `undefined` until Claude Switch's accounts are known. */
  accounts: readonly BridgeAccount[] | undefined;
  /** `CLAUDE_CONFIG_DIR` as the window was opened with it. */
  launchDir: string | undefined;
  home?: string;
}

export interface Effective {
  source: "project" | "global" | "window";
  /** An account id, `DEFAULT_ID`, or `null` for a folder that is no account. */
  accountId: string | null;
  /** The `CLAUDE_CONFIG_DIR` to use; `undefined` means the variable is absent. */
  dir: string | undefined;
  /** The binding in use (`source` is `project`). */
  binding?: Binding;
  /** A binding that could not be used, with why (the global account applies). */
  rejected?: { binding: Binding; reason: string };
  /** The selection names an account that no longer exists. */
  missing?: string;
}

interface Resolved {
  accountId: string;
  dir: string | undefined;
}

/** An account id as `CLAUDE_CONFIG_DIR` for it, from the list or by convention. */
function resolveId(
  id: string,
  accounts: readonly BridgeAccount[] | undefined,
  home: string,
): Resolved | undefined {
  if (id === DEFAULT_ID) return { accountId: DEFAULT_ID, dir: undefined };
  const account = accounts?.find((a) => a.id === id);
  if (account) return { accountId: account.id, dir: account.configDir };
  // Before the list is known (or without Claude Switch's helper), the
  // profile folder of an account is named after its id.
  if (!accounts && isProfileId(id)) return { accountId: id, dir: profileDir(id, home) };
  return undefined;
}

export function resolveEffective({
  binding,
  global,
  accounts,
  launchDir,
  home = os.homedir(),
}: EffectiveInput): Effective {
  let rejected: Effective["rejected"];
  if (binding) {
    if (accounts) {
      const match = matchBinding(binding.value, accounts);
      if (match.kind === "default") {
        return { source: "project", accountId: DEFAULT_ID, dir: undefined, binding };
      }
      if (match.kind === "account") {
        return {
          source: "project",
          accountId: match.account.id,
          dir: match.account.configDir,
          binding,
        };
      }
      rejected = { binding, reason: bindingProblem(binding, match) };
    } else {
      // Accounts are not known yet: only what needs no list can apply now.
      const early = resolveId(binding.value.trim().toLowerCase(), undefined, home);
      if (early) {
        return { source: "project", accountId: early.accountId, dir: early.dir, binding };
      }
    }
  }
  let missing: string | undefined;
  if (global !== null) {
    const picked = resolveId(global, accounts, home);
    if (picked) {
      const account = accounts?.find((a) => a.id === picked.accountId);
      // A selection that became a duplicate is not followed.
      if (!account || !isDuplicateStatus(account.status)) {
        return {
          source: "global",
          accountId: picked.accountId,
          dir: picked.dir,
          ...(rejected ? { rejected } : {}),
        };
      }
    } else if (accounts) {
      missing = global;
    }
  }
  const known = accounts && accountFor(accounts, launchDir);
  return {
    source: "window",
    accountId: known ? known.id : launchDir === undefined ? DEFAULT_ID : null,
    dir: launchDir,
    ...(rejected ? { rejected } : {}),
    ...(missing ? { missing } : {}),
  };
}

/** The `AccountSource` of an effective account, for what reads it. */
export function sourceOf(effective: Effective): AccountSource {
  if (effective.source === "window") return effective.dir === undefined ? "default" : "window";
  return effective.source;
}
