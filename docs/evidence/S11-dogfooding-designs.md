# Propuestas de diseño del dogfooding supervisado (2026-11-28)

Estado: **propuestas sin implementar**, producidas por ejecuciones de solo lectura de Zelqio Flow (rol de arquitectura, Claude Sonnet 5.5) sobre su propio código. El orquestador supervisor las revisa antes de implementar cada paso. Las decisiones de aprobación humana (Tier 2, confirmación local no verificada) se registran aquí como propuesta; la implementación avanza por pasos pequeños con comprobaciones y revisión.

## S07-T01 / S07-T02: aprobación humana

# Proposal: UI approval for S07-T01 and S07-T02

I read the code and docs only; I ran nothing. I did not read the Paseo plugin SDK. `node_modules` is not installed here, so its behavior comes from `docs/evidence/G0-approval-persistence.md`.

## What is and isn't verifiable

**Not verifiable.** Who called a plugin RPC cannot be told. The handler context is `{paseo, push, signal}`, with no caller or principal (G0 C1). A UI click and a script holding the daemon credential produce the same call. `clientType` is declared by the client, and `callerAgentId` on plugin tools is unauthenticated (S00-T04 06.11). A plugin-local "approved" record therefore proves only that someone with daemon access said so. It does not prove a human did. `docs/SECURITY.md` asks for "actor real", so a local approval must be labeled unverified and must not unlock anything beyond what GitHub's own protection already allows.

**Verifiable.**
- Binding to the exact SHA and policy revision. `ApprovalRequests` already does this, including invalidation, expiry and reopen.
- GitHub reviewer identity. GitHub binds a review to a `commit_id`, forbids approving your own PR, and can dismiss stale reviews. It also feeds `mergeable_state`.
- The merge itself: `--match-head-commit`, the effect journal, and `revalidate`.

## Recommendation

R1 already rules out building an identity verifier. I propose two tiers.

- **Tier 1, verified:** GitHub review, when the repo requires reviews.
- **Tier 2, owner confirmation:** a UI button, recorded as `approverRef:"owner"`, unverified.

Tier 2 applies only to `pr.merge` on a grant that already allows it. A local approval never overrides a policy deny. It never drives a direct push, which stays manual-only per G0.

## Tier 1: native GitHub review (step 1)

In `server/git-delivery.ts`, `finishPull` currently returns `review("human_approval_required")` forever whenever `evidence.reviewRequired` is true, so a PR approved on GitHub never merges.

- Add `GET repos/{r}/pulls/{n}/reviews` with a zod schema `{user.login, state, commit_id}`. Add `user.login` to the `pull` schema.
- Take each reviewer's latest decisive review. Require an APPROVED review where `commit_id === candidate`, a reviewer who is not the PR author, and no outstanding CHANGES_REQUESTED. Also require `mergeable_state === "clean"`, which is GitHub's own enforcement.
- When all of that holds, pass `authorization: {kind:"human", scope, expiresAt: now+30s}` to `evaluateDeliveryDecision`. That branch already exists in `delivery-decision.ts` and is currently unreachable.
- Otherwise return `review` with reason `awaiting_github_review`. The UI shows the PR link and the string in `client/resources.ts`.
- No new store is needed. The delivery lives in the runs store and re-polls via `nextAt`, so it survives a restart. The merge goes through the existing `effect` journal (`<run>-merge`), which deduplicates it.

**Limitation.** The plugin's `gh` identity is usually the owner, who is also the PR author. GitHub then refuses their approval. Tier 1 needs a second account, such as the owner's phone or a separate reviewer. A solo repo can only use tier 2.

## Tier 2: local approve/reject (steps 2 and 3)

**Data model**
- `RunDelivery` in `shared/runs.ts` gains an optional `approval: {id, policyRevision, expiresAt}`. It is an optional field, so no store version bump.
- Instantiate `ApprovalRequests(directory)` in `index.server.ts` and inject it into `GitDelivery`.

