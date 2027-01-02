import { formatModelRef, isRecord } from "./config.ts";
import type { Phase, ResolvedRoles, SessionState } from "./types.ts";

export const CONTROL_TOOLS = ["exit_plan_mode", "request_plan_review"] as const;
export const CONTROL_TOOL_SET: ReadonlySet<string> = new Set(CONTROL_TOOLS);

export const PLANNER_HIDDEN_TOOLS = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "request_plan_review",
] as const;

export const PLANNER_REVIEW_HIDDEN_TOOLS = ["compress"] as const;

export const EXECUTOR_HIDDEN_TOOLS = ["exit_plan_mode"] as const;

export type ToolReadOnlyMeta = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  permission?: string;
};

const MUTATING_MCP_TOOL_PATTERN =
  /(?:^|[._:/-])(?:replace_symbol_body|rename_symbol|insert_before_symbol|insert_after_symbol|safe_delete_symbol|replace_content|create_text_file|delete_lines|replace_lines|insert_at_line|write_memory|edit_memory|delete_memory)$/;

const NAMESPACED_SEP_PATTERN = /[.:/]|__/;
const NAMESPACED_MUTATING_VERB_PATTERN =
  /^(?:create|write|update|delete|remove|insert|replace|rename|edit|patch|append|put|post|drop|set|apply|send|publish|deploy|mutate|modify)[_-]/i;

const EDIT_ACTIONS = new Set(["edit", "write", "patch", "apply_patch", "opencode_api"]);

export function extractToolReadOnlyMeta(raw: unknown): ToolReadOnlyMeta {
  const out: ToolReadOnlyMeta = {};
  if (!isRecord(raw)) return out;
  const meta = isRecord(raw.metadata) ? raw.metadata : undefined;
  const opts = isRecord(raw.options) ? raw.options : undefined;
  const sources = [
    isRecord(raw.annotations) ? raw.annotations : undefined,
    meta && isRecord(meta.annotations) ? meta.annotations : undefined,
    opts && isRecord(opts.annotations) ? opts.annotations : undefined,
    meta,
  ];
  for (const src of sources) {
    if (!src) continue;
    if (out.readOnlyHint === undefined && typeof src.readOnlyHint === "boolean") {
      out.readOnlyHint = src.readOnlyHint;
    }
    if (out.destructiveHint === undefined && typeof src.destructiveHint === "boolean") {
      out.destructiveHint = src.destructiveHint;
    }
  }
  if (opts && typeof opts.permission === "string" && opts.permission.length > 0) {
    out.permission = opts.permission;
  }
  return out;
}

export function isMutatingToolName(name: string): boolean {
  return MUTATING_MCP_TOOL_PATTERN.test(name);
}

export function isMutatingTool(name: string, meta?: ToolReadOnlyMeta): boolean {
  if (meta?.destructiveHint === true) return true;
  if (meta?.readOnlyHint === true) return false;
  if (meta?.readOnlyHint === false) return true;
  if (meta?.permission !== undefined && EDIT_ACTIONS.has(meta.permission)) return true;
  if (isMutatingToolName(name)) return true;
  if (NAMESPACED_SEP_PATTERN.test(name)) {
    const leaf = name.split(/[.:/]|__/).pop() ?? name;
    if (NAMESPACED_MUTATING_VERB_PATTERN.test(leaf)) return true;
  }
  return false;
}

export function hiddenToolsForNonOrchestrator(toolNames: readonly string[]): readonly string[] {
  const present = new Set(toolNames);
  return CONTROL_TOOLS.filter((name) => present.has(name));
}

export function hiddenToolsForPhase(
  toolNames: readonly string[],
  phase: Phase,
  sameModelBypass: boolean,
  toolMeta?: ReadonlyMap<string, ToolReadOnlyMeta>,
): readonly string[] {
  if (sameModelBypass) {
    return hiddenToolsForNonOrchestrator(toolNames);
  }
  if (phase === "executor") {
    const present = new Set(toolNames);
    return EXECUTOR_HIDDEN_TOOLS.filter((name) => present.has(name));
  }
  const hidden = new Set<string>(PLANNER_HIDDEN_TOOLS);
  if (phase === "planner_review") {
    for (const name of PLANNER_REVIEW_HIDDEN_TOOLS) hidden.add(name);
  }
  return toolNames.filter((name) => hidden.has(name) || isMutatingTool(name, toolMeta?.get(name)));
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
  /(?:^|[;&|]\s*)git\s+(?:commit|push|reset|checkout|switch|restore|merge|rebase|add|rm|init|clean|cherry-pick|revert|apply|stash\s+(?:push|pop|apply|drop|clear))\b/,
  /(?:^|[;&|]\s*)git\s+branch\s+(?:-[dDmM]\b|--delete\b)/,
  /(?:^|[;&|]\s*)git\s+tag\s+(?:-[dasf]\b|--delete\b)/,
  /(?:^|[;&|]\s*)copier\s+(?:copy|update|recopy)\b/,
  /(?:^|[;&|]\s*)curl\s+(?:[^;&|]*\s)?(?:-[oO]\b|--output\b|--remote-name\b)/,
  /(?:^|[;&|]\s*)wget\s+(?![^;&|]*(?:-O\s*-|-qO-|--spider\b))/,
  /(?:^|[;&|]\s*)bun\s+(?:add|install|remove|rm|pm\s+pack)\b/,
  /(?:^|[;&|]\s*)uv\s+(?:pip\s+install|add|remove)\b/,
  /(?:^|[;&|]\s*)pacman\s+-S\b/,
  /(?:^|[;&|]\s*)yay\s+-S\b/,
];

