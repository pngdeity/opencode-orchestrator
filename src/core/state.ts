import { isRecord } from "./config.ts";
import type { SessionState } from "./types.ts";

export const STATE_KEY_PREFIX = "orchestrator:state:";

export function stateStorageKey(sessionID: string): string {
  return `${STATE_KEY_PREFIX}${sessionID}`;
}

export type FailureLimits = {
  maxConsecutiveFailures: number;
  reviewIntervalSteps: number;
};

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
  return out;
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
    return { next, interruptedExecutor: true };
  }

  return {
    next: {
      phase: "planner",
      executorSteps: 0,
      consecutiveFailures: 0,
      handoffCount: state.handoffCount,
      lastUpdated: now,
    },
    interruptedExecutor: false,
  };
}

export function onExitPlanMode(state: SessionState, plan: string, now: number): SessionState {
  return {
    phase: "executor",
    activePlan: plan,
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: state.handoffCount + 1,
    lastUpdated: now,
  };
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
  return next;
}

export function onTurnCompleted(state: SessionState, now: number): SessionState {
  if (state.phase !== "executor") return state;
  return {
    phase: "planner",
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: state.handoffCount,
    lastUpdated: now,
  };
}

export function onExecutorContextStep(state: SessionState, now: number): SessionState {
  if (state.phase !== "executor") return state;
  return {
    ...state,
    executorSteps: state.executorSteps + 1,
    lastUpdated: now,
  };
}

const SHELL_TOOLS = new Set(["shell", "bash"]);
const CONTROL_TOOLS = new Set(["exit_plan_mode", "request_plan_review"]);
const NONZERO_EXIT_PATTERN =
  /(?:exited with code|exit code:|exit status|command exited with code)\s*[1-9]\d*/i;

export function classifyToolFailure(
  toolName: string,
  status: "completed" | "error",
  resultContent?: string,
  exitCode?: number,
): boolean {
  if (CONTROL_TOOLS.has(toolName)) return false;
  if (status === "error") return true;
  if (SHELL_TOOLS.has(toolName)) {
    if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
      return exitCode !== 0;
    }
    if (typeof resultContent === "string") {
      return NONZERO_EXIT_PATTERN.test(resultContent);
    }
  }
  return false;
}

export function onExecutorToolAfter(
  state: SessionState,
  failed: boolean,
  limits: FailureLimits,
  now: number,
): { next: SessionState; escalate: boolean; reason?: string } {
  if (state.phase !== "executor") {
    return { next: state, escalate: false };
  }

  const consecutiveFailures = failed ? state.consecutiveFailures + 1 : 0;

  if (consecutiveFailures >= limits.maxConsecutiveFailures) {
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
    return { next, escalate: true, reason };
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
    return { next, escalate: true, reason };
  }

  return {
    next: {
      ...state,
      consecutiveFailures,
      lastUpdated: now,
    },
    escalate: false,
  };
}
