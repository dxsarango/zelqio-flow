import { describe, expect, it } from "vitest";
import {
  githubCollaboratorPermission, githubReview, githubUser, inspectGitHubReviews,
  type GitHubCollaboratorPermission, type GitHubReview,
} from "../server/github-review";

const candidate = "a".repeat(40);
const older = "b".repeat(40);
const author = 1;
const actor = 2;
const target = { candidate, authorId: author, actorId: actor, requiredCount: 1 };

const user = (id: number, extra: { type?: string; login?: string } = {}) => ({ id, login: extra.login ?? `user${id}`, type: extra.type ?? "User" });
const review = (id: number, reviewer: number, state: string, commit: string | null = candidate, extra: { type?: string; login?: string } = {}): GitHubReview =>
  ({ id, user: user(reviewer, extra), state, commit_id: commit });
const writer = (id: number, permission = "write"): GitHubCollaboratorPermission => ({ permission, user: user(id) });
const inspect = (reviews: GitHubReview[], permissions = [10, 11, 12].map(id => writer(id)), overrides: Partial<typeof target> = {}) =>
  inspectGitHubReviews({ reviews, permissions }, { ...target, ...overrides });

describe("inspectGitHubReviews", () => {
  it("approves a distinct write-access account on the exact candidate and returns the ids for revalidation", () => {
    expect(inspect([review(5, 10, "APPROVED")])).toEqual({ status: "approved", reviewerIds: [10], reviewIds: [5] });
  });

  it("accepts admin and rejects read, triage and missing permissions", () => {
    expect(inspect([review(5, 10, "APPROVED")], [writer(10, "admin")]).status).toBe("approved");
    for (const permission of ["read", "none", "triage"]) {
      expect(inspect([review(5, 10, "APPROVED")], [writer(10, permission)])).toMatchObject({ status: "awaiting", reviewerIds: [] });
    }
    expect(inspect([review(5, 10, "APPROVED")], [writer(11)]).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED")], []).status).toBe("awaiting");
  });

  it("keeps the latest review per reviewer by id regardless of array order", () => {
    expect(inspect([review(7, 10, "CHANGES_REQUESTED"), review(5, 10, "APPROVED")]).status).toBe("changes_requested");
    expect(inspect([review(7, 10, "APPROVED"), review(5, 10, "CHANGES_REQUESTED")])).toMatchObject({ status: "approved", reviewIds: [7] });
  });

  it("lets COMMENTED and PENDING leave the previous state untouched", () => {
    expect(inspect([review(5, 10, "APPROVED"), review(6, 10, "COMMENTED"), review(7, 10, "PENDING")]))
      .toEqual({ status: "approved", reviewerIds: [10], reviewIds: [5] });
    expect(inspect([review(6, 10, "COMMENTED", candidate), review(7, 11, "PENDING")]).status).toBe("awaiting");
    expect(inspect([review(5, 10, "CHANGES_REQUESTED"), review(6, 10, "COMMENTED")]).status).toBe("changes_requested");
  });

  it("requires commit_id to equal the candidate and treats null as stale", () => {
    expect(inspect([review(5, 10, "APPROVED", older)])).toMatchObject({ status: "stale", reviewerIds: [], reviewIds: [] });
    expect(inspect([review(5, 10, "APPROVED", null)]).status).toBe("stale");
    expect(inspect([review(5, 10, "APPROVED", candidate.toUpperCase())]).status).toBe("stale");
  });

  it("ignores approvals on an older commit but counts a fresh approval from another reviewer", () => {
    expect(inspect([review(5, 10, "APPROVED", older), review(6, 11, "APPROVED")]))
      .toEqual({ status: "approved", reviewerIds: [11], reviewIds: [6] });
    expect(inspect([review(5, 10, "APPROVED", older), review(6, 10, "APPROVED")])).toMatchObject({ status: "approved", reviewIds: [6] });
  });

  it("reports awaiting, not stale, for an old-commit approval from an account that could never count", () => {
    expect(inspect([review(5, author, "APPROVED", older)], [writer(author)]).status).toBe("awaiting");
    expect(inspect([review(5, 99, "APPROVED", older)], [writer(10)]).status).toBe("awaiting");
  });

  it("ignores Bot accounts and [bot] logins", () => {
    const permissions = [writer(10), writer(11), writer(12)];
    expect(inspect([review(5, 10, "APPROVED", candidate, { type: "Bot" })], permissions).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED", candidate, { login: "helper[bot]" })], permissions).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED", candidate, { type: "Organization" })], permissions).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED", candidate, { type: "Bot" }), review(6, 11, "APPROVED")], permissions))
      .toMatchObject({ status: "approved", reviewerIds: [11] });
  });

  it("ignores the pull request author and the gh actor", () => {
    const permissions = [writer(author), writer(actor), writer(10)];
    expect(inspect([review(5, author, "APPROVED")], permissions).status).toBe("awaiting");
    expect(inspect([review(5, actor, "APPROVED")], permissions).status).toBe("awaiting");
    expect(inspect([review(5, author, "APPROVED"), review(6, actor, "APPROVED"), review(7, 10, "APPROVED")], permissions))
      .toEqual({ status: "approved", reviewerIds: [10], reviewIds: [7] });
  });

  it("matches author and actor by id, not by login", () => {
    expect(inspect([review(5, 10, "APPROVED", candidate, { login: "someone-else" })]).status).toBe("approved");
    expect(inspect([review(5, 10, "APPROVED")], undefined, { authorId: 10 }).status).toBe("awaiting");
  });

  it("requires the approving count from protection, with a minimum of one", () => {
    const two = [review(5, 10, "APPROVED"), review(6, 11, "APPROVED")];
    expect(inspect([review(5, 10, "APPROVED")], undefined, { requiredCount: 2 }).status).toBe("awaiting");
    expect(inspect(two, undefined, { requiredCount: 2 })).toEqual({ status: "approved", reviewerIds: [10, 11], reviewIds: [5, 6] });
    expect(inspect(two, undefined, { requiredCount: 3 }).status).toBe("awaiting");
    for (const requiredCount of [0, -1]) {
      expect(inspect([review(5, 10, "APPROVED")], undefined, { requiredCount }).status).toBe("approved");
      expect(inspect([], undefined, { requiredCount }).status).toBe("awaiting");
    }
    expect(inspect(two, undefined, { requiredCount: Number.NaN }).status).toBe("awaiting");
  });

  it("reports stale when a required second approval is only on an older commit", () => {
    expect(inspect([review(5, 10, "APPROVED"), review(6, 11, "APPROVED", older)], undefined, { requiredCount: 2 }))
      .toMatchObject({ status: "stale", reviewerIds: [10] });
  });

  it("blocks on CHANGES_REQUESTED after an approval, even from another reviewer", () => {
    expect(inspect([review(5, 10, "APPROVED"), review(6, 10, "CHANGES_REQUESTED")]).status).toBe("changes_requested");
    expect(inspect([review(5, 10, "APPROVED"), review(6, 11, "CHANGES_REQUESTED")]))
      .toEqual({ status: "changes_requested", reviewerIds: [10], reviewIds: [5] });
  });

  it("clears CHANGES_REQUESTED when the same reviewer approves afterwards or the review is dismissed", () => {
    expect(inspect([review(5, 11, "CHANGES_REQUESTED"), review(6, 11, "APPROVED"), review(7, 10, "APPROVED")], undefined, { requiredCount: 2 }).status)
      .toBe("approved");
    expect(inspect([review(5, 11, "DISMISSED"), review(6, 10, "APPROVED")]).status).toBe("approved");
  });

  it("drops a DISMISSED approval", () => {
    expect(inspect([review(5, 10, "DISMISSED")]).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED"), review(6, 10, "DISMISSED")])).toMatchObject({ status: "awaiting", reviewerIds: [] });
    expect(inspect([review(5, 10, "DISMISSED"), review(6, 11, "APPROVED")])).toMatchObject({ status: "approved", reviewerIds: [11] });
  });

  it("counts duplicate reviewers once", () => {
    const duplicates = [review(5, 10, "APPROVED"), review(6, 10, "APPROVED"), review(7, 10, "APPROVED")];
    expect(inspect(duplicates)).toEqual({ status: "approved", reviewerIds: [10], reviewIds: [7] });
    expect(inspect(duplicates, undefined, { requiredCount: 2 }).status).toBe("awaiting");
  });

  it("returns sorted reviewer and review ids", () => {
    expect(inspect([review(9, 12, "APPROVED"), review(3, 11, "APPROVED"), review(6, 10, "APPROVED")], undefined, { requiredCount: 3 }))
      .toEqual({ status: "approved", reviewerIds: [10, 11, 12], reviewIds: [3, 6, 9] });
  });

  it("ignores reviews from deleted accounts and unknown states", () => {
    expect(inspect([{ id: 5, user: null, state: "APPROVED", commit_id: candidate }]).status).toBe("awaiting");
    expect(inspect([review(5, 10, "SOMETHING_NEW")]).status).toBe("awaiting");
  });

  it("returns awaiting without reviews and fails closed on an invalid candidate or identity", () => {
    expect(inspect([])).toEqual({ status: "awaiting", reviewerIds: [], reviewIds: [] });
    expect(inspect([review(5, 10, "APPROVED", "abc")], undefined, { candidate: "abc" }).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED", "")], undefined, { candidate: "" }).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED")], undefined, { authorId: Number.NaN }).status).toBe("awaiting");
    expect(inspect([review(5, 10, "APPROVED")], undefined, { actorId: Number.NaN }).status).toBe("awaiting");
  });
});

