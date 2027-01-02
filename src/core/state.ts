import { isRecord } from "./config.ts";
import { CONTROL_TOOL_SET, isMutatingTool } from "./prompts.ts";
import type { ConfigPatch, RoleOverrides, SessionState } from "./types.ts";

export const STATE_KEY_PREFIX = "orchestrator:state:";

export function stateStorageKey(sessionID: string): string {
  return `${STATE_KEY_PREFIX}${sessionID}`;
}

export type FailureLimits = {
  maxConsecutiveFailures: number;
  reviewIntervalSteps: number;
};

export function keysToEvict(
  existingKeys: readonly string[],
  incomingKey: string,
  maxSize: number,
): string[] {
  const remaining = existingKeys.filter((k) => k !== incomingKey);
  const overflow = remaining.length + 1 - Math.max(1, maxSize);
  return overflow > 0 ? remaining.slice(0, overflow) : [];
}

export function initialState(now: number): SessionState {
  return {
    phase: "planner",
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: 0,
    lastUpdated: now,
  };
}

export function parseStoredState(raw: unknown): SessionState | null {
  if (!isRecord(raw)) return null;
  const phase = raw.phase;
  if (phase !== "planner" && phase !== "executor" && phase !== "planner_review") return null;
  if (typeof raw.executorSteps !== "number") return null;
  if (typeof raw.consecutiveFailures !== "number") return null;
  if (typeof raw.handoffCount !== "number") return null;
  if (typeof raw.lastUpdated !== "number") return null;
  const state: SessionState = {
    phase,
    executorSteps: raw.executorSteps,
    consecutiveFailures: raw.consecutiveFailures,
    handoffCount: raw.handoffCount,
    lastUpdated: raw.lastUpdated,
  };
  if (typeof raw.activePlan === "string") state.activePlan = raw.activePlan;
  if (typeof raw.lastReviewReason === "string") state.lastReviewReason = raw.lastReviewReason;
  if (
    typeof raw.benignFailures === "number" &&
    Number.isFinite(raw.benignFailures) &&
    raw.benignFailures > 0
  ) {
    state.benignFailures = Math.floor(raw.benignFailures);
  }
  if (raw.lastFailureSource === "shell" || raw.lastFailureSource === "tool") {
    state.lastFailureSource = raw.lastFailureSource;
  }
  if (
    typeof raw.handoffFailures === "number" &&
    Number.isFinite(raw.handoffFailures) &&
    raw.handoffFailures > 0
  ) {
    state.handoffFailures = Math.floor(raw.handoffFailures);
  }
  if (typeof raw.lastWrapUpStep === "number" && Number.isFinite(raw.lastWrapUpStep)) {
    state.lastWrapUpStep = raw.lastWrapUpStep;
  }
  if (typeof raw.sessionPreset === "string" && raw.sessionPreset.length > 0) {
    state.sessionPreset = raw.sessionPreset;
  }
  const overrides: RoleOverrides = {};
  if (typeof raw.sessionOverridePlanner === "string" && raw.sessionOverridePlanner.length > 0) {
    overrides.planner = raw.sessionOverridePlanner;
  }
  if (typeof raw.sessionOverrideExecutor === "string" && raw.sessionOverrideExecutor.length > 0) {
    overrides.executor = raw.sessionOverrideExecutor;
  }
  if (overrides.planner !== undefined || overrides.executor !== undefined) {
    state.sessionOverrides = overrides;
  }
  return state;
}

