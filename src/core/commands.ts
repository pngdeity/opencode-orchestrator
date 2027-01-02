import {
  formatModelRef,
  isRecord,
  resolveEffectiveConfig,
  resolveReviewIntervalSteps,
  resolveRoles,
  sameModelRef,
} from "./config.ts";
import {
  buildPhaseSystemPrompt,
  CONTROL_TOOL_SET,
  hiddenToolsForNonOrchestrator,
  hiddenToolsForPhase,
  type ToolReadOnlyMeta,
} from "./prompts.ts";
import {
  classifyToolOutcome,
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
  Phase,
  ResolvedRoles,
  SessionState,
} from "./types.ts";

export function selectModelForPhase(phase: Phase, roles: ResolvedRoles): ModelRef {
  return phase === "executor" ? roles.executor : roles.planner;
}

export function appendNoticeToContent(content: unknown, notice: string): unknown {
  if (typeof content === "string") {
    return content.length > 0 ? `${content}\n\n${notice}` : notice;
  }
  if (Array.isArray(content)) {
    return [...content, { type: "text", text: notice }];
  }
  return notice;
}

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

export type AvailableModelEntry = {
  providerID: string;
  id: string;
  modelID?: string;
  variants: readonly string[];
  status?: string;
};

export function extractAvailableModels(raw: unknown): AvailableModelEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.data)
      ? raw.data
      : isRecord(raw) && Array.isArray(raw.models)
        ? raw.models
        : [];
  const out: AvailableModelEntry[] = [];
  for (const item of list) {
    if (!isRecord(item) || item.enabled === false) continue;
    const providerID = typeof item.providerID === "string" ? item.providerID : "";
    const id = typeof item.id === "string" ? item.id : "";
    const modelID = typeof item.modelID === "string" ? item.modelID : undefined;
    const effectiveId = id || modelID || "";
    if (!providerID || !effectiveId) continue;
    const variants: string[] = [];
    if (Array.isArray(item.variants)) {
      for (const v of item.variants) {
        if (isRecord(v) && typeof v.id === "string" && v.id.length > 0) {
          variants.push(v.id);
        }
      }
    }
    const entry: AvailableModelEntry = { providerID, id: effectiveId, variants };
    if (modelID !== undefined && modelID.length > 0) entry.modelID = modelID;
    if (typeof item.status === "string" && item.status.length > 0) entry.status = item.status;
    out.push(entry);
  }
  return out;
}

export type ModelAvailability =
  | { available: true }
  | {
      available: false;
      reason: "model_unavailable" | "variant_unavailable";
      fallbackRef?: ModelRef;
      detail: string;
    };

export function checkModelAvailability(
  ref: ModelRef,
  catalog: readonly AvailableModelEntry[],
): ModelAvailability {
  if (catalog.length === 0) return { available: true };
  const entry = catalog.find(
    (m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id),
  );
  if (!entry) {
    return {
      available: false,
      reason: "model_unavailable",
      detail: `Model ${formatModelRef(ref)} is not available in the live catalog.`,
    };
  }
  if (ref.variant && entry.variants.length > 0 && !entry.variants.includes(ref.variant)) {
    return {
      available: false,
      reason: "variant_unavailable",
      fallbackRef: { providerID: ref.providerID, id: ref.id },
      detail: `Variant "${ref.variant}" is not available for ${ref.providerID}/${ref.id} (available: ${entry.variants.join(", ")}).`,
    };
  }
  return { available: true };
}

export function resolveAvailableModel(
  target: ModelRef,
  oppositeRole: ModelRef,
  catalog: readonly AvailableModelEntry[],
): { target: ModelRef; degraded: boolean; warning?: string } {
  const check = checkModelAvailability(target, catalog);
  if (check.available) {
    return { target, degraded: false };
  }
  if (check.reason === "variant_unavailable" && check.fallbackRef) {
    return {
      target: check.fallbackRef,
      degraded: true,
      warning: `[orchestrator] ${check.detail} Falling back to ${formatModelRef(check.fallbackRef)}.`,
    };
  }
  if (
    check.reason === "model_unavailable" &&
    !sameModelRef(target, oppositeRole) &&
    checkModelAvailability(oppositeRole, catalog).available
  ) {
    return {
      target: oppositeRole,
      degraded: true,
      warning: `[orchestrator] ${check.detail} Falling back to ${formatModelRef(oppositeRole)}.`,
    };
  }
  return {
    target,
    degraded: true,
    warning: `[orchestrator] ${check.detail}`,
  };
}

