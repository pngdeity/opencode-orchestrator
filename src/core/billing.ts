import { isRecord, parseModelRef } from "./config.ts";
import {
  asNonNegNumber,
  CACHE_BUST_HIT_PCT,
  CACHE_WRITE_SPIKE_RATIO,
  CACHE_WRITE_SPIKE_USD,
  computeCacheHitPct,
  matchRoleModel,
  parseModelObj,
} from "./telemetry.ts";
import type { ModelRef, OrchestratorStatusPayload } from "./types.ts";

export type BillingTokens = {
  input: number;
  output: number;
  reasoning: number;
  cache: {
    read: number;
    write: number;
  };
};

export type BillingMessage = {
  type: string;
  model?: ModelRef;
  cost?: number;
  tokens?: BillingTokens;
};

export type ModelPricingTier = {
  minContext: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ModelPricing = {
  providerID: string;
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: readonly ModelPricingTier[];
};

export type RoleTotals = {
  steps: number;
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type BillingRole = "planner" | "executor" | "direct" | "other";

export type BillingAnomaly = {
  severity: "warn" | "bad";
  text: string;
};

export type SessionBillingSummary = {
  planner: RoleTotals;
  executor: RoleTotals;
  direct: RoleTotals;
  other: RoleTotals;
  providers: Record<string, { steps: number; cost: number }>;
  subagentCost: number;
  subagentCount: number;
  totalSteps: number;
  totalCost: number;
  activeRunRole: BillingRole | null;
  activeRunSteps: number;
  activeRunCacheHitPct: number | null;
  lastStepCost: number;
  lastStepCacheWriteRatio: number;
  estimatedColdPlannerWakeUsd?: number;
  plannerOnlyEstimateUsd?: number;
  anomaly?: BillingAnomaly;
};

function emptyRoleTotals(): RoleTotals {
  return {
    steps: 0,
    cost: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

export function extractBillingMessages(raw: unknown): BillingMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: BillingMessage[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== "string") continue;
    const msg: BillingMessage = { type: item.type };
    const model = parseModelObj(item.model);
    if (model) msg.model = model;
    if (typeof item.cost === "number" && Number.isFinite(item.cost)) {
      msg.cost = Math.max(0, item.cost);
    }
    if (isRecord(item.tokens)) {
      const cache = isRecord(item.tokens.cache) ? item.tokens.cache : {};
      msg.tokens = {
        input: asNonNegNumber(item.tokens.input),
        output: asNonNegNumber(item.tokens.output),
        reasoning: asNonNegNumber(item.tokens.reasoning),
        cache: {
          read: asNonNegNumber(cache.read),
          write: asNonNegNumber(cache.write),
        },
      };
    }
    out.push(msg);
  }
  return out;
}

export function extractModelPricing(raw: unknown): ModelPricing[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelPricing[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const providerID = typeof item.providerID === "string" ? item.providerID : "";
    const id =
      typeof item.modelID === "string" ? item.modelID : typeof item.id === "string" ? item.id : "";
    if (!providerID || !id || !Array.isArray(item.cost) || item.cost.length === 0) continue;
    const tiers: ModelPricingTier[] = [];
    for (const rawTier of item.cost) {
      if (!isRecord(rawTier)) continue;
      let minContext: number;
      if (rawTier.tier === undefined) {
        minContext = 0;
      } else if (
        isRecord(rawTier.tier) &&
        rawTier.tier.type === "context" &&
        typeof rawTier.tier.size === "number" &&
        Number.isFinite(rawTier.tier.size) &&
        rawTier.tier.size > 0
      ) {
        minContext = rawTier.tier.size;
      } else {
        continue;
      }
      const cache = isRecord(rawTier.cache) ? rawTier.cache : {};
      tiers.push({
        minContext,
        input: asNonNegNumber(rawTier.input),
        output: asNonNegNumber(rawTier.output),
        cacheRead: asNonNegNumber(cache.read),
        cacheWrite: asNonNegNumber(cache.write),
      });
    }
    if (tiers.length === 0) continue;
    tiers.sort((a, b) => a.minContext - b.minContext);
    const base = tiers[0];
    if (!base) continue;
    const entry: ModelPricing = {
      providerID,
      id,
      input: base.input,
      output: base.output,
      cacheRead: base.cacheRead,
      cacheWrite: base.cacheWrite,
    };
    if (tiers.length > 1) {
      entry.tiers = tiers;
    }
    out.push(entry);
  }
  return out;
}

export function selectPricingTier(
  pricing: ModelPricing,
  contextTokens: number,
): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  let selected: { input: number; output: number; cacheRead: number; cacheWrite: number } = {
    input: pricing.input,
    output: pricing.output,
    cacheRead: pricing.cacheRead,
    cacheWrite: pricing.cacheWrite,
  };
  if (pricing.tiers && pricing.tiers.length > 0) {
    let bestMinContext = -1;
    for (const tier of pricing.tiers) {
      if (
        (tier.minContext === 0 || contextTokens > tier.minContext) &&
        tier.minContext >= bestMinContext
      ) {
        bestMinContext = tier.minContext;
        selected = {
          input: tier.input,
          output: tier.output,
          cacheRead: tier.cacheRead,
          cacheWrite: tier.cacheWrite,
        };
      }
    }
  }
  return selected;
}

export function sumDescendantSessionCosts(
  sessions: unknown,
  rootSessionID: string,
): { cost: number; count: number } {
  if (!Array.isArray(sessions) || !rootSessionID) return { cost: 0, count: 0 };
  const childrenByParent = new Map<string, Array<{ id: string; cost: number }>>();
  for (const item of sessions) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== "string" || typeof item.parentID !== "string") continue;
    const cost = asNonNegNumber(item.cost);
    const list = childrenByParent.get(item.parentID) ?? [];
    list.push({ id: item.id, cost });
    childrenByParent.set(item.parentID, list);
  }
  const visited = new Set<string>([rootSessionID]);
  const queue: string[] = [rootSessionID];
  let totalCost = 0;
  let count = 0;
  while (queue.length > 0) {
    const parent = queue.shift();
    if (!parent) break;
    const children = childrenByParent.get(parent);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      totalCost += child.cost;
      count += 1;
      queue.push(child.id);
    }
  }
  return { cost: totalCost, count };
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

