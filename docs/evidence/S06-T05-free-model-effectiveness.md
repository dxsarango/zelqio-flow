# Evidence — free-model effectiveness

Date: 2026-12-05. Scope: existing routing decision path and existing run records. No new routing engine.

## Configuration actually in use

`~/.paseo/plugin-settings/zelqio-flow/general.json`:

- `opencode` is `auxiliary` / `free` with `opencode/deepseek-v4.1-flash-free`, `opencode/hy4-flash-free`, and
  `llamacpp/mimo-9b-local` (`modelFunding: local`, probe `http://127.0.0.1:8080/health`).
- `antigravity` is `auxiliary` / `free` with `gemini-3.8-flash`; `junie` is `auxiliary` / `free` with `junie-lite`.
- `claude` and `codex` are `primary` on subscription. `consumptionOptIn: false`. Strategy `balanced`.

`roles.json`: `developer`, `qa` and `reviewer` prefer the opencode free models first (`preferOrder: true`);
`orchestrator`, `senior` and `ui` stay pinned to paid claude/codex. Custom roles map `s05_handoff_codex` to codex,
`s05_local_ci_read` to the local MiMo model, and `critical_reviewer` to claude/codex.

## Observed use (run records)

From `~/.zelqio-flow/runs.json` captured earlier in this session (`schemaVersion: 1`, 108 runs):

- Running root `run-c517a3f5-6fea-4179-8cb0-03336387df08`, role `developer`, `parentRunId: null`,
  provider `opencode`, model `opencode/deepseek-v4.1-flash-free`, `current.agentId` present, session present,
  lease epoch 1 matching the current agent, history `started,reconciled`, updated `2026-12-05 21:54:30Z`.
- Other delivered roots and delegated children also record `opencode/deepseek-v4.1-flash-free`.

Conclusion: free models are selected and are doing real work. The gap is not activation but observability — the
owner has no per-run explanation of why a paid model was chosen instead.

## Why a free model can still be skipped

Verified in `server/router.ts`, `server/automatic-routing.ts`, `server/run-manager.ts` and
`server/routing-preview.ts`:

- Real routing calls use `allowUnknownQuota: true`, so `quota_unknown` alone does not exclude a candidate.
- `balanced` ranks pressure, then continuity, then role preference, then funding.
- Exclusions that can legitimately pick a paid candidate: `outside_role` (orchestrator/senior/ui), provider disabled
  or unavailable, funding unknown or mismatched, notification not permitted, `resource_unavailable` (only the probed
  local model), `local_authorization_required`, and a remembered provider exhaustion.
- `provider-exhaustion.json` currently holds no records, so exhaustion is not the cause today.

## Limitation

Live re-read of `~/.zelqio-flow/runs.json` was blocked this turn by the external-directory permission. The numbers
above are the values captured earlier in the same session and are not re-derived here. No prompt text was read or
copied.

## Follow-up (not implemented, needs owner approval)

Expose the existing routing-preview explanation for a finished run in the run detail, so each paid choice shows its
observed pressure/continuity/preference reason instead of a new audit surface.
