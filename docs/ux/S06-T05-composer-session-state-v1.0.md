# S06-T05 — Composer session state (visual candidate v1.0)

Status: candidate for owner review. Read-only; no control is enabled on an existing session.

## Problem

An agent conversation opened from Paseo shows the native agent, not what Zelqio Flow is doing with it. The composer
already carries the Automatic toggle for drafts, but once the agent exists the owner cannot tell whether Flow is
coordinating it with authority, linked to it without authority, waiting for quota, or finished.

## Placement and shape

One compact row, at most 14 px high, directly under the composer controls, inside the existing composer surface:

```
[zelqioMark]  Zelqio: active with authority
```

- Reuses the approved `zelqioMark` inline SVG (`client/brand.ts`).
- One sentence, no counters, no buttons. The full run detail stays in the Runs screen.
- The row is informational only. It never writes metadata, never takes over the session, and never opens a new one.

## Vocabulary and tone

| Observed state | Text (EN) | Color |
| --- | --- | --- |
| unmanaged | Zelqio: not managing this session | muted |
| linked, authority unconfirmed (adopted Automatic root) | Zelqio: linked · authority unconfirmed | warning |
| linked, authority not authoritative | Zelqio: linked · no verified authority | warning / danger by authority |
| active, authority confirmed | Zelqio: active with authority | success |
| waiting for quota | Zelqio: waiting for quota | warning |
| finished | Zelqio: finished | muted |
| read pending | Zelqio: checking | muted |
| read failed | Zelqio: status unavailable | warning |

Spanish mirrors the same five-way distinction (`session.*` keys in `client/resources.ts`).

## Data source

- `session.state` RPC (`shared/session-state.ts`): read-only, takes `{ runId }`, returns the derived status plus
  authority, reason, run status, provider, model and epoch.
- Server path `RunManager.sessionState()` reads stored runs and the Paseo snapshot; it performs no reconcile, no tick
  and no write.
- The run id comes from the exact own `zelqio.run` metadata stamped by the server; inherited or malformed values are
  ignored (`managedRunId`).
- Refresh: 15 s stale/interval, no retry. A failed read is shown as unknown, never as active.

## Distinctions that must stay true

- `active` only when the run is `running` and the authority is `authoritative`.
- `linked` for adopted Automatic roots whose metadata has no stamped run id, and for any non-authoritative authority.
- `waiting_quota` never renders as active.
- Terminal statuses always render as finished and drop the authority.

## Out of scope

- Writes on native sessions, authorizing a model, or changing routing from the composer.
- A second routing engine or a second authority check; the visual only reflects the recorded state.

## Open questions for the owner

1. Is the long form (`Zelqio: linked · no verified authority`) acceptable in the compact bar, or should the detail
   move to a tooltip/sheet?
2. Should the row appear in every agent context, or only for runs recorded in this plugin state?