**Server flow, in `finishPull`**
1. Split the current `settings.mode==="review_first" || requireOwnerReview || !allowed(pr.merge)` condition:
   - If `!allowed(pr.merge)`, return `review` with reason `merge_not_authorized`, and create no approval.
   - Otherwise call `approvals.create`: `id = run.id+"-merge-"+sha12`, scope `{project: plan.repository, task: run.id, action:"pr.merge", target: prUrl}`, `candidateSha`, `policyRevision = evidence.revision`, a 24h expiry. Stash the binding in `delivery.approval`.
2. On each cycle, call `approvals.reconcile` with a freshly computed observation. An approved entry with no closure becomes `authorization.kind:"human"`, then the existing `effect` + `revalidate` + `--match-head-commit` path runs.
3. A rejected entry gives `blocked` with reason `rejected_by_owner`. Nothing is pushed or merged.

**RPC.** `deliveries.decide`, in `shared/runs.ts` or a new `shared/delivery-approval.ts`:
- Input is a `strictObject({runId, outcome, candidateSha, policyRevision})`, with no `approverRef`.
- The handler sets `approverRef: "owner"` itself and calls `approvals.decide`.
- `runs.list` already carries the delivery and its binding.
- I deliberately do not expose this as a plugin tool for agents (`delegation-tools.ts` stays unchanged).

**UI.** In `client/status.tsx`, show Approve and Reject on rows with `delivery.state==="review" && approval`. Show the short SHA, the PR link, and a plain note: "local confirmation, does not verify who". Add EN and ES strings in `client/resources.ts` and `translations.ts`.

## Security properties and tests

Reuse `test/approval-requests.test.ts` (mkdtemp, injected clock, reopen) and the real-worktree `fixture(wrap?: GitRunner)` in `test/git-delivery.test.ts`. I did not read the fork test at line 165, so I am assuming its wrapper can fake `gh`.

| Property | Test |
|---|---|
| Review First never merges unapproved | The `gh pr merge` call count is 0 while the delivery is in `review` |
| Stale SHA or policy rejected | `decide` with another sha or revision returns null |
| Head moves after approval | The closure is `invalidated` and no merge happens |
| One effect only | Restart after approval, then deliver twice: `gh pr merge` is called once, with `--match-head-commit` |
| Rejection is terminal | A reject followed by an approve does not merge |
| Policy deny wins | An approved record plus a grant denying `pr.merge` gives no merge |
| Caller can't claim identity | The RPC schema rejects `approverRef` |
| Tier 1 | Reviews on an old `commit_id`…

## S05-T04: continuidad y relevo del coordinador

# S05-T04 proposal: recovery and handoff

## Findings

- **The lease/retry logic fits RunManager, but not as a separate store.** `RunManager.exclusive()` and one `VersionedStore<RunsState>` already give atomic, single-writer state. `CoordinationJournal` is a second file with a global single lease, so lease and run state could not change together.
- **`watchdog.ts` is pure.** `classifyCoordinator` and `planRecoveryRetry` have no I/O, so they can be reused as-is.
- **Quota failure is already handled.** `exhausted()` reassigns, `recover()` resumes the same agent, and the message id `${run.id}-r${n}` is persisted as `pending` before the send, so Paseo deduplicates it.
- **Gap 1: a lost agent fails the run.** `reconcile` (run-manager.ts:625) and `recover` (:858) mark the run `failed` ("The agent is no longer available") when the agent is archived, missing or closed and not restorable. For a coordinator that also cancels its queued children, because `startQueued` cancels children of a terminal parent. This is the "lost its agent" case.
- **Gap 2: a restart drops the handoff.** `recoverAfterRestart` (:366) relaunches with `launch(run, null, undefined, true)`. If the daemon died after the handoff decision but before `create`, the retry builds a fresh agent from the original prompt and re-routes. The chosen target and `handoffPrompt` are lost.
- **Gap 3: the reset is not verified.** `recover()` resumes a provider that Paseo does not report on once the wait is over, with no verification.
- **Gap 4: stall detection is crude.** `stalledSince` is a threshold only. It cannot tell active, inactive, interrupted and obsolete apart.
- **Gap 5: no ticks while the daemon is down.** Per R1 the plugin gets no events then, so recovery runs at the first call or tick after restart. This is a documented limit.
- **Epoch fencing already exists in part.** `delegate`, `children` and `cancelChild` accept only `run.current.agentId`. Once reassigned, the old agent's calls are rejected. It needs an explicit negative test and a stated epoch.

