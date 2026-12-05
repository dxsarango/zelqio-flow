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

const rank = { cross_provider: 0, same_provider: 1, same_model: 2 } as const;

/**
 * Orders authorized candidates for a reviewer so that a different provider than every author comes first, then the same
 * provider, then the very same model. It only reorders: it never adds, removes or authorizes a candidate, so a review can still run
 * on a limited reviewer when nothing else is permitted (the independence is then assessed as limited, never as independent).
 */
export function preferIndependent<T extends ReviewTarget>(authors: readonly ReviewTarget[], candidates: readonly T[]): T[] {
  const level = (candidate: T) => Math.max(...authors.map(author => rank[assessIndependence(author, candidate)]));
  return candidates.map((candidate, index) => ({ candidate, index, level: authors.length ? level(candidate) : 0 }))
    .sort((a, b) => a.level - b.level || a.index - b.index).map(entry => entry.candidate);
}

export type ReviewEvidence = "passed" | "failed" | "missing" | "unknown";

/**
 * What the recorded reviews say about one exact candidate. Only a review of this very commit counts, so a new candidate starts with
 * no evidence. A change request on it fails the evidence; an approval counts as independent only when the server derived it as such.
 */
export function reviewEvidence(reviews: ReadonlyArray<{ sha: string; verdict: "approved" | "changes_requested"; independent: boolean }> | undefined, candidate: string): ReviewEvidence {
  const own = (reviews ?? []).filter(review => review.sha === candidate);
  if (!own.length) return "unknown";
  if (own.some(review => review.verdict === "changes_requested")) return "failed";
  return own.some(review => review.independent) ? "passed" : "missing";
}

/** Whether a review by `reviewer` of work by `authors` is independent: a different provider than every author, and at least one author. */
export function reviewIsIndependent(authors: readonly ReviewTarget[], reviewer: ReviewTarget): boolean {
  return authors.length > 0 && authors.every(author => countsAsIndependent(author, reviewer));
}