export function serializeState(state: SessionState): Record<string, string | number> {
  const out: Record<string, string | number> = {
    phase: state.phase,
    executorSteps: state.executorSteps,
    consecutiveFailures: state.consecutiveFailures,
    handoffCount: state.handoffCount,
    lastUpdated: state.lastUpdated,
  };
  if (state.activePlan !== undefined) out.activePlan = state.activePlan;
  if (state.lastReviewReason !== undefined) out.lastReviewReason = state.lastReviewReason;
  if (state.benignFailures !== undefined && state.benignFailures > 0) {
    out.benignFailures = state.benignFailures;
  }
  if (state.lastFailureSource !== undefined) {
    out.lastFailureSource = state.lastFailureSource;
  }
  if (state.handoffFailures !== undefined && state.handoffFailures > 0) {
    out.handoffFailures = state.handoffFailures;
  }
  if (state.lastWrapUpStep !== undefined) out.lastWrapUpStep = state.lastWrapUpStep;
  if (state.sessionPreset !== undefined) out.sessionPreset = state.sessionPreset;
  if (state.sessionOverrides?.planner !== undefined) {
    out.sessionOverridePlanner = state.sessionOverrides.planner;
  }
  if (state.sessionOverrides?.executor !== undefined) {
    out.sessionOverrideExecutor = state.sessionOverrides.executor;
  }
  return out;
}

function withPreservedScope(source: SessionState, target: SessionState): SessionState {
  if (source.sessionPreset !== undefined) {
    target.sessionPreset = source.sessionPreset;
  }
  if (source.sessionOverrides !== undefined) {
    target.sessionOverrides = { ...source.sessionOverrides };
  }
  return target;
}

export function withSessionScope(
  state: SessionState,
  patch: ConfigPatch,
  now: number,
): SessionState {
  const next: SessionState = { ...state, lastUpdated: now };
  if (patch.activePreset !== undefined) {
    next.sessionPreset = patch.activePreset;
  }
  if (patch.overrides === null) {
    delete next.sessionOverrides;
  } else if (patch.overrides !== undefined) {
    const merged: RoleOverrides = { ...state.sessionOverrides };
    if (patch.overrides.planner !== undefined) merged.planner = patch.overrides.planner;
    if (patch.overrides.executor !== undefined) merged.executor = patch.overrides.executor;
    if (merged.planner !== undefined || merged.executor !== undefined) {
      next.sessionOverrides = merged;
    }
  }
  return next;
}

export function clearSessionScope(state: SessionState, now: number): SessionState {
  const next: SessionState = { ...state, lastUpdated: now };
  delete next.sessionPreset;
  delete next.sessionOverrides;
  return next;
}

export function onUserPrompt(
  state: SessionState,
  now: number,
): { next: SessionState; interruptedExecutor: boolean } {
  if (state.phase === "executor") {
    const next: SessionState = {
      phase: "planner_review",
      executorSteps: state.executorSteps,
      consecutiveFailures: 0,
      handoffCount: state.handoffCount,
      lastReviewReason: "mid-turn user message",
      lastUpdated: now,
    };
    if (state.activePlan !== undefined) {
      next.activePlan = state.activePlan;
    }
    return { next: withPreservedScope(state, next), interruptedExecutor: true };
  }

  return {
    next: withPreservedScope(state, {
      phase: "planner",
      executorSteps: 0,
      consecutiveFailures: 0,
      handoffCount: state.handoffCount,
      lastUpdated: now,
    }),
    interruptedExecutor: false,
  };
}

export function onExitPlanMode(state: SessionState, plan: string, now: number): SessionState {
  return withPreservedScope(state, {
    phase: "executor",
    activePlan: plan,
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: state.handoffCount + 1,
    lastUpdated: now,
  });
}

export function onRequestPlanReview(
  state: SessionState,
  reason: string,
  now: number,
): SessionState {
  const next: SessionState = {
    phase: "planner_review",
    executorSteps: state.executorSteps,
    consecutiveFailures: 0,
    handoffCount: state.handoffCount,
    lastReviewReason: reason,
    lastUpdated: now,
  };
  if (state.activePlan !== undefined) {
    next.activePlan = state.activePlan;
  }
  return withPreservedScope(state, next);
}

export function onTurnCompleted(state: SessionState, now: number): SessionState {
  if (state.phase !== "executor") return state;
  return withPreservedScope(state, {
    phase: "planner",
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: state.handoffCount,
    lastUpdated: now,
  });
}

export function onExecutorContextStep(state: SessionState, now: number): SessionState {
  if (state.phase !== "executor") return state;
  return {
    ...state,
    executorSteps: state.executorSteps + 1,
    lastUpdated: now,
  };
}

