import { formatUsd, type SessionBillingSummary } from "./billing.ts";
import { isRecord } from "./config.ts";
import type { Role } from "./tui-theme.ts";
import type { OrchestratorStatusPayload, Phase } from "./types.ts";

export const DEFAULT_POLL_MS = 3_000;
export const MAX_POLL_BACKOFF_MS = 24_000;

export function nextPollDelayMs(
  consecutiveErrors: number,
  baseMs = DEFAULT_POLL_MS,
  maxMs = MAX_POLL_BACKOFF_MS,
): number {
  if (consecutiveErrors <= 0 || !Number.isFinite(consecutiveErrors)) {
    return baseMs;
  }
  return Math.min(maxMs, baseMs * 2 ** Math.floor(consecutiveErrors));
}

export function shouldPollRefresh(input: {
  currentSessionID: string | undefined;
  activeSessionID: string | undefined;
  activeAgent: string | undefined;
  status: OrchestratorStatusPayload | null;
  consecutiveErrors: number;
}): boolean {
  if (!input.currentSessionID) {
    return input.activeSessionID !== undefined;
  }
  if (input.currentSessionID !== input.activeSessionID) {
    return true;
  }
  if (input.status === null || input.consecutiveErrors > 0) {
    return true;
  }
  if (input.status.sessionID !== "" && input.status.sessionID !== input.currentSessionID) {
    return true;
  }
  return input.activeAgent === input.status.agent;
}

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
  sessionID?: string,
): { text: string; role: Role } | null {
  if (!status || activeAgent !== status.agent) return null;
  if (sessionID !== undefined && status.sessionID !== "" && status.sessionID !== sessionID) {
    return null;
  }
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
  billingLine?: string;
  anomaly?: { role: Role; text: string };
};

export function formatSidebarModel(
  status: OrchestratorStatusPayload | null,
  activeAgent: string | undefined,
  sessionID?: string,
  billing?: SessionBillingSummary | null,
): SidebarModel {
  const wrongSession =
    sessionID !== undefined &&
    status !== null &&
    status.sessionID !== "" &&
    status.sessionID !== sessionID;
  if (!status || activeAgent !== status.agent || wrongSession) {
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
  const baseDetailLine =
    status.phase === "planner_review" && status.lastReviewReason
      ? `review: ${status.lastReviewReason}`
      : `steps ${stepText} · fails ${status.consecutiveFailures}/${status.maxConsecutiveFailures}`;
  const detailLine = status.pendingSwitch ? `${baseDetailLine} · switch pending` : baseDetailLine;

  const fmtRole = (prefix: string, ref: string, cost?: number, steps?: number): string => {
    const base = `${prefix}  ${shortModelLabel(ref)}`;
    if (steps !== undefined && steps > 0 && cost !== undefined) {
      return `${base}  ${formatUsd(cost)} (${steps})`;
    }
    return base;
  };

  const plannerLine = status.sameModel
    ? fmtRole("direct", status.planner, billing?.direct.cost, billing?.direct.steps)
    : fmtRole("plan", status.planner, billing?.planner.cost, billing?.planner.steps);
  const executorLine = status.sameModel
    ? ""
    : fmtRole("exec", status.executor, billing?.executor.cost, billing?.executor.steps);

  const model: SidebarModel = {
    heading: "Orchestrator",
    caption: status.scopedToSession ? `${status.preset} (session)` : status.preset,
    active: true,
    glyph,
    role,
    phaseLine: label,
    plannerLine,
    executorLine,
    detailLine,
  };

  if (billing && billing.totalSteps > 0) {
    const segments: string[] = [];
    if (billing.activeRunCacheHitPct !== null) {
      segments.push(`cache ${billing.activeRunCacheHitPct}%`);
    }
    segments.push(`last ${formatUsd(billing.lastStepCost)}`);
    if (billing.subagentCount > 0) {
      segments.push(`sub ${formatUsd(billing.subagentCost)}`);
    }
    if (billing.other.steps > 0) {
      segments.push(`other ${formatUsd(billing.other.cost)}`);
    }
    model.billingLine = segments.join(" · ");
  }

  if (billing?.anomaly) {
    model.anomaly = {
      role: billing.anomaly.severity === "bad" ? "bad" : "warn",
      text: billing.anomaly.text,
    };
  }

  return model;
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
    Boolean(a.pendingSwitch) === Boolean(b.pendingSwitch) &&
    Boolean(a.scopedToSession) === Boolean(b.scopedToSession) &&
    a.sessionCostWarnUsd === b.sessionCostWarnUsd &&
    a.presets.length === b.presets.length &&
    a.presets.every((preset, i) => {
      const other = b.presets[i];
      return (
        other !== undefined &&
        preset.name === other.name &&
        preset.description === other.description &&
        preset.planner === other.planner &&
        preset.executor === other.executor &&
        preset.reviewIntervalSteps === other.reviewIntervalSteps
      );
    })
  );
}

