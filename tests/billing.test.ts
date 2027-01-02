import { describe, expect, test } from "bun:test";
import {
  computeSessionBilling,
  extractBillingMessages,
  extractModelPricing,
  formatCostReport,
  formatUsd,
  selectPricingTier,
  sumDescendantSessionCosts,
} from "../src/core/billing.ts";
import type { OrchestratorStatusPayload } from "../src/core/types.ts";

function makeStatus(overrides?: Partial<OrchestratorStatusPayload>): OrchestratorStatusPayload {
  return {
    sessionID: "ses_1",
    agent: "orchestrator",
    preset: "parity",
    planner: "openai/gpt-6.2-sol#high",
    executor: "deepseek/deepseek-flash#high",
    sameModel: false,
    phase: "executor",
    executorSteps: 4,
    consecutiveFailures: 0,
    handoffCount: 1,
    maxConsecutiveFailures: 2,
    reviewIntervalSteps: 45,
    presets: [],
    ...overrides,
  };
}

describe("core billing", () => {
  test("formatUsd formats zero, sub-cent, and standard dollar amounts", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(-1)).toBe("$0.00");
    expect(formatUsd(0.0031)).toBe("$0.003");
    expect(formatUsd(0.0099)).toBe("$0.010");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(1.234)).toBe("$1.23");
  });

  test("extractBillingMessages and extractModelPricing decode safely", () => {
    const msgs = extractBillingMessages([
      { type: "user", text: "hi" },
      {
        type: "assistant",
        model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
        cost: 0.22,
        tokens: { input: 3, output: 100, reasoning: 50, cache: { read: 0, write: 88000 } },
      },
      null,
    ]);
    expect(msgs.length).toBe(2);
    expect(msgs[1]?.model).toEqual({ providerID: "openai", id: "gpt-6.2-sol", variant: "high" });
    expect(msgs[1]?.tokens?.cache.write).toBe(88000);

    const pricing = extractModelPricing([
      {
        providerID: "openai",
        modelID: "gpt-6.2-sol",
        cost: [{ input: 2.0, output: 8.0, cache: { read: 0.2, write: 2.5 } }],
      },
      { providerID: "bad", id: "no-cost" },
    ]);
    expect(pricing).toEqual([
      {
        providerID: "openai",
        id: "gpt-6.2-sol",
        input: 2.0,
        output: 8.0,
        cacheRead: 0.2,
        cacheWrite: 2.5,
      },
    ]);
  });

  test("sumDescendantSessionCosts handles nested children and cycles", () => {
    const sessions = [
      { id: "root", cost: 1.0 },
      { id: "child1", parentID: "root", cost: 0.12 },
      { id: "grand1", parentID: "child1", cost: 0.03 },
      { id: "cycle", parentID: "grand1", cost: 0.01 },
      { id: "child1", parentID: "cycle", cost: 99 },
      { id: "other", parentID: "unrelated", cost: 5.0 },
    ];
    const sum = sumDescendantSessionCosts(sessions, "root");
    expect(sum.count).toBe(3);
    expect(sum.cost).toBeCloseTo(0.16, 6);
  });

  test("computeSessionBilling attributes roles, unified cache hit, estimates, and anomalies", () => {
    const pricing = [
      {
        providerID: "openai",
        id: "gpt-6.2-sol",
        input: 2.0,
        output: 8.0,
        cacheRead: 0.2,
        cacheWrite: 2.5,
      },
    ];
    const billing = computeSessionBilling({
      plannerRef: "openai/gpt-6.2-sol#high",
      executorRef: "deepseek/deepseek-flash#high",
      sameModel: false,
      subagentCost: 0.02,
      subagentCount: 1,
      pricing,
      messages: [
        {
          type: "assistant",
          model: { providerID: "zhipuai", id: "glm-5" },
          cost: 0.05,
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.22,
          tokens: { input: 3, output: 100, reasoning: 50, cache: { read: 0, write: 88000 } },
        },
        {
          type: "assistant",
          model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
          cost: 0.03,
          tokens: { input: 100000, output: 500, reasoning: 200, cache: { read: 5000, write: 0 } },
        },
        {
          type: "assistant",
          model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
          cost: 0.002,
          tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 99000, write: 0 } },
        },
      ],
    });
    expect(billing.other.steps).toBe(1);
    expect(billing.planner.steps).toBe(1);
    expect(billing.executor.steps).toBe(2);
    expect(billing.subagentCount).toBe(1);
    expect(billing.totalSteps).toBe(4);
    expect(billing.totalCost).toBeCloseTo(0.322, 6);
    expect(billing.activeRunRole).toBe("executor");
    expect(billing.activeRunCacheHitPct).toBe(99);
    expect(billing.lastStepCost).toBeCloseTo(0.002, 6);
    expect(billing.estimatedColdPlannerWakeUsd).toBeGreaterThan(0);
    expect(billing.plannerOnlyEstimateUsd).toBeGreaterThan(billing.totalCost);
    expect(billing.anomaly).toBeUndefined();

    const busted = computeSessionBilling({
      plannerRef: "openai/gpt-6.2-sol#high",
      executorRef: "deepseek/deepseek-flash#high",
      sameModel: false,
      messages: [
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.2,
          tokens: { input: 3, output: 50, reasoning: 0, cache: { read: 0, write: 80000 } },
        },
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.2,
          tokens: { input: 3, output: 50, reasoning: 0, cache: { read: 10000, write: 70000 } },
        },
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.2,
          tokens: { input: 3, output: 50, reasoning: 0, cache: { read: 10000, write: 70000 } },
        },
      ],
    });
    expect(busted.activeRunCacheHitPct).toBe(12);
    expect(busted.anomaly?.severity).toBe("warn");
    expect(busted.anomaly?.text).toContain("prefix busted");

    const overBudget = computeSessionBilling({
      plannerRef: "openai/gpt-6.2-sol#high",
      executorRef: "deepseek/deepseek-flash#high",
      sameModel: false,
      sessionCostWarnUsd: 0.5,
      messages: [
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.6,
          tokens: { input: 3, output: 50, reasoning: 0, cache: { read: 0, write: 90000 } },
        },
      ],
    });
    expect(overBudget.anomaly?.severity).toBe("bad");
    expect(overBudget.anomaly?.text).toContain("budget");

    const cwSpike = computeSessionBilling({
      plannerRef: "openai/gpt-6.2-sol#high",
      executorRef: "deepseek/deepseek-flash#high",
      sameModel: false,
      messages: [
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
          cost: 0.22,
          tokens: { input: 3, output: 50, reasoning: 0, cache: { read: 5000, write: 85000 } },
        },
      ],
    });
    expect(cwSpike.anomaly?.severity).toBe("warn");
    expect(cwSpike.anomaly?.text).toContain("cache write");

    const report = formatCostReport(makeStatus(), billing);
    expect(report).toContain("Orchestrator cost — parity");
    expect(report).toContain("planner:");
    expect(report).toContain("executor:");
    expect(report).toContain("subagent:");
    expect(report).toContain("providers:");
    expect(report).toContain("cache hit (active run): 99%");
    expect(report).toContain("est. cold planner wake:");
  });

  test("extractModelPricing and selectPricingTier handle context-tiered pricing", () => {
    const pricing = extractModelPricing([
      {
        providerID: "openai",
        modelID: "tiered-model",
        cost: [
          {
            tier: { type: "context", size: 272000 },
            input: 16.0,
            output: 60.0,
            cache: { read: 0.8, write: 20.0 },
          },
          {
            tier: { type: "unknown", size: 999999 },
            input: 99,
            output: 99,
            cache: { read: 99, write: 99 },
          },
          { input: 8.0, output: 40.0, cache: { read: 0.4, write: 10.0 } },
        ],
      },
    ]);
    expect(pricing).toHaveLength(1);
    const model = pricing[0];
    expect(model?.input).toBe(8.0);
    expect(model?.tiers).toEqual([
      { minContext: 0, input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
      { minContext: 272000, input: 16.0, output: 60.0, cacheRead: 0.8, cacheWrite: 20.0 },
    ]);

    if (!model) throw new Error("Expected parsed tiered model");
    expect(selectPricingTier(model, 272000)).toEqual({
      input: 8.0,
      output: 40.0,
      cacheRead: 0.4,
      cacheWrite: 10.0,
    });
    expect(selectPricingTier(model, 272001)).toEqual({
      input: 16.0,
      output: 60.0,
      cacheRead: 0.8,
      cacheWrite: 20.0,
    });

    const billing = computeSessionBilling({
      plannerRef: "openai/tiered-model#xhigh",
      executorRef: "deepseek/fast#high",
      sameModel: false,
      pricing,
      messages: [
        {
          type: "assistant",
          model: { providerID: "deepseek", id: "fast", variant: "high" },
          cost: 0.02,
          tokens: { input: 200_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "assistant",
          model: { providerID: "deepseek", id: "fast", variant: "high" },
          cost: 0.04,
          tokens: {
            input: 100_000,
            output: 1_000,
            reasoning: 0,
            cache: { read: 200_000, write: 0 },
          },
        },
      ],
    });
    const expectedWake = (301_000 / 1_000_000) * 20.0;
    expect(billing.estimatedColdPlannerWakeUsd).toBeCloseTo(expectedWake, 6);
    const step1 = (200_000 / 1_000_000) * 8.0 + (1_000 / 1_000_000) * 40.0;
    const step2 =
      (100_000 / 1_000_000) * 16.0 + (200_000 / 1_000_000) * 0.8 + (1_000 / 1_000_000) * 60.0;
    expect(billing.plannerOnlyEstimateUsd).toBeCloseTo(step1 + step2, 6);
  });

  test("same-base planner and executor classify third variant as other", () => {
    const billing = computeSessionBilling({
      plannerRef: "provider/m#max",
      executorRef: "provider/m#high",
      sameModel: false,
      messages: [
        {
          type: "assistant",
          model: { providerID: "provider", id: "m", variant: "max" },
          cost: 0.1,
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "assistant",
          model: { providerID: "provider", id: "m", variant: "high" },
          cost: 0.05,
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        {
          type: "assistant",
          model: { providerID: "provider", id: "m", variant: "medium" },
          cost: 0.02,
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      ],
    });
    expect(billing.planner.steps).toBe(1);
    expect(billing.executor.steps).toBe(1);
    expect(billing.other.steps).toBe(1);
    expect(billing.other.cost).toBeCloseTo(0.02, 6);
  });
});
