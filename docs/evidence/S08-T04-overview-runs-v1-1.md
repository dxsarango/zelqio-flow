# S08-T04 Overview and Runs v1.1 — evidence

Evolution of the S08-T04 handoff (sections 5.1 and 5.2). Agents and Resources are unchanged.

## Scope

**Overview** is the general situation and what needs a person.

- Stat strip: needs attention, running, waiting, queued, delivered in the last 7 days. The counts are mutually exclusive
  (attention, then running, then waiting, then queued).
- Panels: needs attention, in progress, waiting (with the resume time), recent results, per-project summary with a "show
  only this project" filter, and a context panel with shortcuts to Runs, Agents and Resources.
- A failed run updated within 7 days is listed under attention. Delivered runs with a recorded follow-up (review, stopped
  delivery, model authorization) are listed there too.
- Useful empty state for new installs; an unreadable state says so and never shows "all clear".
- It does not duplicate Paseo's quota panel and shows no savings metric.

**Runs** is follow-up, history, results and delivery.

- Active and History views; History has a period filter (24 hours, 7 days, 30 days, all); search by title, role, provider,
  model or id; project and status filters.
- Coordinations and their delegated runs are grouped. Groups are open in Active and collapsed in History.
- Paging: 20 groups at a time ("Show more") plus keyset loading of 100 older runs on request. Nothing loads older runs on its
  own; the loaded pages stay in memory and are refreshed every 15 seconds while the screen is open, so a long browsing
  session grows with what the person chose to load.
- Contextual inspector, side by side on wide windows and replacing the list on narrow ones: Result, Events, Agents,
  Delivery. A "why" callout gives the failure reason, the wait and resume time, or the attention reason. Technical
  details are on demand. Provider, model, role and attempts, parent and delegated runs, native agent open.
- Delivery shows state, reason, candidate commit, evidence (agent outcome and pull request checks as the plugin records
  them) and the safe GitHub pull request link.
- The existing run actions stay reachable through "Run actions". No approve, cancel, resume or authority action was added.

## Consistency of attention and empty states

Overview counts recent failures under "Needs attention", with the hint "Your action or a failure this week". Runs used to
say "No active work and nothing waiting for you" in Active even when that count was not zero. The empty Active view now
says "No work in progress or waiting" and separates, when present:

- finished runs that need the person's follow-up (recorded attention, review, stopped delivery, authorization), and
- runs that failed in the last 7 days and have nothing pending.

Both point to History. No runtime or contract changed.

## Known limitations

- Results are plain, selectable text. No Markdown renderer was added.
- Overview reads the 100 most recent runs and states it on screen ("Showing the 100 most recent runs of N"); the counts
  refer to those runs. Runs loads further pages on demand.
- Evidence is the projection of the run record. The plugin holds no local check results, so the local line reads
  "not run, partial coverage" for a delivered candidate.
- Search, period and grouping act on the runs already loaded; the server filters only status, project and provider.
- A coordination that is part of a parent cycle may show a newer descendant as its own group (the data is inconsistent in
  that case; no run is lost).
- The headline "Delivered" counts runs without a pending follow-up delivered in the last 7 days; the project rows count
  every run delivered in that period, including those with a follow-up.
- Active holds open work and coordinations with recorded attention; a finished run with a follow-up appears in History,
  and the empty Active view says so.

## Validation

- Unit tests: `test/overview-view.test.ts` and `test/runs-view.test.ts`; `test/i18n.test.ts` for key parity.
- Isolated Paseo 0.20.2 daemon with fixture providers only (3 projects, 176 runs, live coordination, and added runs with a
  merged delivery and evidence, a result to review, a stopped delivery and a wait with resume time; and an empty state):
  headless Chrome captures of Overview and Runs in English dark desktop, Spanish light desktop and Spanish light mobile
  (390 px), the failed-run inspector, the Delivery pane with evidence and the empty states.
- `test/store.test.ts` failed once in a full parallel run (a 30 ms ordering assertion) and passed 29/29 in three isolated
  runs with no change under `server/`; it is load-sensitive, not a regression.
