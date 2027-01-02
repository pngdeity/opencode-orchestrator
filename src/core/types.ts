export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export type ModelRef = {
  providerID: string;
  id: string;
  variant?: string;
};

export type PresetConfig = {
  description?: string;
  planner: string;
  executor: string;
  reviewIntervalSteps?: number;
};

export type RoleOverrides = {
  planner?: string;
  executor?: string;
};

export type ConfigPatch = {
  activePreset?: string;
  overrides?: RoleOverrides | null;
};

export type OrchestratorConfig = {
  agent: string;
  activePreset: string;
  presets: Record<string, PresetConfig>;
  overrides?: RoleOverrides;
  maxConsecutiveFailures: number;
  reviewIntervalSteps: number;
  sameModelBypass: boolean;
  sessionCostWarnUsd?: number;
  disabled: boolean;
};

export type Phase = "planner" | "executor" | "planner_review";

export type SessionState = {
  phase: Phase;
  activePlan?: string;
  executorSteps: number;
  consecutiveFailures: number;
  benignFailures?: number;
  lastFailureSource?: "shell" | "tool";
  handoffFailures?: number;
  handoffCount: number;
  lastReviewReason?: string;
  lastWrapUpStep?: number;
  sessionPreset?: string;
  sessionOverrides?: RoleOverrides;
  lastUpdated: number;
};

export type ResolvedRoles = {
  preset: string;
  planner: ModelRef;
  executor: ModelRef;
  sameModel: boolean;
};

export type OrchestratorStatusPayload = {
  sessionID: string;
  agent: string;
  preset: string;
  planner: string;
  executor: string;
  sameModel: boolean;
  phase: Phase;
  executorSteps: number;
  consecutiveFailures: number;
  handoffCount: number;
  maxConsecutiveFailures: number;
  reviewIntervalSteps: number;
  pendingSwitch?: boolean;
  scopedToSession?: boolean;
  sessionCostWarnUsd?: number;
  lastReviewReason?: string;
  presets: Array<{
    name: string;
    description: string;
    planner: string;
    executor: string;
    reviewIntervalSteps?: number;
  }>;
};