export type PresetDialogChoice =
  | { kind: "preset"; name: string }
  | { kind: "session_preset" }
  | { kind: "cost" }
  | { kind: "reset" }
  | { kind: "custom" };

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
    const modelFooter = `${shortModelLabel(preset.planner)} -> ${shortModelLabel(preset.executor)}`;
    const footer =
      preset.reviewIntervalSteps !== undefined
        ? `${modelFooter} · ${preset.reviewIntervalSteps === 0 ? "manual review" : `review ${preset.reviewIntervalSteps}`}`
        : modelFooter;
    return {
      title: active ? `${preset.name} (active)` : preset.name,
      value: { kind: "preset", name: preset.name },
      description: preset.description || `${preset.planner} -> ${preset.executor}`,
      footer,
      category: "Presets",
    };
  });

  options.push(
    {
      title: "Set preset (this session only)...",
      value: { kind: "session_preset" },
      description: "Switch preset for this session without editing the global config",
      category: "Actions",
    },
    {
      title: "Custom planner / executor...",
      value: { kind: "custom" },
      description: "Set explicit provider/model[#variant] overrides for both roles",
      category: "Actions",
    },
    {
      title: "Cost breakdown",
      value: { kind: "cost" },
      description: "Inspect role, provider, cache hit, and subagent billing for this session",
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

export type CatalogModelEntry = {
  providerID: string;
  id: string;
  name?: string;
  enabled?: boolean;
  variants?: readonly { id: string }[];
  cost?: readonly { input: number; output: number }[];
};

export type ModelPickerChoice = { kind: "ref"; ref: string } | { kind: "manual" };

export type ModelPickerOption = {
  title: string;
  value: ModelPickerChoice;
  description: string;
  footer?: string;
  category: string;
};

export function extractCatalogModels(raw: unknown): CatalogModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CatalogModelEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (item.enabled === false) continue;
    const providerID = typeof item.providerID === "string" ? item.providerID : "";
    const id =
      typeof item.modelID === "string" ? item.modelID : typeof item.id === "string" ? item.id : "";
    if (!providerID || !id) continue;
    const entry: CatalogModelEntry = { providerID, id };
    if (typeof item.name === "string" && item.name.length > 0) entry.name = item.name;
    if (Array.isArray(item.variants)) {
      const variants = item.variants
        .filter(
          (v): v is { id: string } => isRecord(v) && typeof v.id === "string" && v.id.length > 0,
        )
        .map((v) => ({ id: v.id }));
      if (variants.length > 0) entry.variants = variants;
    }
    if (Array.isArray(item.cost)) {
      const first = item.cost[0];
      if (
        isRecord(first) &&
        typeof first.input === "number" &&
        Number.isFinite(first.input) &&
        typeof first.output === "number" &&
        Number.isFinite(first.output)
      ) {
        entry.cost = [{ input: first.input, output: first.output }];
      }
    }
    out.push(entry);
  }
  return out;
}

export function buildCatalogModelOptions(
  models: readonly CatalogModelEntry[],
  currentRef: string,
): ModelPickerOption[] {
  const options: ModelPickerOption[] = [];
  for (const m of models) {
    const baseRef = `${m.providerID}/${m.id}`;
    const price = m.cost?.[0];
    const footer = price ? `$${price.input}/$${price.output} /1M` : undefined;
    const description = m.name ?? baseRef;
    const pushRef = (ref: string) => {
      const opt: ModelPickerOption = {
        title: ref === currentRef ? `${ref} (current)` : ref,
        value: { kind: "ref", ref },
        description,
        category: m.providerID,
      };
      if (footer !== undefined) opt.footer = footer;
      options.push(opt);
    };
    pushRef(baseRef);
    if (m.variants) {
      for (const variant of m.variants) {
        pushRef(`${baseRef}#${variant.id}`);
      }
    }
  }
  options.push({
    title: "Type custom model ref...",
    value: { kind: "manual" },
    description: "Enter provider/model[#variant] manually",
    category: "Actions",
  });
  return options;
}

export function detectEscalationToast(
  prev: OrchestratorStatusPayload | null,
  next: OrchestratorStatusPayload | null,
): { title: string; message: string } | null {
  if (!prev || !next) return null;
  if (prev.sessionID !== next.sessionID) return null;
  if (prev.phase === "executor" && next.phase === "planner_review") {
    return {
      title: "Orchestrator Escalated",
      message: next.lastReviewReason ?? "Returned to planner for review",
    };
  }
  return null;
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
