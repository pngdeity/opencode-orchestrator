> All notable changes to this project are documented here. The format is
> [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
> adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
>
> Entries are written when a version is released, not while it is being built:
> release notes are for the people reading them later. Group changes under
> `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, and `Security`, and
> write each as a user-visible statement rather than a commit subject.

## [Unreleased]

## [0.5.0] - 2027-01-01

### Added

- TUI sidebar billing telemetry showing per-role spend and steps, active-run
  KV-cache hit rate, last-step cost, subagent spend, and anomaly alerts (prefix
  cache bust, large cache-write step, or `sessionCostWarnUsd` threshold).
- `/orchestrator cost` command and interactive picker breakdown with provider
  totals and context-tiered counterfactual estimates (cold planner wake and
  rough planner-only spend).
- Session-scoped preset and role overrides via `--session` / `-s` flags and a
  **Session Preset** action in the TUI picker without modifying
  `orchestrator.jsonc`.
- Per-preset `reviewIntervalSteps` overrides, partial preset overlays on
  built-in preset names, and a 1-step wrap-up nudge on step `N - 1` before
  scheduled plan reviews.
- Active-plan preservation across compaction checkpoints via
  `session.hook("compaction")` and TUI warning toasts on automatic escalation
  to `planner_review`.
- Live model-catalog picker, preflight availability checks with automatic
  fallback (base model on missing variant, opposite role on missing model), and
  availability warnings in `/orchestrator` status output.
- Deferred mid-turn model switches so preset or role changes made while a
  session is busy take effect cleanly at the next turn boundary (`switch
  pending`).
- Annotation-driven MCP read-only detection (`readOnlyHint`, `destructiveHint`,
  and `permission`) for Planner tool gating.
- Read-only `opencode.db` session scorecard CLI (`bun run scorecard`) with
  per-role cost/steps, warm cache hit rates, cache-bust diagnostics, timing
  splits, and comparison tables.

### Changed

- Updated built-in presets: `budget` (`deepseek/deepseek-flash#max` →
  `deepseek/deepseek-flash#high`), `parity` (`openai/gpt-6.2-sol#high` →
  `deepseek/deepseek-flash#high`), `frontier` (`openai/gpt-6.3-astra#xhigh` →
  `openai/gpt-6.2-sol#high`), `google-1m` (`google/gemini-4-neon#high` →
  `google/gemini-helium#high`), and `fast` (`openai/gpt-6.2-sol#high` →
  `openai/gpt-6.2-sol#medium`).
- Refined Planner, Executor, and plan-review prompts to batch independent reads,
  avoid speculative `node_modules/` and `*.d.ts` browsing, skip unnecessary
  re-reads or tool searches, and hide `compress` during `planner_review`.
- Enforced a strict functional core / imperative shell boundary via
  `tests/architecture.test.ts`, shared telemetry math in `src/core/telemetry.ts`,
  and split the server shell into `session-runtime.ts` and `command-handler.ts`.

### Fixed

- Preserved substantive failure streaks across passing read-only probes and
  across edits after a shell failure, tracked benign read/search errors
  separately, and capped non-consecutive substantive failures per handoff at
  `max(4, maxConsecutiveFailures * 2)`.
- Detected shell failures from structured `metadata.exit` / `exitCode` fields
  before falling back to exit-code text matching.
- Preserved the persisted `executor` phase and active plan across transient
  `session.execution.failed` events and restarts.
- Fixed live mid-session agent tracking, config live-reload across all hooks,
  per-session state/switch serialization, and full cleanup disposal on reload.

## [0.1.1] - 2026-12-30

### Changed

- Published via npm OIDC trusted publishing with provenance attestations.

### Fixed

- Reset the `executor` phase back to `planner` when turns complete or are
  interrupted.

## [0.1.0] - 2026-12-30

### Added

- Initial release of `@pngdeity/opencode-orchestrator` providing single-session
  two-phase planner/executor orchestration (`planner`, `executor`,
  `planner_review`), read-only Planner tool and shell guards, built-in presets,
  `/orchestrator` commands, RPC API, and SolidJS/OpenTUI footer and sidebar
  status surfaces.

[Unreleased]: https://github.com/pngdeity/opencode-orchestrator/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/pngdeity/opencode-orchestrator/commits/main
[0.1.1]: https://github.com/pngdeity/opencode-orchestrator/commits/main
[0.1.0]: https://github.com/pngdeity/opencode-orchestrator/commits/main
