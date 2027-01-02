# @pngdeity/opencode-orchestrator

OpenCode V2 plugin for single-session two-phase planner/executor orchestration.
Plans read-only on a strong reasoning model, hands off inline to a fast
executor model within the same session, and escalates back to plan review on
repeated failures, step intervals, or user interruption.

## How it works

An orchestrator session moves through three phases using inline model switching
(`session.switchModel`) while preserving full conversation history:

- **`planner`** — read-only planning phase on the Planner model. Answers pure
  questions directly, fast-paths settled follow-ups with a 1–2 sentence
  `exit_plan_mode` plan, hides file-editing tools (`edit`, `write`, `patch`,
  `apply_patch`, `request_plan_review`), and blocks mutating shell commands
  (including wrapper-prefixed ones) via `permission.hook("evaluate")`.
- **`executor`** — implementation phase on the Executor model. Entered when the
  Planner calls `exit_plan_mode` with a concrete plan; hides `exit_plan_mode`
  and exposes `request_plan_review`.
- **`planner_review`** — read-only review phase on the Planner model, carrying
  the active plan and escalation reason. On split-model presets, `compress` is
  hidden during `planner_review` to avoid rewriting the Planner prompt cache
  right before switching back to the Executor. Active plans are also preserved
  across built-in compaction checkpoints via `session.hook("compaction")`.

Escalation from `executor` to `planner_review` fires when:

- the Executor calls `request_plan_review`,
- consecutive substantive tool or shell failures reach `maxConsecutiveFailures`
  (reads structured `metadata.exit` when available, falling back to exit-code
  text matching in shell output; passing read-only probes do not clear a failing
  streak, passing edits do not clear a failing shell streak until shell
  verification passes, non-consecutive substantive failures escalate at
  `max(4, maxConsecutiveFailures * 2)` per handoff, and benign read/search
  errors are tracked separately with the same cap),
- executor steps reach the effective `reviewIntervalSteps` (preset override or
  top-level default; `0` disables scheduled reviews; emits a 1-step wrap-up
  nudge on step `N - 1` so the Executor can hand back a concise status report
  for a 1-step review), or
- a user prompt arrives while the Executor is active.

`session.execution.succeeded` and `session.execution.interrupted` reset an
active `executor` phase back to `planner`, while transient
`session.execution.failed` events preserve the persisted `executor` phase and
active plan across restarts and outages.

Additional runtime safeguards:

- **Annotation-driven MCP read-only detection:** inspects tool
  `readOnlyHint`, `destructiveHint`, and `permission` metadata (falling back to
  namespaced verb heuristics) to keep Planner strictly read-only without
  blocking annotated read-only MCP tools.
- **Deferred mid-turn model switches:** preset and role changes triggered while
  a session is busy are persisted immediately and applied cleanly at the next
  turn boundary (`switch pending` shown in status and sidebar).
- **Model availability preflight & fallback:** checks live catalog availability
  before switching; missing variants fall back to the base model ref, missing
  models fall back to the opposite role when available, and `/orchestrator`
  status commands surface availability warnings.

When `sameModelBypass` is `true` and the resolved Planner and Executor refs
match, orchestration locks, phase prompts, and control tools step out of the
way (`DIRECT`).

## Installation

Install from a registry:

```bash
opencode plugin add @pngdeity/opencode-orchestrator
```

Or load a hoisted tarball dependency through thin resolvers under
`~/.config/opencode/plugins/orchestrator/`:

- `plugins/orchestrator/index.ts`:

  ```ts
  export { default } from "@pngdeity/opencode-orchestrator";
  ```

- `plugins/orchestrator/tui.tsx`:

  ```tsx
  export { default } from "@pngdeity/opencode-orchestrator/tui";
  ```

Register the TUI half in `~/.config/opencode/cli.json`:

```jsonc
{
  "plugins": ["./plugins/orchestrator"]
}
```

Define the primary agent in `~/.config/opencode/agents/orchestrator.md` (omit
`model:` so `orchestrator.jsonc` owns role selection; `color` must be a
six-digit hex value):

