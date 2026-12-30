import { isRecord } from "./config.ts";
import type { Role } from "./tui-theme.ts";
import type { OrchestratorStatusPayload, Phase } from "./types.ts";

export function phaseGlyph(phase: Phase, sameModel: boolean): string {
  if (sameModel) return "·";
  switch (phase) {
    case "executor":
      return "●";
    case "planner_review":
      return "◐";
    case "planner":
      return "○";
  }
}

export function phaseRole(phase: Phase, sameModel: boolean): Role {
  if (sameModel) return "muted";
  switch (phase) {
    case "executor":
      return "ok";
    case "planner_review":
      return "warn";
    case "planner":
      return "info";
  }
}

export function phaseLabel(phase: Phase, sameModel: boolean): string {
  if (sameModel) return "DIRECT";
  switch (phase) {
    case "executor":
      return "EXEC";
    case "planner_review":
      return "REVIEW";
    case "planner":
      return "PLAN";
  }
}

export function shortModelLabel(ref: string): string {
  const slashIdx = ref.indexOf("/");
  if (slashIdx === -1 || slashIdx === ref.length - 1) return ref;
  return ref.slice(slashIdx + 1);
}

export function formatFooterBadge(
  status: OrchestratorStatusPayload | null,
  activeAgent: string | undefined,
): { text: string; role: Role } | null {
  if (!status || activeAgent !== status.agent) return null;
  const glyph = phaseGlyph(status.phase, status.sameModel);
  const role = phaseRole(status.phase, status.sameModel);
  const label = phaseLabel(status.phase, status.sameModel);
  if (status.phase === "executor" && !status.sameModel) {
    const progress =
      status.reviewIntervalSteps > 0
        ? `${status.executorSteps}/${status.reviewIntervalSteps}`
        : `${status.executorSteps}`;
    return { role, text: `${glyph} orch:${status.preset} ${label} ${progress}` };
  }
  return { role, text: `${glyph} orch:${status.preset} ${label}` };
}

export type SidebarModel = {
  heading: string;
  caption: string;
  active: boolean;
  glyph: string;
  role: Role;
  phaseLine: string;
  plannerLine: string;
  executorLine: string;
  detailLine?: string;
};

export function formatSidebarModel(
  status: OrchestratorStatusPayload | null,
  activeAgent: string | undefined,
): SidebarModel {
  if (!status || activeAgent !== status.agent) {
    return {
      heading: "Orchestrator",
      caption: "inactive",
      active: false,
      glyph: "○",
      role: "muted",
      phaseLine: "inactive",
      plannerLine: "",
      executorLine: "",
    };
  }

  const glyph = phaseGlyph(status.phase, status.sameModel);
  const role = phaseRole(status.phase, status.sameModel);
  const label = phaseLabel(status.phase, status.sameModel);
  const stepText =
    status.reviewIntervalSteps > 0
      ? `${status.executorSteps}/${status.reviewIntervalSteps}`
      : `${status.executorSteps}`;
  const detailLine =
    status.phase === "planner_review" && status.lastReviewReason
      ? `review: ${status.lastReviewReason}`
      : `steps ${stepText} · fails ${status.consecutiveFailures}/${status.maxConsecutiveFailures}`;

  return {
    heading: "Orchestrator",
    caption: status.preset,
    active: true,
    glyph,
    role,
    phaseLine: label,
    plannerLine: `plan  ${shortModelLabel(status.planner)}`,
    executorLine: `exec  ${shortModelLabel(status.executor)}`,
    detailLine,
  };
}

export function sameStatus(
  a: OrchestratorStatusPayload | null,
  b: OrchestratorStatusPayload | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionID === b.sessionID &&
    a.agent === b.agent &&
    a.preset === b.preset &&
    a.planner === b.planner &&
    a.executor === b.executor &&
    a.sameModel === b.sameModel &&
    a.phase === b.phase &&
    a.executorSteps === b.executorSteps &&
    a.consecutiveFailures === b.consecutiveFailures &&
    a.handoffCount === b.handoffCount &&
    a.maxConsecutiveFailures === b.maxConsecutiveFailures &&
    a.reviewIntervalSteps === b.reviewIntervalSteps &&
    (a.lastReviewReason ?? "") === (b.lastReviewReason ?? "") &&
    a.presets.length === b.presets.length
  );
}

export type PresetDialogChoice =
  { kind: "preset"; name: string } | { kind: "reset" } | { kind: "custom" };

export type PresetDialogOption = {
  title: string;
  value: PresetDialogChoice;
  description: string;
  footer?: string;
  category: string;
};

export function buildPresetDialogOptions(status: OrchestratorStatusPayload): PresetDialogOption[] {
  const options: PresetDialogOption[] = status.presets.map((preset) => {
    const active = preset.name === status.preset;
    return {
      title: active ? `${preset.name} (active)` : preset.name,
      value: { kind: "preset", name: preset.name },
      description: preset.description || `${preset.planner} -> ${preset.executor}`,
      footer: `${shortModelLabel(preset.planner)} -> ${shortModelLabel(preset.executor)}`,
      category: "Presets",
    };
  });

  options.push(
    {
      title: "Custom planner / executor...",
      value: { kind: "custom" },
      description: "Set explicit provider/model[#variant] overrides for both roles",
      category: "Actions",
    },
    {
      title: "Reset overrides to preset defaults",
      value: { kind: "reset" },
      description: `Clear custom role overrides and use preset "${status.preset}"`,
      category: "Actions",
    },
  );

  return options;
}

export function isStatusPayload(raw: unknown): raw is OrchestratorStatusPayload {
  if (!isRecord(raw)) return false;
  const phase = raw.phase;
  return (
    typeof raw.sessionID === "string" &&
    typeof raw.agent === "string" &&
    typeof raw.preset === "string" &&
    typeof raw.planner === "string" &&
    typeof raw.executor === "string" &&
    typeof raw.sameModel === "boolean" &&
    (phase === "planner" || phase === "executor" || phase === "planner_review") &&
    typeof raw.executorSteps === "number" &&
    typeof raw.consecutiveFailures === "number" &&
    typeof raw.handoffCount === "number" &&
    typeof raw.maxConsecutiveFailures === "number" &&
    typeof raw.reviewIntervalSteps === "number" &&
    Array.isArray(raw.presets)
  );
}

export type TuiEventAction =
  { kind: "publish"; status: OrchestratorStatusPayload } | { kind: "refresh" } | { kind: "ignore" };

export function classifyTuiEvent(
  details: unknown,
  activeSessionID: string | undefined,
): TuiEventAction {
  if (!isRecord(details)) return { kind: "ignore" };
  if (details.type === "rpc.orchestrator.changed" && isStatusPayload(details.data)) {
    if (
      !activeSessionID ||
      details.data.sessionID === activeSessionID ||
      details.data.sessionID === ""
    ) {
      return { kind: "publish", status: details.data };
    }
    return { kind: "ignore" };
  }
  if (details.type === "session.agent.selected" || details.type === "session.model.selected") {
    return { kind: "refresh" };
  }
  return { kind: "ignore" };
}