export function checkRolesAvailability(
  roles: ResolvedRoles,
  catalog: readonly AvailableModelEntry[],
): string[] {
  const warnings: string[] = [];
  const plannerCheck = checkModelAvailability(roles.planner, catalog);
  if (!plannerCheck.available) {
    warnings.push(`warning (planner): ${plannerCheck.detail}`);
  }
  if (!roles.sameModel) {
    const executorCheck = checkModelAvailability(roles.executor, catalog);
    if (!executorCheck.available) {
      warnings.push(`warning (executor): ${executorCheck.detail}`);
    }
  }
  return warnings;
}

export function buildStatusPayload(
  sessionID: string,
  config: OrchestratorConfig,
  roles: ResolvedRoles,
  state: SessionState,
  pendingSwitch = false,
): OrchestratorStatusPayload {
  const effective = resolveEffectiveConfig(config, state);
  const presets = Object.entries(config.presets).map(([name, entry]) => ({
    name,
    description: entry.description ?? "",
    planner: entry.planner,
    executor: entry.executor,
    ...(entry.reviewIntervalSteps !== undefined
      ? { reviewIntervalSteps: entry.reviewIntervalSteps }
      : {}),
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
    reviewIntervalSteps: resolveReviewIntervalSteps(effective),
    presets,
  };
  if (pendingSwitch) {
    payload.pendingSwitch = true;
  }
  if (state.sessionPreset !== undefined || state.sessionOverrides !== undefined) {
    payload.scopedToSession = true;
  }
  if (config.sessionCostWarnUsd !== undefined) {
    payload.sessionCostWarnUsd = config.sessionCostWarnUsd;
  }
  if (state.lastReviewReason !== undefined) {
    payload.lastReviewReason = state.lastReviewReason;
  }
  return payload;
}

export function formatStatusText(status: OrchestratorStatusPayload): string {
  const scopeLabel = status.scopedToSession ? " (session)" : "";
  const pendingLabel = status.pendingSwitch ? " (model switch pending next turn)" : "";
  const lines = [
    `Orchestrator (${status.preset}${scopeLabel}) — phase: ${status.phase}${pendingLabel}`,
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

export type CommandScope = "global" | "session";

export type ParsedCommand =
  | { kind: "status" }
  | { kind: "cost" }
  | { kind: "preset"; name?: string; scope?: CommandScope }
  | { kind: "planner"; ref?: string; scope?: CommandScope }
  | { kind: "executor"; ref?: string; scope?: CommandScope }
  | { kind: "reset"; scope?: CommandScope }
  | { kind: "usage" };

export function parseCommandArgs(rawText: string): ParsedCommand {
  const trimmed = rawText.trim();
  if (!trimmed) return { kind: "status" };
  const rawParts = trimmed.split(/\s+/);
  const isSessionScoped = rawParts.some((p) => p === "--session" || p === "-s");
  const parts = rawParts.filter((p) => p !== "--session" && p !== "-s");
  const scope: CommandScope = isSessionScoped ? "session" : "global";
  const sub = (parts[0] ?? "status").toLowerCase();
  const arg = parts[1];
  switch (sub) {
    case "status":
      return { kind: "status" };
    case "cost":
      return { kind: "cost" };
    case "preset":
      return arg !== undefined
        ? { kind: "preset", name: arg, ...(isSessionScoped ? { scope } : {}) }
        : { kind: "preset", ...(isSessionScoped ? { scope } : {}) };
    case "planner":
      return arg !== undefined
        ? { kind: "planner", ref: arg, ...(isSessionScoped ? { scope } : {}) }
        : { kind: "usage" };
    case "executor":
      return arg !== undefined
        ? { kind: "executor", ref: arg, ...(isSessionScoped ? { scope } : {}) }
        : { kind: "usage" };
    case "reset":
      return isSessionScoped ? { kind: "reset", scope } : { kind: "reset" };
    default:
      return { kind: "usage" };
  }
}

export function decodeRpcStatusInput(raw: unknown): { sessionID: string } {
  const rec = isRecord(raw) ? raw : {};
  return { sessionID: typeof rec.sessionID === "string" ? rec.sessionID : "" };
}

export function decodeRpcSetPresetInput(raw: unknown): {
  preset: string;
  sessionID?: string;
  scope?: CommandScope;
} {
  const rec = isRecord(raw) ? raw : {};
  const out: { preset: string; sessionID?: string; scope?: CommandScope } = {
    preset: typeof rec.preset === "string" ? rec.preset : "",
  };
  if (typeof rec.sessionID === "string") {
    out.sessionID = rec.sessionID;
  }
  if (rec.scope === "global" || rec.scope === "session") {
    out.scope = rec.scope;
  }
  return out;
}

export function decodeRpcSetRolesInput(raw: unknown): {
  planner?: string;
  executor?: string;
  clear?: boolean;
  sessionID?: string;
  scope?: CommandScope;
} {
  const rec = isRecord(raw) ? raw : {};
  const out: {
    planner?: string;
    executor?: string;
    clear?: boolean;
    sessionID?: string;
    scope?: CommandScope;
  } = {};
  if (typeof rec.planner === "string") out.planner = rec.planner;
  if (typeof rec.executor === "string") out.executor = rec.executor;
  if (typeof rec.clear === "boolean") out.clear = rec.clear;
  if (typeof rec.sessionID === "string") out.sessionID = rec.sessionID;
  if (rec.scope === "global" || rec.scope === "session") out.scope = rec.scope;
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
  const roles = resolveRoles(resolveEffectiveConfig(input.config, input.state));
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
  const roles = resolveRoles(resolveEffectiveConfig(input.config, input.state));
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
  const roles = resolveRoles(resolveEffectiveConfig(input.config, input.state));
  const { next, interruptedExecutor } = onUserPrompt(input.state, input.now);
  const decision: { nextState?: SessionState; switchTo?: ModelRef } = { nextState: next };
  if (!roles.sameModel && (interruptedExecutor || next.phase === "planner")) {
    decision.switchTo = roles.planner;
  }
  return decision;
}

export type ServerEventAction =
  | { kind: "agent_selected"; sessionID: string; agent: string }
  | { kind: "execution_started"; sessionID: string }
  | { kind: "execution_failed"; sessionID: string }
  | { kind: "execution_idle"; sessionID: string }
  | { kind: "turn_completed"; sessionID: string }
  | { kind: "ignore" };

export function classifyServerEvent(raw: unknown): ServerEventAction {
  if (!isRecord(raw) || !isRecord(raw.data)) return { kind: "ignore" };
  const sessionID = raw.data.sessionID;
  if (typeof sessionID !== "string" || sessionID.length === 0) return { kind: "ignore" };
  if (raw.type === "session.agent.selected" && typeof raw.data.agent === "string") {
    return { kind: "agent_selected", sessionID, agent: raw.data.agent };
  }
  if (raw.type === "session.execution.started") {
    return { kind: "execution_started", sessionID };
  }
  if (raw.type === "session.execution.failed") {
    return { kind: "execution_failed", sessionID };
  }
  if (raw.type === "session.execution.succeeded" || raw.type === "session.execution.interrupted") {
    return { kind: "turn_completed", sessionID };
  }
  if (raw.type === "session.status" && isRecord(raw.data.status)) {
    if (raw.data.status.type === "busy") {
      return { kind: "execution_started", sessionID };
    }
    if (raw.data.status.type === "idle") {
      return { kind: "execution_idle", sessionID };
    }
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
  const roles = resolveRoles(resolveEffectiveConfig(input.config, input.state));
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
  toolMeta?: ReadonlyMap<string, ToolReadOnlyMeta>;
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
  const roles = resolveRoles(resolveEffectiveConfig(input.config, input.state));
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
    hideTools: hiddenToolsForPhase(input.toolNames, stepped.phase, roles.sameModel, input.toolMeta),
    systemBlock: buildPhaseSystemPrompt(stepped, roles),
  };
  if (stepped !== input.state) {
    result.nextState = stepped;
  }
  return result;
}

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
  if (CONTROL_TOOL_SET.has(input.tool)) return {};
  const effective = resolveEffectiveConfig(input.config, input.state);
  const roles = resolveRoles(effective);
  if (roles.sameModel || input.state.phase !== "executor") return {};

  const outcomeKind = classifyToolOutcome(
    input.tool,
    input.status,
    input.resultText,
    input.exitCode,
  );
  const reviewIntervalSteps = resolveReviewIntervalSteps(effective);
  const outcome = onExecutorToolAfter(
    input.state,
    outcomeKind,
    {
      maxConsecutiveFailures: input.config.maxConsecutiveFailures,
      reviewIntervalSteps,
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
  if (outcome.wrapUpNudge) {
    return {
      nextState: outcome.next,
      notice: `[orchestrator] Review checkpoint due on the next step (${input.state.executorSteps}/${reviewIntervalSteps}). Finish this step cleanly or call request_plan_review with a concise status report (completed, verified, remaining) so the Planner can review in 1 step.`,
    };
  }
  return { nextState: outcome.next };
}
