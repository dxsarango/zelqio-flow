import { z } from "zod";
import { isFullGitObjectId } from "./git-preflight";

const userId = z.int().positive();
/** The GitHub account behind `gh api user`, a review author or a collaborator. */
export const githubUser = z.object({ login: z.string().min(1), id: userId, type: z.string() });
/** `user` is null for deleted accounts; such reviews can never count. */
export const githubReview = z.object({
  id: z.int().positive(),
  user: githubUser.nullable(),
  state: z.string(),
  commit_id: z.string().nullable(),
  author_association: z.string().optional(),
});
/** `GET repos/{r}/collaborators/{login}/permission`. */
export const githubCollaboratorPermission = z.object({
  permission: z.string(),
  user: githubUser,
});

export type GitHubReview = z.infer<typeof githubReview>;
export type GitHubCollaboratorPermission = z.infer<typeof githubCollaboratorPermission>;

interface GitHubReviewSnapshot {
  /** Every review of the pull request, from a complete read. */
  reviews: readonly GitHubReview[];
  /** Collaborator permissions already read for the reviewers; a missing reviewer has no write access. */
  permissions: readonly GitHubCollaboratorPermission[];
}

interface GitHubReviewTarget {
  /** Head commit the approval must be bound to. */
  candidate: string;
  /** Pull request author. */
  authorId: number;
  /** The account the plugin's `gh` acts as. */
  actorId: number;
  /** Required approving count from the protection; at least one approval is always demanded. */
  requiredCount: number;
}

const relevant = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const canWrite = new Set(["admin", "write"]);
const isBot = (user: { login: string; type: string }) => user.type !== "User" || /\[bot\]$/i.test(user.login);

/**
 * Evaluates the native GitHub reviews of a pull request at one candidate commit.
 * The result is evidence of "a distinct write-access account approved this commit"; it carries no authority to merge
 * and cannot establish that the account belongs to a human.
 */
export function inspectGitHubReviews(snapshot: GitHubReviewSnapshot, target: GitHubReviewTarget) {
  const none = { reviewerIds: [], reviewIds: [] } as const;
  const needed = Number.isSafeInteger(target.requiredCount) ? Math.max(1, target.requiredCount) : Infinity;
  if (!isFullGitObjectId(target.candidate) || !Number.isSafeInteger(target.authorId) || !Number.isSafeInteger(target.actorId)) {
    return { status: "awaiting", ...none } as const;
  }

  // COMMENTED and PENDING never change a reviewer's state: keep the highest review id among the others.
  const latest = new Map<number, GitHubReview & { user: NonNullable<GitHubReview["user"]> }>();
  for (const review of snapshot.reviews) {
    if (!review.user || !relevant.has(review.state)) continue;
    const current = latest.get(review.user.id);
    if (!current || review.id > current.id) latest.set(review.user.id, { ...review, user: review.user });
  }

  const writers = new Set(snapshot.permissions.filter(entry => canWrite.has(entry.permission)).map(entry => entry.user.id));
  const eligible = [...latest.values()].filter(review =>
    review.state === "APPROVED" && !isBot(review.user) && review.user.id !== target.authorId &&
    review.user.id !== target.actorId && writers.has(review.user.id));
  const qualifying = eligible.filter(review => review.commit_id === target.candidate);
  const result = {
    reviewerIds: qualifying.map(review => review.user.id).sort((a, b) => a - b),
    reviewIds: qualifying.map(review => review.id).sort((a, b) => a - b),
  };

  if ([...latest.values()].some(review => review.state === "CHANGES_REQUESTED")) {
    return { status: "changes_requested", ...result } as const;
  }
  if (qualifying.length >= needed) return { status: "approved", ...result } as const;
  return { status: eligible.length > qualifying.length ? "stale" : "awaiting", ...result } as const;
}