function stripAllowedRedirections(command: string): string {
  const withoutQuotes = command.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "");
  return withoutQuotes.replace(/\d*>&\d+/g, "").replace(/&?>\s*\/dev\/null\b/g, "");
}

const INLINE_SCRIPT_PATTERN = /(?:^|[;&|]\s*)(?:python3?\s+-c|bun\s+-e|node\s+-e)\b/;

const INLINE_MUTATION_PATTERN =
  /\b(?:open\s*\([^)]*(?:["'][wax+]|mode\s*=\s*["'][wax+])|writeFile|writeFileSync|appendFile|Bun\.write|unlink|rmdir|mkdir|rename|remove|chmod|chown|shutil|subprocess|os\.system|execSync|spawn|fs\.|write_text|write_bytes|Path\([^)]*\)\.(?:write_|unlink|mkdir|rename))/i;

export function hasMutatingInlineScript(command: string): boolean {
  return INLINE_SCRIPT_PATTERN.test(command) && INLINE_MUTATION_PATTERN.test(command);
}

const LEADING_WRAPPER_PATTERN =
  /(^|[;&|]\s*)(?:(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S*)\s+)*)|(?:timeout\s+(?:-\S+\s+)*\S+\s+)|(?:nice\s+(?:-n\s*\S+\s+)?)|(?:nohup\s+)|(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S*)\s+))/;

function stripLeadingWrappers(command: string): string {
  let current = command;
  for (let i = 0; i < 6; i++) {
    const next = current.replace(LEADING_WRAPPER_PATTERN, "$1");
    if (next === current) break;
    current = next;
  }
  return current;
}

export function isMutatingShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  const unwrapped = stripLeadingWrappers(trimmed);

  for (const pattern of MUTATING_COMMAND_PATTERNS) {
    if (pattern.test(unwrapped)) return true;
  }

  if (hasMutatingInlineScript(unwrapped)) return true;

  const sanitized = stripAllowedRedirections(trimmed);
  return />/.test(sanitized);
}

export function shouldDenyPermission(
  phase: Phase,
  action: string,
  resources: readonly string[],
  sameModelBypass: boolean,
  toolMeta?: ToolReadOnlyMeta,
): string | null {
  if (sameModelBypass || phase === "executor") return null;

  if (EDIT_ACTIONS.has(action) || isMutatingTool(action, toolMeta)) {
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
      "- Settled follow-ups (applying a change already proposed in this conversation, rerunning a command, or fixing a typo): skip investigation and call exit_plan_mode immediately with a 1-2 sentence plan.",
      "- Implementation or file-editing tasks: inspect read-only and settle design choices proportionally (1-2 steps for small edits; aim for ~5-8 steps for new builds). Batch independent read/glob/grep calls in parallel and stop exploring once the target files and interfaces are understood. Do not inspect `node_modules/` or `*.d.ts` type libraries speculatively unless an actual compiler error requires it. Avoid reading template/boilerplate files exhaustively or re-reading files already inspected; delegate broad codebase, template, or external-doc surveys (>3 files or unfamiliar modules) to explore subagents so the main session transcript stays compact.",
      "- File-editing tools (`edit`, `write`, `patch`) are intentionally hidden during planning and unlock automatically for the Executor after `exit_plan_mode`. Do not search for editing tools or invoke separate planning skills.",
      "- Call exit_plan_mode with a concrete plan (files, symbols, exact edits, verification commands, pitfalls, settled external API constraints/quirks so the Executor does not re-fetch docs, and explicit `Re-plan if:` triggers).",
      "- Do not call compress right before exit_plan_mode; leave routine context compression to the Executor.",
      "- Do not attempt to edit files or run mutating commands in this phase.",
    ].join("\n");
  }

  if (state.phase === "planner_review") {
    const reason = state.lastReviewReason ?? "progress or friction review";
    return [
      `[orchestrator: plan review | planner=${plannerRef} | executor=${executorRef}]`,
      `[plan review] Control returned to the read-only Planner. Reason: ${reason}.`,
      "- Keep routine reviews lean (1-3 steps): inspect git diff/status and recent verification output; avoid re-reading already-verified files or fetching external docs unless a specific failure or bug requires it.",
      "- Audit the transcript since the most recent exit_plan_mode handoff, then finish directly, ask the user, or call exit_plan_mode with a concise updated delta plan to resume execution.",
    ].join("\n");
  }

  return [
    `[orchestrator: executor phase | planner=${plannerRef} | executor=${executorRef}]`,
    "You are the Executor carrying out the active plan inside this shared session.",
    "- Follow the active plan from the most recent exit_plan_mode handoff in this conversation.",
    "- Execute the plan steps in order and run the specified verification.",
    "- Do not browse `node_modules/` or `*.d.ts` type libraries speculatively unless a compiler error points to a specific symbol.",
    "- Run verification commands directly without swallowing nonzero exit codes (avoid `; echo ...` wrappers) so failures are detected cleanly.",
    "- Do not improvise past unsettled design decisions or edit unplanned files.",
    "- Call request_plan_review immediately if a verification fails twice, an assumption breaks, you need a design decision the plan omitted, or any `Re-plan if:` trigger appears.",
  ].join("\n");
}

export function buildCompactionPlanPrompt(
  state: SessionState,
  roles: ResolvedRoles,
): string | null {
  if (roles.sameModel || state.phase === "planner" || !state.activePlan) {
    return null;
  }
  return [
    "[orchestrator: preserve active plan across compaction]",
    "The session is currently executing or reviewing an active orchestrator plan.",
    "Preserve the active plan steps, file targets, verification commands, and remaining work faithfully in the compacted summary so the Executor can continue without drifting:",
    "",
    state.activePlan,
  ].join("\n");
}