## Design

**Epoch.** The epoch is `run.attempts`, the same value as `${run.id}-a{n}` in AttemptJournal. The lease belongs to `current.agentId`.

**Lease and heartbeat as RunRecord fields.** Add an optional `lease: {epoch, agentId, acquiredAt, progressedAt, expiresAt}` and `recovery: {failures, failedAt, nextCheckAt?, exhausted?, evidenceRef}`.
- A heartbeat is a `progressedAt` update from a Paseo snapshot (`updatedAt`/`turnStartedAt`), made in `reconcile` and `tick`. No model call is involved.
- Write `lease` in `launch` after `confirmLaunch`, and clear it when a run settles.
- Map the snapshot to a `SessionObservation` as follows:

| Snapshot | State |
|---|---|
| running | running, with `turn` = `{id: runId-aN, startedAt, progressedAt}` |
| idle | idle |
| error | interrupted |
| archived, closed or absent | missing |

- Replace `stalledSince` with `classifyCoordinator`. Keep the existing `stall` field and the rule that a stall is flagged but never acted on. Only `obsolete` or `missing` can start a handoff, and only after `expiresAt`.

**Handoff record.** Add `handoff?: {key, reason: "quota"|"agent_lost"|"interrupted", fromAgentId, fromEpoch, target: {provider, model}, prompt, state: "prepared"|"launched"}`.
- Persist it before `launch` creates the replacement.
- `prompt` is the redacted `handoffPrompt` plus the checkpoint built from RunRecords: `childReport(children)`, the delivery state and the git plan head. It is not rebuilt from the transcript, because a lost agent has none.
- `recoverAfterRestart` and `launch` consume `handoff.target` and `handoff.prompt` with the same `-aN` key, and clear the record on `confirmLaunch`.
- This fixes Gap 2 and keeps `exhausted()` and `recover()` as the only decision points.

**Lost agent.** In `reconcile` and `recover`, a missing or non-restorable agent with attempts left and an authorized target becomes `handoff(reason: agent_lost)` instead of `failed`.
- Restorable closed agents keep the existing reopen path.
- Children keep running and `parentAgentId` re-resolves from the new `current`.

**Verified reset.** In `recover`, resume the same agent only when:
- `providerQuotas` has an entry for the provider;
- its `observedAt` is later than `resumeAt` and fresh within a `quotaAge` limit;
- `remainingPct` is above 0.

If Paseo does not report on the provider:
- Do not resume. Reassign if possible; otherwise persist `recovery.nextCheckAt`.
- Retry with `planRecoveryRetry` (budget and backoff). On exhaustion persist `waiting_quota` with `attention: true` and a recoverable-block note. Never mark it failed.
- Reuse `quota-signal`'s `classifyFailure` for the cause. A provider-channel error such as `listUsage` throwing counts as a failed probe, not as a reset.

**Exactly once.** Keep `pending{resume,key}` and the Paseo `messageId`. Add a rule that a resume is not issued again if `snapshot.lastUserMessageAt > userBaseline` (the existing takeover rule).

## Files

- `shared/runs.ts`: add `lease`, `recovery`, `handoff` and the history kinds `handoff`, `lease_expired`, `probe_failed`. They are optional, so no migration is needed.
- `server/run-manager.ts`: lease and heartbeat, `observe()`, handoff persistence, the `agent_lost` path, verified-reset gating, deps `leaseMs`, `quotaAgeMs`, `retryLimits`.
- `server/watchdog.ts`: keep `classifyCoordinator` and `planRecoveryRetry`. Drop `evaluateCoordinatorRecovery`, or keep it only if its tests stay useful.
- Do not wire `server/coordination-journal.ts` (see Fixtures below).
- `index.server.ts`: no new RPC. `runs.list` already ticks, and the lease and handoff fields appear in the `runs.list` output. A visible "handoff pending" state is optional UI work.

## Fixtures: wire or replace

- **Wire (pure functions):** `classifyCoordinator`, `planRecoveryRetry`.
- **Already wired:** `quota-signal` and `attempt-journal`.
- **Replace:** `CoordinationJournal` and `evaluateCoordinatorRecovery`'s `reconciliation` input. The…