```markdown
---
mode: primary
color: "#7C3AED"
description: Two-phase planner/executor agent in one session.
steps: 100
---

Read surrounding code before editing, match existing conventions, and run
relevant tests, lint, and typecheck commands after changes.
```

Set `ORCHESTRATOR_DISABLE=1` in the environment to disable both the server and
TUI halves for a session.

## Configuration

The server plugin reads `$XDG_CONFIG_HOME/opencode/orchestrator.jsonc`
(`~/.config/opencode/orchestrator.jsonc` by default), or `options.configPath`
when passed via plugin options. Comments and trailing commas are supported on
read; missing or invalid fields fall back to defaults.

```jsonc
{
  "agent": "orchestrator",
  "activePreset": "parity",
  "maxConsecutiveFailures": 2,
  "reviewIntervalSteps": 45,
  "sameModelBypass": true,
  "sessionCostWarnUsd": 2.5,
  "disabled": false,
  "presets": {
    "budget": {
      "description": "DeepSeek V4.1 Flash Max -> High (lowest cost)",
      "planner": "deepseek/deepseek-flash#max",
      "executor": "deepseek/deepseek-flash#high"
    },
    "parity": {
      "description": "GPT-6.2 Sol -> DeepSeek V4.1 Flash (parity value sweet spot)",
      "planner": "openai/gpt-6.2-sol#high",
      "executor": "deepseek/deepseek-flash#high"
    },
    "frontier": {
      "description": "GPT-6.3 Astra -> GPT-6.2 Sol (maximum non-Anthropic capability)",
      "planner": "openai/gpt-6.3-astra#xhigh",
      "executor": "openai/gpt-6.2-sol#high"
    },
    "google-1m": {
      "description": "Gemini 4 Neon -> Gemini Helium (1M flat context, fast executor)",
      "planner": "google/gemini-4-neon#high",
      "executor": "google/gemini-helium#high"
    },
    "fast": {
      "description": "GPT-6.2 Sol High -> Medium (same-family low-latency pair)",
      "planner": "openai/gpt-6.2-sol#high",
      "executor": "openai/gpt-6.2-sol#medium"
    }
  }
}
```

Optional `presets.<name>.reviewIntervalSteps` overrides the top-level
`reviewIntervalSteps` for that preset (for example, tighter review cadence on
budget Executors or `0` to disable scheduled reviews). Entries matching a
built-in preset name may specify a subset of fields to overlay (inheriting the
built-in `planner`, `executor`, and `description`); new custom presets require
both valid `planner` and `executor` refs.

Optional top-level `overrides` (`{ "planner": "...", "executor": "..." }`)
replaces individual roles on top of `activePreset`.

### Built-in presets

| Preset      | Planner                         | Executor                       | Notes                            |
| ----------- | ------------------------------- | ------------------------------ | -------------------------------- |
| `budget`    | `deepseek/deepseek-flash#max`   | `deepseek/deepseek-flash#high` | Lowest cost                      |
| `parity`    | `openai/gpt-6.2-sol#high`       | `deepseek/deepseek-flash#high` | Default value sweet spot         |
| `frontier`  | `openai/gpt-6.3-astra#xhigh`    | `openai/gpt-6.2-sol#high`      | Maximum non-Anthropic capability |
| `google-1m` | `google/gemini-4-neon#high`     | `google/gemini-helium#high`    | 1M flat context, fast executor   |
| `fast`      | `openai/gpt-6.2-sol#high`       | `openai/gpt-6.2-sol#medium`    | Same-family low-latency pair     |

## Usage

Changes made through the picker or `/orchestrator` command persist to
`orchestrator.jsonc` and switch the active orchestrator session immediately.

### Interactive picker

Run `/orchestrator` with no arguments (or choose **Orchestrator** from the
command palette) to:

- select a configured preset (showing model pairs and any per-preset
  `reviewIntervalSteps`, and clearing custom overrides),