function classifyRole(
  model: ModelRef | undefined,
  planner: ModelRef | null,
  executor: ModelRef | null,
  sameModel: boolean,
): BillingRole {
  if (sameModel) return "direct";
  return matchRoleModel(model, planner, executor);
}

function roleShortLabel(role: BillingRole | null): string {
  switch (role) {
    case "executor":
      return "exec";
    case "planner":
      return "plan";
    case "direct":
      return "direct";
    default:
      return "model";
  }
}

export function computeSessionBilling(input: {
  messages: readonly BillingMessage[];
  plannerRef: string;
  executorRef: string;
  sameModel: boolean;
  subagentCost?: number;
  subagentCount?: number;
  pricing?: readonly ModelPricing[];
  sessionCostWarnUsd?: number | undefined;
}): SessionBillingSummary {
  const plannerModel = parseModelRef(input.plannerRef);
  const executorModel = parseModelRef(input.executorRef);
  const planner = emptyRoleTotals();
  const executor = emptyRoleTotals();
  const direct = emptyRoleTotals();
  const other = emptyRoleTotals();
  const providers: Record<string, { steps: number; cost: number }> = {};

  const roleBuckets: Record<BillingRole, RoleTotals> = { planner, executor, direct, other };
  const billed: Array<{ role: BillingRole; msg: BillingMessage; key: string }> = [];

  for (const msg of input.messages) {
    if (msg.type !== "assistant") continue;
    const t = msg.tokens;
    const hasTokens =
      t !== undefined && t.input + t.output + t.reasoning + t.cache.read + t.cache.write > 0;
    const cost = asNonNegNumber(msg.cost);
    if (cost <= 0 && !hasTokens) continue;

    const role = classifyRole(msg.model, plannerModel, executorModel, input.sameModel);
    const bucket = roleBuckets[role];
    bucket.steps += 1;
    bucket.cost += cost;
    if (t) {
      bucket.input += t.input;
      bucket.output += t.output;
      bucket.reasoning += t.reasoning;
      bucket.cacheRead += t.cache.read;
      bucket.cacheWrite += t.cache.write;
    }

    const providerKey = msg.model?.providerID ?? "unknown";
    const prov = providers[providerKey] ?? { steps: 0, cost: 0 };
    prov.steps += 1;
    prov.cost += cost;
    providers[providerKey] = prov;

    const modelKey = msg.model
      ? `${msg.model.providerID}/${msg.model.id}#${msg.model.variant ?? ""}`
      : "unknown";
    billed.push({ role, msg, key: modelKey });
  }

  const subagentCost = asNonNegNumber(input.subagentCost);
  const subagentCount = Math.max(0, Math.floor(asNonNegNumber(input.subagentCount)));
  const totalSteps = billed.length;
  const totalCost = planner.cost + executor.cost + direct.cost + other.cost + subagentCost;

  let activeRunRole: BillingRole | null = null;
  let activeRunSteps = 0;
  let activeRunCacheHitPct: number | null = null;
  let lastStepCost = 0;
  let lastStepCacheWriteRatio = 0;

  const latest = billed.at(-1);
  if (latest) {
    activeRunRole = latest.role;
    lastStepCost = asNonNegNumber(latest.msg.cost);
    if (latest.msg.tokens) {
      const denom =
        latest.msg.tokens.input + latest.msg.tokens.cache.read + latest.msg.tokens.cache.write;
      lastStepCacheWriteRatio = denom > 0 ? latest.msg.tokens.cache.write / denom : 0;
    }

    let runStart = billed.length - 1;
    while (runStart > 0 && billed[runStart - 1]?.key === latest.key) {
      runStart -= 1;
    }
    const run = billed.slice(runStart);
    activeRunSteps = run.length;
    if (run.length >= 2) {
      let cr = 0;
      let runInput = 0;
      let runCacheWrite = 0;
      for (const entry of run.slice(1)) {
        const t = entry.msg.tokens;
        if (!t) continue;
        cr += t.cache.read;
        runInput += t.input;
        runCacheWrite += t.cache.write;
      }
      activeRunCacheHitPct = computeCacheHitPct(cr, runInput, runCacheWrite, 0);
    }
  }

  const summary: SessionBillingSummary = {
    planner,
    executor,
    direct,
    other,
    providers,
    subagentCost,
    subagentCount,
    totalSteps,
    totalCost,
    activeRunRole,
    activeRunSteps,
    activeRunCacheHitPct,
    lastStepCost,
    lastStepCacheWriteRatio,
  };

  const plannerPricing =
    plannerModel && input.pricing
      ? input.pricing.find(
          (p) => p.providerID === plannerModel.providerID && p.id === plannerModel.id,
        )
      : undefined;

  if (plannerPricing && latest?.msg.tokens) {
    const t = latest.msg.tokens;
    const contextTokens = t.input + t.cache.read + t.cache.write + t.output;
    const tier = selectPricingTier(plannerPricing, contextTokens);
    const wakeRate = tier.cacheWrite > 0 ? tier.cacheWrite : tier.input;
    summary.estimatedColdPlannerWakeUsd = (contextTokens / 1_000_000) * wakeRate;
  }

  if (plannerPricing && !input.sameModel && executor.steps > 0) {
    let repricedExec = 0;
    for (const entry of billed) {
      if (entry.role !== "executor" || !entry.msg.tokens) continue;
      const t = entry.msg.tokens;
      const stepContext = t.input + t.cache.read + t.cache.write;
      const tier = selectPricingTier(plannerPricing, stepContext);
      repricedExec +=
        (t.input / 1_000_000) * tier.input +
        (t.cache.read / 1_000_000) * tier.cacheRead +
        (t.cache.write / 1_000_000) * tier.cacheWrite +
        ((t.output + t.reasoning) / 1_000_000) * tier.output;
    }
    summary.plannerOnlyEstimateUsd = planner.cost + other.cost + subagentCost + repricedExec;
  }

  if (
    input.sessionCostWarnUsd !== undefined &&
    input.sessionCostWarnUsd > 0 &&
    totalCost >= input.sessionCostWarnUsd
  ) {
    summary.anomaly = {
      severity: "bad",
      text: `! budget ${formatUsd(totalCost)} >= ${formatUsd(input.sessionCostWarnUsd)}`,
    };
  } else if (
    activeRunSteps >= 3 &&
    activeRunCacheHitPct !== null &&
    activeRunCacheHitPct < CACHE_BUST_HIT_PCT
  ) {
    summary.anomaly = {
      severity: "warn",
      text: `! ${roleShortLabel(activeRunRole)} cache ${activeRunCacheHitPct}% (prefix busted)`,
    };
  } else if (
    lastStepCost >= CACHE_WRITE_SPIKE_USD &&
    lastStepCacheWriteRatio > CACHE_WRITE_SPIKE_RATIO
  ) {
    summary.anomaly = {
      severity: "warn",
      text: `! last step ${formatUsd(lastStepCost)} cache write`,
    };
  }

  return summary;
}

