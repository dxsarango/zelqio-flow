/** Normalized facts about a checkout, gathered by the effect boundary with Git. Nothing here reads the filesystem. */
export interface CheckoutObservation {
  path: string;
  /** False when `git rev-parse --git-dir` fails for the path. */
  isGitCheckout: boolean;
  /** Entries other than `.git`. A provisioned checkout is never empty. */
  entryCount: number;
  head: string | null;
  /** Whether the expected base is reachable from `head` (equal to it, or an ancestor of it). */
  baseReachable: boolean;
  /** Whether Git lists the path among the repository's registered worktrees. */
  registered: boolean;
  dirtyEntries: number;
  /** Another live agent or run already uses this path. */
  claimedByOther: boolean;
}

export type EnvironmentProblem =
  | "not_a_git_checkout" | "empty_checkout" | "unregistered_worktree" | "wrong_base" | "dirty" | "claimed_by_other";

export type EnvironmentVerdict =
  /** `recoverable` counts uncommitted entries that belong to the task and must be kept, never cleaned. */
  | { status: "ready"; recoverable: number }
  | { status: "blocked"; problems: EnvironmentProblem[] };

/**
 * Decides before any task is assigned whether a checkout can host work. A blocked verdict means recover or
 * provision a checkout first; it never authorizes deleting, resetting or reusing another task's checkout.
 * `expectedBase` is null when the task has no recorded base. When the checkout `ownedByTask`, uncommitted changes and
 * commits made since the base are the task's own work: they are reported as recoverable instead of blocking.
 */
export function validateWorkEnvironment(
  checkout: CheckoutObservation,
  expectedBase: string | null,
  ownedByTask = false,
): EnvironmentVerdict {
  const problems: EnvironmentProblem[] = [];
  if (!checkout.isGitCheckout) problems.push("not_a_git_checkout");
  else {
    if (checkout.entryCount === 0) problems.push("empty_checkout");
    if (!checkout.registered) problems.push("unregistered_worktree");
    if (!checkout.head || (expectedBase !== null && (!expectedBase.trim() || !checkout.baseReachable))) problems.push("wrong_base");
    if (checkout.dirtyEntries > 0 && !ownedByTask) problems.push("dirty");
  }
  if (checkout.claimedByOther) problems.push("claimed_by_other");
  return problems.length ? { status: "blocked", problems } : { status: "ready", recoverable: ownedByTask ? checkout.dirtyEntries : 0 };
}
