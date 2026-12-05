/** A provider and model an agent ran on. Both are opaque ids from the catalog. */
export interface ReviewTarget { provider: string; model: string }

/**
 * How independent a review is from the work it judges. Only a different provider counts as independent; a different model
 * of the same provider shares its vendor and failure modes, so it is reported as limited and never as independent.
 */
export type Independence = "cross_provider" | "same_provider" | "same_model";

export function assessIndependence(author: ReviewTarget, reviewer: ReviewTarget): Independence {
  if (author.provider !== reviewer.provider) return "cross_provider";
  return author.model === reviewer.model ? "same_model" : "same_provider";
}

export type ReviewerSelection =
  | { status: "selected"; target: ReviewTarget; independence: "cross_provider" | "same_provider" }
  | { status: "blocked"; reason: "no_cross_provider_reviewer" | "no_reviewer" };

/**
 * Picks a reviewer from the authorized candidates, in their order of preference. A cross-provider reviewer wins whenever one
 * exists. When none does, a same-provider reviewer is accepted only for a candidate that does not need independent
 * verification; a risky candidate (`requireCrossProvider`) is blocked rather than reviewed by a false independent. A candidate
 * identical to the author is never a reviewer. Pure: it grants nothing and chooses nothing outside `candidates`.
 */
export function selectReviewer(author: ReviewTarget, candidates: readonly ReviewTarget[], options: { requireCrossProvider: boolean }): ReviewerSelection {
  const usable = candidates.filter(candidate => assessIndependence(author, candidate) !== "same_model");
  if (!usable.length) return { status: "blocked", reason: "no_reviewer" };
  const cross = usable.find(candidate => assessIndependence(author, candidate) === "cross_provider");
  if (cross) return { status: "selected", target: cross, independence: "cross_provider" };
  if (options.requireCrossProvider) return { status: "blocked", reason: "no_cross_provider_reviewer" };
  return { status: "selected", target: usable[0], independence: "same_provider" };
}

/** Whether a review done by `reviewer` can count as independent verification of `author`'s work. */
export const countsAsIndependent = (author: ReviewTarget, reviewer: ReviewTarget): boolean => assessIndependence(author, reviewer) === "cross_provider";