export type ToolFailureKind = "none" | "benign" | "substantive";
export type ToolOutcome =
  "shell_ok" | "edit_ok" | "probe_ok" | "benign_err" | "tool_err" | "shell_err";

const SHELL_TOOLS = new Set(["shell", "bash"]);
const READ_ONLY_PROBE_TOOLS = new Set([
  "read",
  "grep",
  "rg",
  "glob",
  "find",
  "ls",
  "list",
  "search",
  "websearch",
  "webfetch",
  "fetch",
  "get_file",
  "list_dir",
]);
const READ_ONLY_PROBE_PATTERN =
  /(?:^|[._:/-])(?:get|list|find|search|read|query|resolve|inspect|describe|show|check|fetch)(?:[_-]|$)/i;
const NONZERO_EXIT_PATTERN =
  /(?:exited with code|exit code:|exit status|command exited with code)\s*[1-9]\d*/i;

export function classifyToolOutcome(
  toolName: string,
  status: "completed" | "error",
  resultContent?: string,
  exitCode?: number,
): ToolOutcome {
  if (CONTROL_TOOL_SET.has(toolName)) return "probe_ok";
  if (SHELL_TOOLS.has(toolName)) {
    if (status === "error") return "shell_err";
    if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
      return exitCode !== 0 ? "shell_err" : "shell_ok";
    }
    if (typeof resultContent === "string") {
      return NONZERO_EXIT_PATTERN.test(resultContent) ? "shell_err" : "shell_ok";
    }
    return "shell_ok";
  }
  const isProbe =
    !isMutatingTool(toolName) &&
    (READ_ONLY_PROBE_TOOLS.has(toolName) || READ_ONLY_PROBE_PATTERN.test(toolName));
  if (isProbe) {
    return status === "error" ? "benign_err" : "probe_ok";
  }
  return status === "error" ? "tool_err" : "edit_ok";
}

export function classifyToolFailureKind(
  toolName: string,
  status: "completed" | "error",
  resultContent?: string,
  exitCode?: number,
): ToolFailureKind {
  const outcome = classifyToolOutcome(toolName, status, resultContent, exitCode);
  if (outcome === "shell_err" || outcome === "tool_err") return "substantive";
  if (outcome === "benign_err") return "benign";
  return "none";
}

export function classifyToolFailure(
  toolName: string,
  status: "completed" | "error",
  resultContent?: string,
  exitCode?: number,
): boolean {
  return classifyToolFailureKind(toolName, status, resultContent, exitCode) === "substantive";
}

function normalizeToolOutcome(input: boolean | ToolFailureKind | ToolOutcome): ToolOutcome {
  if (typeof input === "boolean") return input ? "tool_err" : "shell_ok";
  switch (input) {
    case "substantive":
      return "tool_err";
    case "none":
      return "shell_ok";
    case "benign":
      return "benign_err";
    default:
      return input;
  }
}

