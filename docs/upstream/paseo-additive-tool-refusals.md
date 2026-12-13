# Paseo proposal (not published): per-agent tool refusals that only add

Status: draft, pending the owner's decision to publish it. Checked against Paseo v0.21.0 sources (the 0.21.1 line used by Zelqio Flow) and OpenCode 1.19.6.

## Need

An orchestrating plugin wants to refuse a few shell commands for one delegated agent, so the agent gets an immediate refusal instead of waiting for a person. The requirement is strict: this must never loosen a rule the operator configured, at creation, on reopening, or while the operator edits the configuration.

## What the current contract offers

| Route | Why it does not guarantee it |
|---|---|
| `providerOptions.permission` on the agent | It is merged over the configured provider defaults: plain objects merge by key, anything else is replaced (`mergeProviderOptions`). A configured `"deny"` string is replaced by an object sent over it |
| Read the configuration first, then add only when safe | The read and the creation are separate. A rule added in between, or before the agent is reopened, is replaced by the options stored on the agent |
| `agent.create.before` | Runs before the defaults are merged, so it cannot append to the merged value |
| `agent.open.before` | Cannot change provider options |
| `toolPolicy` | Has `preapproved`, `unmatched` and `denyMessage`; no way to refuse a tool call by pattern. It acts only on requests the provider still asks about |
| `permission` with a key of its own | The OpenCode option schema is strict: only the listed permission names are accepted |
| Environment variables from `agent.open.before` | A value the operator set in the same variable would be replaced, and any extra variable moves the agent to a dedicated OpenCode server. OpenCode's permission variables were not verified |

OpenCode itself appends session permission rules and applies the last match, so an additive rule is natively expressible there. The gap is in how Paseo derives those rules from one replaceable value.

## Proposed change

Add an optional list of refusals to the existing tool policy:

```ts
toolPolicy: {
  preapproved: [...],
  refused?: Array<{ permission: string; pattern: string }>,
}
```

Semantics:

- Appended after the rules built from `providerOptions.permission` and after any preapproval, at creation and every time the session is opened again.
- Can only refuse. There is no action field.
- Stored with the agent, never merged with or replaced by provider defaults.
- A child agent inherits the union of its own list and its parent's, as `unmatched: "deny"` is inherited today.
- A provider that cannot enforce it rejects the agent configuration, and advertises support through a capability so clients can check first.

For OpenCode this is a few lines in `buildOpenCodePermissionRules`: append `{ permission, pattern, action: "deny" }` for each entry. Sessions already compare the tail of the rule list before updating, so reopening stays idempotent.

## Acceptance cases

1. Configured `permission: "deny"` or `permission.bash: "deny"` plus one refusal: everything configured is still denied.
2. Configured `bash: "ask"` plus `refused: [{ permission: "bash", pattern: "rg *" }]`: `rg x` is refused at once, other commands still ask.
3. The configuration is tightened after the agent was created; on reopening, the new rule and the refusal both apply.
4. Child of an agent with refusals: it has them too.
5. Provider without support: the configuration is rejected, not silently ignored.

## Effect on Zelqio Flow until then

The experimental OpenCode refusal stays unmerged and off. `auto_accept: false` and the current restrictions are unchanged, and waits for permission remain visible in the run. Nothing else depends on this.
