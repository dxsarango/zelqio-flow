# S08-T04 Resources v1.1 — evidence

Evolution of the S08-T04 handoff approved by the owner (Agents and Resources v1.1). This document covers Resources only.

## Scope

- Visible Providers / Capacity / Utilization tabs, scrollable on narrow windows.
- Providers grouped by routing function (primary, auxiliary, ready but not configured, unavailable or off) with a
  contextual inspector: side by side on wide windows, replacing the list on narrow ones. Availability (Paseo catalog),
  authorization (saved model selection), funding (declared, not verified) and routing role are separate fields.
  Configuration stays in Settings.
- Capacity: compact per-source windows with current / out of date / exhausted / unknown states and remaining or used
  percentages exactly as reported. Paseo's own usage panel keeps the full detail; the plugin SDK has no navigation to it
  (`openScreen` only opens plugin screens).
- Utilization: run-based metrics with period (24 h, 7 days, 30 days) and project filters, explicit denominators and
  coverage, and an observed / estimated / unavailable mark on every figure.

No retention, policy or consumption setting changes. Routing changes only as described under the quota reports below.

## Usage contracts in Paseo 0.20.2

| Contract | What it provides | Usable for Utilization |
| --- | --- | --- |
| `session.usage` provider event → daemon `usage_updated` | `inputTokens`, `cachedInputTokens`, `outputTokens`, `totalCostUsd`, context window | No: the daemon assigns it to `agent.lastUsage`, replacing the previous value. Providers also send updates that carry only context-window fields. |
| `agent.lastUsage` (client SDK agent snapshot) | The last value above | No: one overwritten value per agent, with no per-turn or per-run history. |
| `turn_completed.usage` | Per-turn usage on the live agent stream | Not persisted by Paseo; capturing it would be a new accounting mechanism, out of scope. |
| `providers.listUsage()` (plugin server API) | Quota windows per source | Capacity only; no tokens or cost. |

Result: tokens attributable to Zelqio, billed cost, API-equivalent cost, avoided cost, tokens displaced from premium
models and token savings are shown as unavailable with their reason. Funding distribution is marked estimated because it
comes from the owner's declaration in Settings, not from billing.

## Why the installation showed outdated quota reports

Since Paseo 0.20 the plugin `providers.listUsage()` call is served by `provider.usage.list`, a compatibility projection
of the usage reports (`COMPAT(providerUsageList)` in the client SDK). In that projection:

- a report has no time of its own;
- the top-level `fetchedAt` is the **oldest** time across all reports;
- sources refreshed manually stay cached indefinitely.

Zelqio applied the top-level time to every report, so one old report made every source look out of date. Zelqio now
uses that time only when it belongs to a single report. With several reports it is a lower bound: while recent, every
report is current ("read at or after"); once old, each report's age is unknown and the percentages are shown as "age not
verifiable". `stale` and `unknown` are both "not fresh" for routing. The one routing change is more conservative: a window with a valid remaining
percentage whose reset has passed is classified as `reset` even without an observation time, so it excludes the provider until a new
report arrives (before, a missing time made it `unknown`). A used
percentage is shown when reported and never converted into a remaining one.

The native `usage.list_reports` request carries per-report times and `forceRefresh`, but the plugin API does not expose it.

## Validation

- `npm run check`: typecheck, lint and 1202 tests passed (7 skipped).
- Unit tests: `test/utilization.test.ts` (period, denominators, paging stop, share folding) and the compatibility-time
  cases in `test/usage.test.ts`.
- Isolated Paseo 0.20.2 daemon with the Agents v1.1 fixture (3 projects, 172 runs, live coordination, fixture providers
  only): headless Chrome captures of Providers (grouped, inactive expanded, inspector), Capacity and Utilization
  (7 and 30 days) in English dark desktop, Spanish light desktop and Spanish light mobile (390 px, list and inspector).

Pending, not declared validated: real mobile devices, custom themes, real provider quota sources on the owner's
installation.
