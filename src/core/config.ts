import type {
  ConfigPatch,
  ModelRef,
  OrchestratorConfig,
  PresetConfig,
  ResolvedRoles,
  Result,
  RoleOverrides,
  SessionState,
} from "./types.ts";

export const DEFAULT_PRESETS: Record<string, PresetConfig> = {
  budget: {
    description: "DeepSeek V4.1 Flash Max -> High (lowest cost)",
    planner: "deepseek/deepseek-flash#max",
    executor: "deepseek/deepseek-flash#high",
  },
  parity: {
    description: "GPT-6.2 Sol -> DeepSeek V4.1 Flash (parity value sweet spot)",
    planner: "openai/gpt-6.2-sol#high",
    executor: "deepseek/deepseek-flash#high",
  },
  frontier: {
    description: "GPT-6.3 Astra -> GPT-6.2 Sol (maximum non-Anthropic capability)",
    planner: "openai/gpt-6.3-astra#xhigh",
    executor: "openai/gpt-6.2-sol#high",
  },
  "google-1m": {
    description: "Gemini 4 Neon -> Gemini Helium (1M flat context, fast executor)",
    planner: "google/gemini-4-neon#high",
    executor: "google/gemini-helium#high",
  },
  fast: {
    description: "GPT-6.2 Sol High -> Medium (same-family low-latency pair)",
    planner: "openai/gpt-6.2-sol#high",
    executor: "openai/gpt-6.2-sol#medium",
  },
};

export const DEFAULT_AGENT = "orchestrator";
export const DEFAULT_PRESET = "parity";
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2;
export const DEFAULT_REVIEW_INTERVAL_STEPS = 45;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function defaultConfigPath(env: Record<string, string | undefined>, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : `${home}/.config`;
  return `${base}/opencode/orchestrator.jsonc`;
}

export function resolveConfigPath(
  options: unknown,
  env: Record<string, string | undefined>,
  home: string,
): string {
  if (
    isRecord(options) &&
    typeof options.configPath === "string" &&
    options.configPath.trim().length > 0
  ) {
    return options.configPath.trim();
  }
  return defaultConfigPath(env, home);
}

export function stripComments(text: string): string {
  const withoutComments = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    match.startsWith('"') ? match : "",
  );
  return withoutComments.replace(/,(\s*[}\]])/g, "$1");
}

export function parseModelRef(raw: string): ModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null;
  const providerID = trimmed.slice(0, slashIdx).trim();
  const rest = trimmed.slice(slashIdx + 1).trim();
  if (!providerID || !rest) return null;
  const hashIdx = rest.indexOf("#");
  if (hashIdx === -1) {
    return { providerID, id: rest };
  }
  const id = rest.slice(0, hashIdx).trim();
  const variant = rest.slice(hashIdx + 1).trim();
  if (!id) return null;
  if (!variant) return { providerID, id };
  return { providerID, id, variant };
}

export function formatModelRef(ref: ModelRef): string {
  const base = `${ref.providerID}/${ref.id}`;
  return ref.variant ? `${base}#${ref.variant}` : base;
}

export function sameModelRef(a: ModelRef, b: ModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "") === (b.variant ?? "");
}

function defaultPresetsCopy(): Record<string, PresetConfig> {
  const out: Record<string, PresetConfig> = {};
  for (const [name, preset] of Object.entries(DEFAULT_PRESETS)) {
    out[name] = { ...preset };
  }
  return out;
}

export function defaultConfig(): OrchestratorConfig {
  return {
    agent: DEFAULT_AGENT,
    activePreset: DEFAULT_PRESET,
    presets: defaultPresetsCopy(),
    maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
    reviewIntervalSteps: DEFAULT_REVIEW_INTERVAL_STEPS,
    sameModelBypass: true,
    disabled: false,
  };
}

function asPositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  return rounded >= 1 ? rounded : fallback;
}

function asNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  return rounded >= 0 ? rounded : fallback;
}

