import { formatModelRef } from "./config.ts";
import type { Phase, ResolvedRoles, SessionState } from "./types.ts";

export const CONTROL_TOOLS = ["exit_plan_mode", "request_plan_review"] as const;

export const PLANNER_HIDDEN_TOOLS = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "request_plan_review",
] as const;

export const EXECUTOR_HIDDEN_TOOLS = ["exit_plan_mode"] as const;

const MUTATING_MCP_TOOL_PATTERN =
  /(?:^|[._:/-])(?:replace_symbol_body|rename_symbol|insert_before_symbol|insert_after_symbol|safe_delete_symbol|replace_content|create_text_file|delete_lines|replace_lines|insert_at_line|write_memory|edit_memory|delete_memory)$/;

export function isMutatingToolName(name: string): boolean {
  return MUTATING_MCP_TOOL_PATTERN.test(name);
}

export function hiddenToolsForNonOrchestrator(toolNames: readonly string[]): readonly string[] {
  const present = new Set(toolNames);
  return CONTROL_TOOLS.filter((name) => present.has(name));
}

export function hiddenToolsForPhase(
  toolNames: readonly string[],
  phase: Phase,
  sameModelBypass: boolean,
): readonly string[] {
  if (sameModelBypass) {
    return hiddenToolsForNonOrchestrator(toolNames);
  }
  if (phase === "executor") {
    const present = new Set(toolNames);
    return EXECUTOR_HIDDEN_TOOLS.filter((name) => present.has(name));
  }
  const hidden = new Set<string>(PLANNER_HIDDEN_TOOLS);
  return toolNames.filter((name) => hidden.has(name) || isMutatingToolName(name));
}

const MUTATING_COMMAND_PATTERNS: readonly RegExp[] = [
  /(?:^|[;&|]\s*)rm\s+/,
  /(?:^|[;&|]\s*)mv\s+/,
  /(?:^|[;&|]\s*)cp\s+/,
  /(?:^|[;&|]\s*)chmod\s+/,
  /(?:^|[;&|]\s*)chown\s+/,
  /(?:^|[;&|]\s*)mkdir\s+/,
  /(?:^|[;&|]\s*)touch\s+/,
  /(?:^|[;&|]\s*)tee\s+/,
  /(?:^|[;&|]\s*)sed\s+(?:-\S*i\S*|--in-place)/,
  /(?:^|[;&|]\s*)perl\s+(?:-\S*i\S*|--in-place)/,
  /(?:^|[;&|]\s*)patch\s+/,
  /(?:^|[;&|]\s*)ln\s+/,
  /(?:^|[;&|]\s*)install\s+/,
  /(?:^|[;&|]\s*)truncate\s+/,
  /(?:^|[;&|]\s*)dd\s+/,
  /(?:^|[;&|]\s*)python3?\s+-c\b/,
  /(?:^|[;&|]\s*)bun\s+-e\b/,
  /(?:^|[;&|]\s*)node\s+-e\b/,
  /(?:^|[;&|]\s*)git\s+(?:commit|push|reset|checkout|switch|restore|merge|rebase|add|rm|cherry-pick|revert|apply|stash\s+(?:push|pop|apply|drop|clear))\b/,
  /(?:^|[;&|]\s*)bun\s+(?:add|install|remove|rm|pm\s+pack)\b/,
  /(?:^|[;&|]\s*)uv\s+(?:pip\s+install|add|remove)\b/,
  /(?:^|[;&|]\s*)pacman\s+-S\b/,
  /(?:^|[;&|]\s*)yay\s+-S\b/,
];

function stripAllowedRedirections(command: string): string {
  const withoutQuotes = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "");
  return withoutQuotes.replace(/\d*>&\d+/g, "").replace(/&?>\s*\/dev\/null\b/g, "");
}

export function isMutatingShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  for (const pattern of MUTATING_COMMAND_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  const sanitized = stripAllowedRedirections(trimmed);
  return />/.test(sanitized);
}

const EDIT_ACTIONS = new Set(["edit", "write", "patch", "apply_patch", "opencode_api"]);

export function shouldDenyPermission(
  phase: Phase,
  action: string,
  resources: readonly string[],
  sameModelBypass: boolean,
): string | null {
  if (sameModelBypass || phase === "executor") return null;

  if (EDIT_ACTIONS.has(action) || isMutatingToolName(action)) {
    return "Orchestrator planner phase is read-only. Call exit_plan_mode with a concrete plan to switch to the executor before editing files.";
  }

  if (action === "shell") {
    for (const resource of resources) {
      if (isMutatingShellCommand(resource)) {
        return `Orchestrator planner phase is read-only and blocked mutating command "${resource}". Call exit_plan_mode with a concrete plan first.`;
      }
    }
  }

  return null;
}

export function buildPhaseSystemPrompt(state: SessionState, roles: ResolvedRoles): string | null {
  if (roles.sameModel) return null;

  const plannerRef = formatModelRef(roles.planner);
  const executorRef = formatModelRef(roles.executor);

  if (state.phase === "planner") {
    return [
      `[orchestrator: planner phase | planner=${plannerRef} | executor=${executorRef}]`,
      "You are the read-only Planner in a single-session planner/executor loop.",
      "- Pure questions, explanations, reviews, or status checks: answer directly without calling exit_plan_mode.",
      "- Implementation or file-editing tasks: inspect read-only, settle design choices, then call exit_plan_mode with a concrete plan (files, symbols, exact edits, verification commands, pitfalls, and explicit `Re-plan if:` triggers).",
      "- Keep planning proportional: trivial follow-ups hand off immediately with a 1-2 sentence plan.",
      "- Do not attempt to edit files or run mutating commands in this phase.",
    ].join("\n");
  }

  if (state.phase === "planner_review") {
    const reason = state.lastReviewReason ?? "progress or friction review";
    const lines = [
      `[orchestrator: plan review | planner=${plannerRef} | executor=${executorRef}]`,
      `[plan review] Control returned to the read-only Planner. Reason: ${reason}.`,
      "Audit what has happened in the transcript so far, decide whether to adjust the plan, ask the user, finish directly, or call exit_plan_mode with an updated plan to resume execution.",
    ];
    if (state.activePlan) {
      lines.push("", "Previous active plan:", state.activePlan);
    }
    return lines.join("\n");
  }

  const lines = [
    `[orchestrator: executor phase | planner=${plannerRef} | executor=${executorRef} | steps=${state.executorSteps}]`,
    "You are the Executor carrying out the active plan inside this shared session.",
    "- Execute the plan steps in order and run the specified verification.",
    "- Do not improvise past unsettled design decisions or edit unplanned files.",
    "- Call request_plan_review immediately if a verification fails twice, an assumption breaks, you need a design decision the plan omitted, or any `Re-plan if:` trigger appears.",
  ];
  if (state.activePlan) {
    lines.push("", "Active plan:", state.activePlan);
  }
  return lines.join("\n");
}
