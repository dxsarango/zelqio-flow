# Evidence — habitual-install update and rollback compatibility

Date: 2026-12-05.

## Situation

The habitual install lives at `C:\dev\zelqio-flow-live`, detached at `2b3a4a3` (the version that added review
records). The plugin data lives in `~/.zelqio-flow` and survives plugin updates.

## Risk found

`shared/runs.ts` defines `runRecord` and `runsState` as `z.strictObject`. `2b3a4a3` added an optional `reviews`
array to `runRecord` but kept the `runs` store version at `1`
(`index.server.ts`: `new VersionedStore({ name: "runs", version: 1, ... })`).

A reader older than `2b3a4a3` uses a strict schema without `reviews`. If any stored run has `reviews`, that reader
rejects the whole store as corrupt. `server/store.ts` preserves a corrupt copy and can fall back to defaults, so a
rollback could hide runs instead of failing loudly.

## Current safety

- `2b3a4a3` (`shared/runs.ts`) contains `reviews`.
- Pre-#180 `965fc19` has zero occurrences of `reviews` and the same store `version: 1`.
- Recorded runs with `reviews`: **0** at the time captured this session (108 runs). No review has been written yet.

Therefore rollback from `2b3a4a3` to `965fc19` is safe **today**: no record exercises the new field.

## Conditions that make rollback unsafe

Writing any review (`reviews` non-empty) through the current version makes a later downgrade to `965fc19` unsafe until
the store is backed up and either restored without `reviews` or the reader is forward-rolled.

## Recommended handling (not executed)

1. Before any downgrade, copy `~/.zelqio-flow/runs.json` and `runs.json.bak`.
2. If a downgrade is required after reviews exist, bump the store version or strip `reviews` from the copy with an
   explicit, reviewed migration rather than relying on corrupt-store recovery.
3. Keep the habitual install on `2b3a4a3` until the update path is exercised with a backup.

## Limitation

The live data directory could not be re-read this turn (external-directory permission). The zero-review count is the
value captured earlier in this session.