- switch preset for the current session only (without editing
  `orchestrator.jsonc`),
- pick Planner and Executor models from the live catalog (with manual ref
  fallback),
- view a per-session cost and cache-health breakdown, or
- reset overrides back to the active preset defaults.

### Slash commands

- `/orchestrator status` — print current phase, resolved models, counters, and
  preset list.
- `/orchestrator cost` — print role, provider, subagent, cache-hit, and
  estimated cold-wake / planner-only counterfactual billing breakdown.
- `/orchestrator preset <name> [--session]` — switch `activePreset` (globally,
  or for this session only with `--session` / `-s`) and clear overrides.
- `/orchestrator planner <provider/model[#variant]> [--session]` — override the
  Planner model.
- `/orchestrator executor <provider/model[#variant]> [--session]` — override the
  Executor model.
- `/orchestrator reset [--session]` — clear role overrides and reset session
  state to `planner`.

### TUI status indicators

- **Prompt footer** (`prompt.footer.status`, shown only on the orchestrator
  agent):
  - `○ orch:<preset> PLAN` — read-only planning phase
  - `● orch:<preset> EXEC <steps>/<limit>` — active execution phase
  - `◐ orch:<preset> REVIEW` — plan review phase
  - `· orch:<preset> DIRECT` — same-model bypass active
- **Sidebar** (`sidebar.content`, appended):
  - `Orchestrator inactive` when another agent is selected
  - Active preset (tagged `(session)` when session-scoped), phase glyph and
    label, `plan` and `exec` model names with inline role spend and step counts,
    active-run cache hit %, last-step cost, subagent spend (when non-zero),
    conditional anomaly warnings (prefix cache bust, large cache-write step, or
    `sessionCostWarnUsd` budget exceeded), and `steps <n>/<limit> · fails <n>/<max>`
    (or `review: <reason>` during `planner_review`)
- **Toast notifications:** warns automatically when control escalates from
  `executor` to `planner_review`

## Architecture & development

The codebase follows a strict functional core / imperative shell split,
enforced by `tests/architecture.test.ts`:

- `src/core/` — pure, deterministic config parsing, state machine, prompt/guard
  rules, command/RPC decoders, theme roles, and TUI view models (no I/O,
  framework imports, clock, env, or RNG calls).
- `src/shell/` — thin adapters for config persistence, RPC definitions, OpenCode
  server hooks/tools/commands, and SolidJS/OpenTUI rendering.

```bash
bun install
bun test
bun run typecheck
bun run lint
bun run scorecard --compare --planner openai/gpt-6.2-sol#high --executor deepseek/deepseek-flash#high <sessionID>...
```

`scorecard` opens `opencode.db` read-only and reports per-role steps/cost,
overall and warm KV-cache hit rates, intra-run cache busts with preceding tool
names, subagent totals, timing breakdown, and transition counts. Supports
`--db <path>`, `--json`, `--compare`, `--planner <ref>`, and `--executor <ref>`.

## Local development loop (no live reload)

Editing this repository does **not** change what a running OpenCode server loads
when installed as a packed tarball. Keep development in this repo and run
`bun test`, then apply changes explicitly:

```bash
bun pm pack --destination "$HOME/.local/share/opencode/packs"
cd ~/.config/opencode
bun add --force --no-progress --linker=hoisted \
  "file:$HOME/.local/share/opencode/packs/pngdeity-opencode-orchestrator-0.5.0.tgz"
opencode service restart
```

Three rules that make this work:

- **`--linker=hoisted` is required.** The `isolated` layout nests packages under
  `node_modules/.bun/`, where bare specifiers imported from plugin resolvers do
  not resolve.
- **Re-packing over an existing tarball name needs `--force`**; without it bun
  reports "no changes" and keeps the previously installed copy.
- **Keep the tarball outside `/tmp`.** It is referenced by `bun.lock`, so
  deleting it breaks future installs. Use `~/.local/share/opencode/packs/`.

## License

MIT — see [LICENSE](LICENSE).
