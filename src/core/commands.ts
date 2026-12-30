import { formatModelRef, isRecord, resolveRoles } from "./config.ts";
import {
  buildPhaseSystemPrompt,
  hiddenToolsForNonOrchestrator,
  hiddenToolsForPhase,
} from "./prompts.ts";
import {
  classifyToolFailure,
  onExecutorContextStep,
  onExecutorToolAfter,
  onExitPlanMode,
  onRequestPlanReview,
  onTurnCompleted,
  onUserPrompt,
} from "./state.ts";
import type {
  ModelRef,
  OrchestratorConfig,
  OrchestratorStatusPayload,
  ResolvedRoles,
  SessionState,
} from "./types.ts";

export function toModelPayload(ref: ModelRef): {
  providerID: string;
  id: string;
  variant?: string;
} {
  if (ref.variant !== undefined) {
    return { providerID: ref.providerID, id: ref.id, variant: ref.variant };
  }
  return { providerID: ref.providerID, id: ref.id };
}

export function extractPromptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  if (isRecord(prompt) && typeof prompt.text === "string") {
    return prompt.text;
  }
  return "";
}

export function extractExitCode(status: unknown, result: unknown): number | undefined {
  if (status !== "completed" || !isRecord(result)) return undefined;
  const readExit = (obj: unknown): number | undefined => {
    if (!isRecord(obj)) return undefined;
    if (typeof obj.exit === "number" && Number.isFinite(obj.exit)) return obj.exit;
    if (typeof obj.exitCode === "number" && Number.isFinite(obj.exitCode)) return obj.exitCode;
    return undefined;
  };
  const meta = isRecord(result.metadata) ? result.metadata : undefined;
  return readExit(meta) ?? readExit(meta?.metadata) ?? readExit(result.output);
}

