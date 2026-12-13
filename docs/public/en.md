# Zelqio Flow — user guide (draft, EN)

> Draft prepared ahead of gate G9. It only states what the repository documents today; capabilities listed as pending in the [README](../../README.md) are not described as available. Spanish version: [es.md](es.md).

Zelqio Flow is a plugin for Paseo. With **Automatic** enabled in New Agent or New Workspace it picks a model among those you authorized, creates and coordinates native Paseo agents, and, when a provider reaches its limit, keeps the work and either reassigns it to another authorized provider or waits for Paseo to report recovered quota.

## Install
- Requirements: Paseo within the range declared in `paseo-plugin.json` (currently `>=0.21.0 <0.22.0`), Node.js 24 for development checks.
- Try it first in an isolated daemon (own home and port), never in the daemon you use daily: `paseo plugin install <path-to-repo> --home <folder>` after starting `paseo daemon start --home <folder>` with `pluginsEnabled true`.
- Compatibility rules and upgrade procedure: [COMPATIBILITY](../COMPATIBILITY.md).

## Set up
- Open Zelqio Flow settings in Paseo and authorize the providers and models it may use. Nothing is used that you did not authorize.
- Git targets are granted per project and operation; an exclusion always wins over a grant ([GIT-POLICY](../GIT-POLICY.md)).

## Work modes
| Mode | Human gate | Delivery |
|---|---|---|
| Review First (default) | Each final integration | Evidence and an approval tied to the exact commit |
| Auto Merge | None, unless policy requires it | Automatic merge once checks pass |
| Smart Review | When the real diff warrants it, or you ask | Preview/diff; iterations on the same branch/PR |
| Autopilot | Only security, permission or external blockers | Functional result, discreet Git |

No mode bypasses repository protections or required checks. Details: [WORK-MODES](../WORK-MODES.md).

## Git and permissions
- Workflows: local only, pull request, fork contribution, direct integration (only when authorized and allowed).
- Fetch, branch, commit, push, PR, merge and cleanup are separate authorizations.
- Merges use the exact commit with green checks and no admin bypass.
- A local approval is recorded by whoever can reach the plugin's RPC; it does not prove who decided. GitHub approvals count only if they come from a user account with write access that is neither the PR author nor the account used by `gh`.
- Agents run with supervised native permissions; repository content and agent output are data, not authorization. Only the coordinator with verified authority can delegate, cancel or collect results; workers cannot delegate. See [SECURITY](../SECURITY.md).

## Privacy
No telemetry, accounts or cloud service. Data stays on the daemon host. Cloud model providers and GitHub receive what authorized tasks need. See [PRIVACY](../PRIVACY.md).

## Troubleshooting
- Plugin not loading: check the Paseo version against the manifest range and that `pluginsEnabled` is true.
- A run is waiting: the provider reached its limit; it resumes when Paseo reports recovered quota, or is reassigned if another authorized provider exists.
- A delivery is in review with a reason code (for example `awaiting_github_review`, `protections_unverified`): the plugin could not verify the required protections or approvals and does not merge.

## Limits
- Quota recovery on real providers and reopening of closed sessions are still pending real-use validation.
- Power management is optional; suspension is not performed without explicit authorization.
- Local approval is not identity verification.

## Uninstall
Remove the plugin with the Paseo plugin commands. Zelqio Flow stores its own state in the daemon home; it never modifies repositories or Paseo data you did not authorize. A tested uninstall/rollback procedure is part of S09-T05 and is still pending.
