import { z } from "zod";

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

/**
 * A merged pull request tied to a run's delivery. `publishedSha` is the commit Zelqio Flow published, `mergedHeadSha` the
 * head the pull request merged and `mergeSha` the result on the base branch (a squash, rebase or merge commit).
 * `same`: the merged head is the published commit. `contained`: it is a later head that still holds it, so commits this
 * run did not produce or review were merged with it.
 */
export const mergedPull = z.strictObject({
  prUrl: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }),
  publishedSha: sha,
  mergedHeadSha: sha,
  mergeSha: sha,
  relation: z.enum(["same", "contained"]),
});
export type MergedPull = z.infer<typeof mergedPull>;