describe("GitHub payload schemas", () => {
  it("parses reviews, collaborator permissions and users, allowing a deleted reviewer", () => {
    const payload = { id: 5, user: { login: "octo", id: 10, type: "User", site_admin: false }, state: "APPROVED", commit_id: candidate,
      author_association: "MEMBER", body: "ok" };
    expect(githubReview.parse(payload)).toMatchObject({ id: 5, state: "APPROVED", commit_id: candidate });
    expect(githubReview.parse({ ...payload, user: null, commit_id: null })).toMatchObject({ user: null, commit_id: null });
    expect(githubCollaboratorPermission.parse({ permission: "write", role_name: "maintain", user: payload.user }).permission).toBe("write");
    expect(githubUser.parse(payload.user)).toEqual({ login: "octo", id: 10, type: "User" });
  });

  it("rejects malformed payloads", () => {
    expect(githubReview.safeParse({ id: "5", user: null, state: "APPROVED", commit_id: null }).success).toBe(false);
    expect(githubReview.safeParse({ id: 5, user: { login: "x", id: 0, type: "User" }, state: "APPROVED", commit_id: null }).success).toBe(false);
    expect(githubReview.safeParse({ id: 5, user: null, commit_id: null }).success).toBe(false);
    expect(githubCollaboratorPermission.safeParse({ permission: "write" }).success).toBe(false);
    expect(githubUser.safeParse({ login: "", id: 1, type: "User" }).success).toBe(false);
  });
});