export function extractResultText(status: unknown, result: unknown): string {
  if (status !== "completed" || !isRecord(result)) return "";
  const content = result.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isRecord(part) && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function buildStatusPayload(
  sessionID: string,
  config: OrchestratorConfig,
  roles: ResolvedRoles,
  state: SessionState,
): OrchestratorStatusPayload {
  const presets = Object.entries(config.presets).map(([name, entry]) => ({
    name,
    description: entry.description ?? "",
    planner: entry.planner,
    executor: entry.executor,
  }));
  const payload: OrchestratorStatusPayload = {
    sessionID,
    agent: config.agent,
    preset: roles.preset,
    planner: formatModelRef(roles.planner),
    executor: formatModelRef(roles.executor),
    sameModel: roles.sameModel,
    phase: state.phase,
    executorSteps: state.executorSteps,
    consecutiveFailures: state.consecutiveFailures,
    handoffCount: state.handoffCount,
    maxConsecutiveFailures: config.maxConsecutiveFailures,
    reviewIntervalSteps: config.reviewIntervalSteps,
    presets,
  };
  if (state.lastReviewReason !== undefined) {
    payload.lastReviewReason = state.lastReviewReason;
  }
  return payload;
}

export function formatStatusText(status: OrchestratorStatusPayload): string {
  const lines = [
    `Orchestrator (${status.preset}) — phase: ${status.phase}`,
    `  planner:  ${status.planner}`,
    `  executor: ${status.executor}${status.sameModel ? " (same-model bypass)" : ""}`,
    `  steps: ${status.executorSteps}/${status.reviewIntervalSteps} | failures: ${status.consecutiveFailures}/${status.maxConsecutiveFailures} | handoffs: ${status.handoffCount}`,
  ];
  if (status.lastReviewReason) {
    lines.push(`  last review reason: ${status.lastReviewReason}`);
  }
  lines.push("  presets:");
  for (const preset of status.presets) {
    const marker = preset.name === status.preset ? "*" : " ";
    const desc = preset.description ? ` — ${preset.description}` : "";
    lines.push(`  ${marker} ${preset.name}: ${preset.planner} -> ${preset.executor}${desc}`);
  }
  return lines.join("\n");
}

export type ParsedCommand =
  | { kind: "status" }
  | { kind: "preset"; name?: string }
  | { kind: "planner"; ref?: string }
  | { kind: "executor"; ref?: string }
  | { kind: "reset" }
  | { kind: "usage" };

export function parseCommandArgs(rawText: string): ParsedCommand {
  const trimmed = rawText.trim();
  if (!trimmed) return { kind: "status" };
  const parts = trimmed.split(/\s+/);
  const sub = (parts[0] ?? "status").toLowerCase();
  const arg = parts[1];
  switch (sub) {
    case "status":
      return { kind: "status" };
    case "preset":
      return arg !== undefined ? { kind: "preset", name: arg } : { kind: "preset" };
    case "planner":
      return arg !== undefined ? { kind: "planner", ref: arg } : { kind: "usage" };
    case "executor":
      return arg !== undefined ? { kind: "executor", ref: arg } : { kind: "usage" };
    case "reset":
      return { kind: "reset" };
    default:
      return { kind: "usage" };
  }
}

export function decodeRpcStatusInput(raw: unknown): { sessionID: string } {
  const rec = isRecord(raw) ? raw : {};
  return { sessionID: typeof rec.sessionID === "string" ? rec.sessionID : "" };
}

export function decodeRpcSetPresetInput(raw: unknown): { preset: string; sessionID?: string } {
  const rec = isRecord(raw) ? raw : {};
  const out: { preset: string; sessionID?: string } = {
    preset: typeof rec.preset === "string" ? rec.preset : "",
  };
  if (typeof rec.sessionID === "string") {
    out.sessionID = rec.sessionID;
  }
  return out;
}

export function decodeRpcSetRolesInput(raw: unknown): {
  planner?: string;
  executor?: string;
  clear?: boolean;
  sessionID?: string;
} {
  const rec = isRecord(raw) ? raw : {};
  const out: { planner?: string; executor?: string; clear?: boolean; sessionID?: string } = {};
  if (typeof rec.planner === "string") out.planner = rec.planner;
  if (typeof rec.executor === "string") out.executor = rec.executor;
  if (typeof rec.clear === "boolean") out.clear = rec.clear;
  if (typeof rec.sessionID === "string") out.sessionID = rec.sessionID;
  return out;
}

export type TransitionDecision = {
  reply: string;
  nextState?: SessionState;
  switchTo?: ModelRef;
};

export function decideExitPlanMode(input: {
  rawInput: unknown;
  isOrchestrator: boolean;
  config: OrchestratorConfig;
  state: SessionState;
  now: number;
}): TransitionDecision {
  if (!input.isOrchestrator) {
    return { reply: `exit_plan_mode is only active for the "${input.config.agent}" agent.` };
  }
  const plan =
    isRecord(input.rawInput) && typeof input.rawInput.plan === "string"
      ? input.rawInput.plan.trim()
      : "";
  if (!plan) {
    return { reply: "exit_plan_mode requires a non-empty plan string." };
  }
  const roles = resolveRoles(input.config);
  const nextState = onExitPlanMode(input.state, plan, input.now);
  const decision: TransitionDecision = {
    reply: `Handed off to executor (${formatModelRef(roles.executor)}). Carry out the plan below and verify as specified.\n\n${plan}`,
    nextState,
  };
  if (!roles.sameModel) {
    decision.switchTo = roles.executor;
  }
  return decision;
}

export function decideRequestPlanReview(input: {
  rawInput: unknown;
  isOrchestrator: boolean;
  config: OrchestratorConfig;
  state: SessionState;
  now: number;
}): TransitionDecision {
  if (!input.isOrchestrator) {
    return { reply: `request_plan_review is only active for the "${input.config.agent}" agent.` };
  }
  const rec = isRecord(input.rawInput) ? input.rawInput : {};
  const reason =
    typeof rec.reason === "string" && rec.reason.trim()
      ? rec.reason.trim()
      : "executor requested review";
  const report = typeof rec.report === "string" ? rec.report.trim() : "";
  const roles = resolveRoles(input.config);
  const nextState = onRequestPlanReview(input.state, reason, input.now);
  const decision: TransitionDecision = {
    reply: `[plan review] Returned to planner (${formatModelRef(roles.planner)}). Reason: ${reason}${report ? `\n\nStatus report:\n${report}` : ""}`,
    nextState,
  };
  if (!roles.sameModel) {
    decision.switchTo = roles.planner;
  }
  return decision;
}

export function decidePromptHook(input: {
  isOrchestrator: boolean;
  config: OrchestratorConfig;
  state: SessionState;
  now: number;
}): { nextState?: SessionState; switchTo?: ModelRef } {
  if (!input.isOrchestrator) return {};
  const roles = resolveRoles(input.config);
  const { next, interruptedExecutor } = onUserPrompt(input.state, input.now);
  const decision: { nextState?: SessionState; switchTo?: ModelRef } = { nextState: next };
  if (!roles.sameModel && (interruptedExecutor || next.phase === "planner")) {
    decision.switchTo = roles.planner;
  }
  return decision;
}

export type ServerEventAction =
  | { kind: "agent_selected"; sessionID: string; agent: string }
  | { kind: "turn_completed"; sessionID: string }
  | { kind: "ignore" };

export function classifyServerEvent(raw: unknown): ServerEventAction {
  if (!isRecord(raw) || !isRecord(raw.data)) return { kind: "ignore" };
  const sessionID = raw.data.sessionID;
  if (typeof sessionID !== "string" || sessionID.length === 0) return { kind: "ignore" };
  if (raw.type === "session.agent.selected" && typeof raw.data.agent === "string") {
    return { kind: "agent_selected", sessionID, agent: raw.data.agent };
  }
  if (
    raw.type === "session.execution.succeeded" ||
    raw.type === "session.execution.failed" ||
    raw.type === "session.execution.interrupted"
  ) {
    return { kind: "turn_completed", sessionID };
  }
  return { kind: "ignore" };
}

export function decideTurnCompleted(input: {
  isOrchestrator: boolean;
  config: OrchestratorConfig;
  state: SessionState;
  now: number;
}): { nextState?: SessionState; switchTo?: ModelRef } {
  if (!input.isOrchestrator || input.state.phase !== "executor") return {};
  const nextState = onTurnCompleted(input.state, input.now);
  const roles = resolveRoles(input.config);
  if (roles.sameModel) {
    return { nextState };
  }
  return { nextState, switchTo: roles.planner };
}

export function decideContextHook(input: {
  agent: string;
  config: OrchestratorConfig;
  state: SessionState;
  toolNames: readonly string[];
  now: number;
}): {
  active: boolean;
  nextState?: SessionState;
  hideTools: readonly string[];
  systemBlock: string | null;
} {
  if (input.agent !== input.config.agent) {
    return {
      active: false,
      hideTools: hiddenToolsForNonOrchestrator(input.toolNames),
      systemBlock: null,
    };
  }
  const roles = resolveRoles(input.config);
  const stepped =
    input.state.phase === "executor" && !roles.sameModel
      ? onExecutorContextStep(input.state, input.now)
      : input.state;
  const result: {
    active: boolean;
    nextState?: SessionState;
    hideTools: readonly string[];
    systemBlock: string | null;
  } = {
    active: true,
    hideTools: hiddenToolsForPhase(input.toolNames, stepped.phase, roles.sameModel),
    systemBlock: buildPhaseSystemPrompt(stepped, roles),
  };
  if (stepped !== input.state) {
    result.nextState = stepped;
  }
  return result;
}

const CONTROL_TOOL_NAMES = new Set(["exit_plan_mode", "request_plan_review"]);

export function decideToolAfterHook(input: {
  agent: string;
  tool: string;
  status: "completed" | "error";
  resultText: string;
  exitCode?: number | undefined;
  config: OrchestratorConfig;
  state: SessionState;
  now: number;
}): { nextState?: SessionState; switchTo?: ModelRef; notice?: string } {
  if (input.agent !== input.config.agent) return {};
  if (CONTROL_TOOL_NAMES.has(input.tool)) return {};
  const roles = resolveRoles(input.config);
  if (roles.sameModel || input.state.phase !== "executor") return {};

  const failed = classifyToolFailure(input.tool, input.status, input.resultText, input.exitCode);
  const outcome = onExecutorToolAfter(
    input.state,
    failed,
    {
      maxConsecutiveFailures: input.config.maxConsecutiveFailures,
      reviewIntervalSteps: input.config.reviewIntervalSteps,
    },
    input.now,
  );
  if (outcome.escalate) {
    return {
      nextState: outcome.next,
      switchTo: roles.planner,
      notice: `[plan review] Automatic escalation to planner (${formatModelRef(roles.planner)}): ${outcome.reason}.`,
    };
  }
  return { nextState: outcome.next };
}