export function parseConfig(text: string): OrchestratorConfig {
  const base = defaultConfig();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripComments(text));
  } catch {
    return base;
  }
  if (!isRecord(parsed)) return base;

  if (typeof parsed.agent === "string" && parsed.agent.trim().length > 0) {
    base.agent = parsed.agent.trim();
  }

  if (isRecord(parsed.presets)) {
    for (const [name, rawPreset] of Object.entries(parsed.presets)) {
      if (!isRecord(rawPreset)) continue;
      const existing = Object.hasOwn(base.presets, name) ? base.presets[name] : undefined;
      const planner =
        rawPreset.planner === undefined
          ? existing?.planner
          : typeof rawPreset.planner === "string" && parseModelRef(rawPreset.planner)
            ? rawPreset.planner.trim()
            : undefined;
      const executor =
        rawPreset.executor === undefined
          ? existing?.executor
          : typeof rawPreset.executor === "string" && parseModelRef(rawPreset.executor)
            ? rawPreset.executor.trim()
            : undefined;
      if (!planner || !executor) continue;
      const entry: PresetConfig = { planner, executor };
      if (typeof rawPreset.description === "string" && rawPreset.description.trim().length > 0) {
        entry.description = rawPreset.description.trim();
      } else if (rawPreset.description === undefined && existing?.description !== undefined) {
        entry.description = existing.description;
      }
      if (
        typeof rawPreset.reviewIntervalSteps === "number" &&
        Number.isFinite(rawPreset.reviewIntervalSteps) &&
        Math.floor(rawPreset.reviewIntervalSteps) >= 0
      ) {
        entry.reviewIntervalSteps = Math.floor(rawPreset.reviewIntervalSteps);
      } else if (
        rawPreset.reviewIntervalSteps === undefined &&
        existing?.reviewIntervalSteps !== undefined
      ) {
        entry.reviewIntervalSteps = existing.reviewIntervalSteps;
      }
      base.presets[name] = entry;
    }
  }

  if (typeof parsed.activePreset === "string" && parsed.activePreset.trim().length > 0) {
    const requested = parsed.activePreset.trim();
    if (Object.hasOwn(base.presets, requested)) {
      base.activePreset = requested;
    }
  }

  if (isRecord(parsed.overrides)) {
    const overrides: RoleOverrides = {};
    if (typeof parsed.overrides.planner === "string" && parseModelRef(parsed.overrides.planner)) {
      overrides.planner = parsed.overrides.planner.trim();
    }
    if (typeof parsed.overrides.executor === "string" && parseModelRef(parsed.overrides.executor)) {
      overrides.executor = parsed.overrides.executor.trim();
    }
    if (overrides.planner !== undefined || overrides.executor !== undefined) {
      base.overrides = overrides;
    }
  }

  base.maxConsecutiveFailures = asPositiveInt(
    parsed.maxConsecutiveFailures,
    DEFAULT_MAX_CONSECUTIVE_FAILURES,
  );
  base.reviewIntervalSteps = asNonNegativeInt(
    parsed.reviewIntervalSteps,
    DEFAULT_REVIEW_INTERVAL_STEPS,
  );

  if (typeof parsed.sameModelBypass === "boolean") {
    base.sameModelBypass = parsed.sameModelBypass;
  }
  if (
    typeof parsed.sessionCostWarnUsd === "number" &&
    Number.isFinite(parsed.sessionCostWarnUsd) &&
    parsed.sessionCostWarnUsd > 0
  ) {
    base.sessionCostWarnUsd = parsed.sessionCostWarnUsd;
  }
  if (typeof parsed.disabled === "boolean") {
    base.disabled = parsed.disabled;
  }

  return base;
}

export function resolveEffectiveConfig(
  config: OrchestratorConfig,
  state: SessionState,
): OrchestratorConfig {
  if (!state.sessionPreset && !state.sessionOverrides) {
    return config;
  }
  const next: OrchestratorConfig = { ...config };
  if (state.sessionPreset && Object.hasOwn(config.presets, state.sessionPreset)) {
    next.activePreset = state.sessionPreset;
    if (!state.sessionOverrides) {
      delete next.overrides;
    }
  }
  if (state.sessionOverrides) {
    next.overrides = { ...next.overrides, ...state.sessionOverrides };
  }
  return next;
}

export function resolveReviewIntervalSteps(config: OrchestratorConfig): number {
  const hasActive = Object.hasOwn(config.presets, config.activePreset);
  const presetName = hasActive ? config.activePreset : DEFAULT_PRESET;
  const preset = hasActive ? config.presets[presetName] : config.presets[DEFAULT_PRESET];
  if (preset?.reviewIntervalSteps !== undefined) {
    return preset.reviewIntervalSteps;
  }
  return config.reviewIntervalSteps;
}