export function formatCostReport(
  status: OrchestratorStatusPayload,
  billing: SessionBillingSummary,
): string {
  const scope = status.scopedToSession ? " (session)" : "";
  const lines = [
    `Orchestrator cost — ${status.preset}${scope} — total: ${formatUsd(billing.totalCost)} (${billing.totalSteps} steps)`,
  ];

  if (status.sameModel) {
    lines.push(
      `  direct:   ${formatUsd(billing.direct.cost)} (${billing.direct.steps} steps) — ${status.planner}`,
    );
  } else {
    lines.push(
      `  planner:  ${formatUsd(billing.planner.cost)} (${billing.planner.steps} steps) — ${status.planner}`,
    );
    lines.push(
      `  executor: ${formatUsd(billing.executor.cost)} (${billing.executor.steps} steps) — ${status.executor}`,
    );
  }
  if (billing.other.steps > 0) {
    lines.push(`  other:    ${formatUsd(billing.other.cost)} (${billing.other.steps} steps)`);
  }
  if (billing.subagentCount > 0) {
    lines.push(
      `  subagent: ${formatUsd(billing.subagentCost)} (${billing.subagentCount} sessions)`,
    );
  }

  const provEntries = Object.entries(billing.providers);
  if (provEntries.length > 0) {
    const provText = provEntries
      .map(([name, entry]) => `${name} ${formatUsd(entry.cost)} (${entry.steps})`)
      .join(" | ");
    lines.push(`  providers: ${provText}`);
  }

  const cacheText =
    billing.activeRunCacheHitPct !== null ? `${billing.activeRunCacheHitPct}%` : "n/a";
  lines.push(
    `  cache hit (active run): ${cacheText} | last step: ${formatUsd(billing.lastStepCost)}`,
  );

  if (billing.estimatedColdPlannerWakeUsd !== undefined) {
    lines.push(`  est. cold planner wake: ~${formatUsd(billing.estimatedColdPlannerWakeUsd)}`);
  }
  if (billing.plannerOnlyEstimateUsd !== undefined) {
    lines.push(
      `  est. planner-only (token-equiv, rough): ~${formatUsd(billing.plannerOnlyEstimateUsd)}`,
    );
  }
  if (billing.anomaly) {
    lines.push(`  alert: ${billing.anomaly.text}`);
  }

  return lines.join("\n");
}
