# Zelqio Flow

Multi-agent orchestration for Paseo: model routing, delegation, quota-aware recovery, and Git delivery under your control.

[![CI](https://github.com/dxsarango/zelqio-flow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dxsarango/zelqio-flow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** | [Español](README.es.md)

## Overview

Zelqio Flow is an open-source plugin that adds orchestration on top of [Paseo](https://github.com/getpaseo/paseo). It does not replace Paseo or reimplement its agent runtime. When you enable **Automatic** in New Agent or New Workspace, Zelqio Flow selects a model among the providers you authorized, creates and coordinates native Paseo agents, preserves work when a provider reaches its limit, and delivers changes through Git according to the work mode you choose.

Zelqio Flow is an independent project, not an official component of Paseo. It uses the accounts, models, and providers already configured in Paseo and does not enable additional paid consumption automatically. The plugin interface is available in English and Spanish.

## Key features

- **Multi-agent orchestration.** A coordinator delegates self-contained tasks to native Paseo agents with roles, dependencies, and bounded concurrency.
- **Multi-provider model routing.** A deterministic router selects among authorized providers and models using eligibility, quota signals, funding policy, and preferences. Routing does not run a separate model.
- **Asynchronous and parallel execution.** Runs continue in the background. Writers are serialized per repository and concurrency is capped.
- **Quota-aware recovery.** When a provider reports exhaustion, Zelqio Flow keeps the work and either reassigns it to another authorized provider or waits for Paseo to report recovered quota and resumes the same agent once.
- **Task dependencies.** A directed acyclic task graph orders work and holds dependent tasks until their prerequisites finish.
- **Custom agent roles.** Seven built-in roles (Orchestrator, Senior Developer, Developer, UI Developer, Reviewer, QA, Assistant) plus custom roles with capabilities, candidate providers/models, and instructions. Roles are plugin concepts and never modify Paseo Agent Profiles.
- **Git-based delivery.** Each writing run uses its own worktree and a `type/description` branch. Delivery supports local-only, pull request, fork contribution, and direct integration workflows. Merges use the exact candidate commit with green checks and no admin bypass.
- **Independent reviews.** Review tasks are routed preferentially to a different provider, and delivery evidence derives independence from the real providers involved.
- **Permission-aware execution.** Deny-by-default policy, native supervised permissions, per-project and per-operation Git grants, and no recursive delegation from worker agents.
- **Execution monitoring.** A run panel, local activity projection, agent tree, inspector, relationship graph, and stall detection.
- **Optional power management.** Suspend prevention while eligible work is in progress, with screen-off behavior unchanged. Optional suspend-on-completion is opt-in, disabled by default, and not yet wired to a production adapter.

## How it works

```mermaid
flowchart LR
  User[User] --> Paseo[Paseo host]
  Paseo --> Plugin[Zelqio Flow plugin]
  Plugin --> Router[Deterministic router]
  Plugin --> Coordinator[Task coordinator]
  Router --> Providers[Authorized providers and models]
  Coordinator --> Agents[Native Paseo agents]
  Agents --> Providers
  Coordinator --> Git[Git and GitHub delivery]
  Plugin --> State[(Local state)]
```

1. You authorize providers and models in Zelqio Flow and choose a strategy, work mode, and Git workflow.
2. With Automatic enabled, the router picks an eligible model before the first inference.
3. The coordinator creates native Paseo agents and delegates tasks with roles and dependencies.
4. Quota events trigger a bounded reassignment or a wait-and-resume path, depending on the evidence available.
5. Results are collected. When configured, an independent review is routed to a different provider.
6. Delivery follows the selected Git workflow and work mode; checks and approvals gate any merge.
7. Plugin state stays on the daemon host.

## Project status

Zelqio Flow is pre-1.0 and under active development. It is **not yet published in the Paseo plugin catalog**; distribution and public release remain behind the project's release gates. Behavior and internal contracts may change before 1.0. The project is also used to develop itself under a supervising coordinator.

Status labels used below:

- **Implemented:** present in `main`.
- **Validated in isolated environments:** exercised by automated tests or isolated Paseo daemons.
- **Validated with real providers:** exercised with real Claude, Codex, or OpenCode accounts in limited scenarios.
- **Experimental:** present but incomplete, gated, or not fully wired for production use.
- **Planned:** not available in `main`.

| Capability | Status | Notes |
|---|---|---|
| Multi-agent orchestration | Implemented · validated in isolated daemons | Delegation, dependencies, and serialized writers exercised with synthetic providers. Limited real-provider delegation has also been observed. |
| Multi-provider model routing | Implemented · validated with real providers | Selection, Automatic adoption, and normal-session isolation verified with Claude, Codex, and OpenCode. |
| Asynchronous and parallel execution | Implemented · validated in isolated daemons | Concurrency limits and writer serialization exercised; broader concurrency work continues. |
| Quota-aware recovery | Implemented · isolated environments and partial real-provider use | Reassignment and same-agent resume validated with synthetic quota. Natural reassignment was observed with a real free provider; a natural real-provider wait-and-resume cycle is still pending. |
| Task dependencies | Implemented · validated in isolated daemons | Dependent tasks wait for their prerequisites; delegation caps and cascade cancellation tested. |
| Custom agent roles | Implemented · validated | Built-in roles and custom roles with capabilities and candidate models. |
| Git-based delivery | Implemented · validated with real Git and a GitHub sandbox | Local, pull request, fork, and direct flows; merge bound to the exact SHA with green checks. |
| Independent reviews | Experimental | Review routing and evidence exist; end-to-end independent-review wiring remains in progress. |
| Permission-aware execution | Implemented · hardening in progress | Policy engine, native supervised permissions, and Git grants; security audits continue. |
| Execution monitoring | Implemented · visual validation pending | Run panel and activity views tested in isolation; owner visual validation is still pending. |
| Power management | Experimental | Suspend prevention tested on Windows. Suspend-on-completion uses a disabled stub, and macOS/Linux remain unverified. |
| Local model execution | Experimental · awaiting validation | Per-task authorization, availability probes, and local-only delivery are implemented; live enablement remains gated. |

Zelqio Flow does not promise universal multi-provider continuity, guaranteed absence of charges, unverified compatibility, or full autonomy.

## Requirements

- **Paseo** `>=0.21.0 <0.22.0`, the range declared in `paseo-plugin.json`. See [compatibility](docs/COMPATIBILITY.md) for the verified versions and the upgrade policy.
- **Node.js 24** for development and checks.
- **Git** for delivery workflows. `gh` is required only for GitHub pull request and review flows.
- **Windows** is the runtime platform validated so far. CI runs typecheck, lint, and unit tests on Linux, Windows, and macOS, but that does not by itself validate product runtime on every platform.

## Getting started

### Local development

```bash
npm ci
npm run check
```

`npm run check` runs typecheck, lint, and the unit test suite.

### Try it in an isolated Paseo daemon

Do not install the plugin in the daemon you use daily while evaluating it. Use a dedicated home and port:

```bash
paseo daemon config set daemon.listen 127.0.0.1:<port> --home <folder>
paseo daemon config set daemon.relay.enabled false --home <folder>
paseo daemon config set pluginsEnabled true --home <folder>
paseo daemon start --home <folder>
paseo plugin install <path-to-repo> --home <folder>
```

### Web interface against the isolated daemon

```bash
node tools/serve-app.mjs <app-dist> <port> <daemon-host:port>
```

The plugin is not yet distributed through the Paseo plugin catalog. Install it from a checkout for now.

## Configuration

- Open the Zelqio Flow settings in Paseo and authorize the providers and models it may use. Nothing is used that you did not authorize.
- Choose a resource strategy, a work mode, and a Git workflow. Defaults are conservative; remote publication stays denied until you grant it.
- Git targets are granted per project and per operation in `git-projects.json` inside the plugin state directory. An exclusion always wins over a grant. See [Git policy](docs/GIT-POLICY.md).
- Plugin state lives in `~/.zelqio-flow`, or in the directory named by `ZELQIO_FLOW_HOME`.
- Local models use declared funding, an optional availability probe, and per-task authorization. See [local models](docs/LOCAL-MODELS.md).

## Security and cost controls

- **Your accounts, your limits.** Zelqio Flow uses the accounts and providers configured in Paseo. A subscription or a Free label does not guarantee the absence of charges. The plugin does not verify billing, never enables credits, and never switches accounts.
- **No extra paid consumption by default.** The plugin does not add consumption beyond what your authorized tasks request.
- **Deny by default.** Remote effects, spending, external workspace access, destructive commands, and production actions require explicit policy and authorization.
- **Native supervised permissions.** The plugin does not fall back to Auto Accept, bypass, or full access. Repository content and agent output are data, not authorization.
- **Exact-commit approvals.** Delivery approvals bind a task, project, operation, destination, exact SHA, and policy. A local approval does not prove who decided; a GitHub approval counts only when it comes from a distinct write-access user account, not the PR author or the `gh` account.
- **No telemetry.** There is no analytics, no own cloud service, and no crash reporting. Data stays on the daemon host, and secrets are redacted from logs and errors.
- **Optional power control.** Suspend prevention is limited to eligible work and does not change your power plan. Suspension is never performed without explicit authorization.

See [SECURITY.md](docs/SECURITY.md) and [PRIVACY.md](docs/PRIVACY.md).

## Architecture

Zelqio Flow is a Paseo plugin with three parts:

- **Client UI** for onboarding, settings, the run panel, activity views, and composer controls.
- **Server** running in the Paseo daemon for routing decisions, task coordination, quota recovery, Git delivery, and policy enforcement.
- **Shared contracts** for typed RPC, settings, run state, and projections.

The decision core is pure TypeScript without Paseo dependencies so it can be tested in isolation. Paseo, Git, and GitHub effects are isolated behind adapters. Routing is deterministic and does not call a model. State is versioned, written atomically, and kept local.

See [ARCHITECTURE.md](docs/ARCHITECTURE.md) for components, entities, states, and concurrency rules.

## Roadmap

- **Foundation (S00–S01):** complete under the G0 supervised scope.
- **Advanced Orchestration (S02–S08):** in progress. Routing, roles, native integration, orchestration, Git coordination, work modes, and validation advance through per-capability gates.
- **Complete MVP (S09–S10):** pending. Hardening, cross-platform validation, lifecycle, public documentation, and release gates G9 and G10 remain open.

Local model execution is experimental and gated on verified authorization, tool confinement, and isolation during the turn.

See [ROADMAP.md](docs/ROADMAP.md), [VALIDATION-BACKLOG.md](docs/VALIDATION-BACKLOG.md), and [PLAN.md](planning/PLAN.md).

## Documentation

- [Product requirements](docs/PRD.md) and [technical feasibility](docs/TECHNICAL-FEASIBILITY.md).
- [Architecture](docs/ARCHITECTURE.md), [work modes](docs/WORK-MODES.md), and [UX specification](docs/UX-SPEC.md).
- [Routing policy](docs/ROUTING-POLICY.md), [Git policy](docs/GIT-POLICY.md), and [local models](docs/LOCAL-MODELS.md).
- [Security](docs/SECURITY.md), [privacy](docs/PRIVACY.md), and [compatibility](docs/COMPATIBILITY.md).
- [Test strategy](docs/TEST-STRATEGY.md), [release plan](docs/RELEASE.md), and [validation backlog](docs/VALIDATION-BACKLOG.md).
- [Evidence: end-to-end run flow](docs/evidence/S11-e2e-run-flow.md), [delegation](docs/evidence/S11-delegation-e2e.md), [Git delivery](docs/evidence/S11-git-delivery.md), and [real daemon](docs/evidence/S11-T08-real-daemon.md).
- [Draft user guide (EN)](docs/public/en.md) and [(ES)](docs/public/es.md).
- [Architecture decision records](docs/adr/README.md): [plugin on Paseo](docs/adr/R1-orchestration-plugin-on-paseo.md) and [G0 supervised scope](docs/adr/G0-supervised-scope.md).
- [Planning](planning/PLAN.md), [task state](planning/tasks.json), [development workflow](planning/DEVELOPMENT-WORKFLOW.md), and [bootstrap](planning/BOOTSTRAP.md).

## Contributing

Contributions are welcome through scoped changes with clear acceptance criteria. Follow Conventional Commits and `type/description` branch names, keep changes focused, and never commit secrets, personal settings, transcripts, logs, or transient worktrees. Tests must report actual outcomes, and local results should be kept distinct from hosted CI. High-risk changes require independent review.

Zelqio Flow is an independent project: its contribution rules are its own and are not the policies of the official Paseo repository. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full process. Security issues should use the private reporting mechanism established at release, not public exploit details.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Dario Sarango.