export function resolveRoles(config: OrchestratorConfig): ResolvedRoles {
  const fallback = DEFAULT_PRESETS[DEFAULT_PRESET] as PresetConfig;
  const hasActive = Object.hasOwn(config.presets, config.activePreset);
  const presetName = hasActive ? config.activePreset : DEFAULT_PRESET;
  const preset =
    (hasActive ? config.presets[presetName] : config.presets[DEFAULT_PRESET]) ?? fallback;

  const plannerRaw = config.overrides?.planner ?? preset.planner;
  const executorRaw = config.overrides?.executor ?? preset.executor;

  const planner = parseModelRef(plannerRaw) ?? (parseModelRef(fallback.planner) as ModelRef);
  const executor = parseModelRef(executorRaw) ?? (parseModelRef(fallback.executor) as ModelRef);

  return {
    preset: presetName,
    planner,
    executor,
    sameModel: config.sameModelBypass && sameModelRef(planner, executor),
  };
}

export function mergeConfigPatch(
  existingText: string | null,
  patch: ConfigPatch,
): { config: OrchestratorConfig; serialized: string } {
  let raw: Record<string, unknown> = {};
  if (existingText !== null) {
    try {
      const parsed = JSON.parse(stripComments(existingText));
      if (isRecord(parsed)) {
        raw = { ...parsed };
      }
    } catch {
      raw = {};
    }
  }

  if (patch.activePreset !== undefined) {
    raw.activePreset = patch.activePreset;
  }

  if (patch.overrides === null) {
    delete raw.overrides;
  } else if (patch.overrides !== undefined) {
    const current = isRecord(raw.overrides) ? { ...raw.overrides } : {};
    if (patch.overrides.planner !== undefined) {
      current.planner = patch.overrides.planner;
    }
    if (patch.overrides.executor !== undefined) {
      current.executor = patch.overrides.executor;
    }
    raw.overrides = current;
  }

  const serialized = `${JSON.stringify(raw, null, 2)}\n`;
  const config = parseConfig(serialized);

  if (
    existingText !== null &&
    patch.activePreset !== undefined &&
    (patch.overrides === null || patch.overrides === undefined) &&
    !/(?:"|')overrides(?:"|')\s*:/.test(stripComments(existingText)) &&
    /(?:\/\/|\/\*)/.test(existingText)
  ) {
    const activePresetPattern = /("activePreset"\s*:\s*)"(?:\\.|[^"\\])*"/g;
    const matches = existingText.match(activePresetPattern);
    if (matches && matches.length === 1) {
      const candidate = existingText.replace(
        activePresetPattern,
        `$1${JSON.stringify(patch.activePreset)}`,
      );
      try {
        const candidateParsed = JSON.parse(stripComments(candidate));
        if (isRecord(candidateParsed)) {
          const candidateConfig = parseConfig(candidate);
          if (
            candidateConfig.activePreset === config.activePreset &&
            candidateConfig.overrides === undefined
          ) {
            return { config: candidateConfig, serialized: candidate };
          }
        }
      } catch {
        // Fall back to canonical JSON serialization.
      }
    }
  }

  return { config, serialized };
}

export function validatePresetPatch(
  config: OrchestratorConfig,
  presetName: string,
): Result<ConfigPatch> {
  const trimmed = presetName.trim();
  if (!Object.hasOwn(config.presets, trimmed)) {
    return {
      ok: false,
      error: `Unknown preset "${trimmed}". Available: ${Object.keys(config.presets).join(", ")}`,
    };
  }
  return { ok: true, value: { activePreset: trimmed, overrides: null } };
}

export function validateRoleOverridesPatch(input: {
  planner?: string;
  executor?: string;
  clear?: boolean;
}): Result<ConfigPatch> {
  if (input.clear) {
    return { ok: true, value: { overrides: null } };
  }
  const overrides: RoleOverrides = {};
  if (input.planner !== undefined) {
    if (!parseModelRef(input.planner)) {
      return {
        ok: false,
        error: `Invalid planner model ref "${input.planner}". Expected provider/model[#variant].`,
      };
    }
    overrides.planner = input.planner.trim();
  }
  if (input.executor !== undefined) {
    if (!parseModelRef(input.executor)) {
      return {
        ok: false,
        error: `Invalid executor model ref "${input.executor}". Expected provider/model[#variant].`,
      };
    }
    overrides.executor = input.executor.trim();
  }
  return { ok: true, value: { overrides } };
}