export function onExecutorToolAfter(
  state: SessionState,
  failure: boolean | ToolFailureKind | ToolOutcome,
  limits: FailureLimits,
  now: number,
): { next: SessionState; escalate: boolean; reason?: string; wrapUpNudge?: boolean } {
  if (state.phase !== "executor") {
    return { next: state, escalate: false };
  }

  const outcome = normalizeToolOutcome(failure);
  const thrashLimit = Math.max(4, limits.maxConsecutiveFailures * 2);

  let consecutiveFailures = state.consecutiveFailures;
  let benignFailures = state.benignFailures ?? 0;
  let lastFailureSource: "shell" | "tool" | undefined = state.lastFailureSource;
  let handoffFailures = state.handoffFailures ?? 0;

  switch (outcome) {
    case "shell_ok":
      consecutiveFailures = 0;
      benignFailures = 0;
      lastFailureSource = undefined;
      break;
    case "probe_ok":
      benignFailures = 0;
      break;
    case "edit_ok":
      benignFailures = 0;
      if (state.lastFailureSource !== "shell") {
        consecutiveFailures = 0;
        lastFailureSource = undefined;
      }
      break;
    case "shell_err":
    case "tool_err":
      consecutiveFailures += 1;
      handoffFailures += 1;
      benignFailures = 0;
      lastFailureSource = outcome === "shell_err" ? "shell" : "tool";
      break;
    case "benign_err":
      benignFailures += 1;
      break;
  }

  const isError = outcome === "shell_err" || outcome === "tool_err" || outcome === "benign_err";
  if (
    (outcome === "shell_err" || outcome === "tool_err") &&
    consecutiveFailures >= limits.maxConsecutiveFailures
  ) {
    const reason = `${consecutiveFailures} consecutive tool/verification failures`;
    const next: SessionState = {
      phase: "planner_review",
      executorSteps: state.executorSteps,
      consecutiveFailures,
      handoffCount: state.handoffCount,
      lastReviewReason: reason,
      lastUpdated: now,
    };
    if (state.activePlan !== undefined) {
      next.activePlan = state.activePlan;
    }
    return { next: withPreservedScope(state, next), escalate: true, reason };
  }

  if ((outcome === "shell_err" || outcome === "tool_err") && handoffFailures >= thrashLimit) {
    const reason = `${handoffFailures} total tool/verification failures in this handoff`;
    const next: SessionState = {
      phase: "planner_review",
      executorSteps: state.executorSteps,
      consecutiveFailures,
      handoffCount: state.handoffCount,
      lastReviewReason: reason,
      lastUpdated: now,
    };
    if (state.activePlan !== undefined) {
      next.activePlan = state.activePlan;
    }
    return { next: withPreservedScope(state, next), escalate: true, reason };
  }

  if (outcome === "benign_err" && benignFailures >= thrashLimit) {
    const reason = `${benignFailures} consecutive read/search tool errors`;
    const next: SessionState = {
      phase: "planner_review",
      executorSteps: state.executorSteps,
      consecutiveFailures,
      handoffCount: state.handoffCount,
      lastReviewReason: reason,
      lastUpdated: now,
    };
    if (state.activePlan !== undefined) {
      next.activePlan = state.activePlan;
    }
    return { next: withPreservedScope(state, next), escalate: true, reason };
  }

  if (limits.reviewIntervalSteps > 0 && state.executorSteps >= limits.reviewIntervalSteps) {
    const reason = `scheduled plan review after ${state.executorSteps} executor steps`;
    const next: SessionState = {
      phase: "planner_review",
      executorSteps: 0,
      consecutiveFailures,
      handoffCount: state.handoffCount,
      lastReviewReason: reason,
      lastUpdated: now,
    };
    if (state.activePlan !== undefined) {
      next.activePlan = state.activePlan;
    }
    return { next: withPreservedScope(state, next), escalate: true, reason };
  }

  if (
    limits.reviewIntervalSteps >= 2 &&
    !isError &&
    state.executorSteps === limits.reviewIntervalSteps - 1 &&
    state.lastWrapUpStep !== state.executorSteps
  ) {
    const next: SessionState = {
      ...state,
      consecutiveFailures,
      lastWrapUpStep: state.executorSteps,
      lastUpdated: now,
    };
    delete next.benignFailures;
    if (lastFailureSource !== undefined) {
      next.lastFailureSource = lastFailureSource;
    } else {
      delete next.lastFailureSource;
    }
    if (handoffFailures > 0) {
      next.handoffFailures = handoffFailures;
    } else {
      delete next.handoffFailures;
    }
    return {
      next,
      escalate: false,
      wrapUpNudge: true,
    };
  }

  const next: SessionState = {
    ...state,
    consecutiveFailures,
    lastUpdated: now,
  };
  if (benignFailures > 0) {
    next.benignFailures = benignFailures;
  } else {
    delete next.benignFailures;
  }
  if (lastFailureSource !== undefined) {
    next.lastFailureSource = lastFailureSource;
  } else {
    delete next.lastFailureSource;
  }
  if (handoffFailures > 0) {
    next.handoffFailures = handoffFailures;
  } else {
    delete next.handoffFailures;
  }
  return {
    next,
    escalate: false,
  };
}
