import { describe, expect, test } from "bun:test";
import {
  buildSessionScorecard,
  formatComparisonTable,
  formatScorecardMarkdown,
} from "../src/core/scorecard.ts";

describe("core scorecard", () => {
  test("computes role totals, warm hit %, cache busts, transitions, and subagents", () => {
    const card = buildSessionScorecard({
      label: "parity-run",
      pass: true,
      plannerRef: "openai/gpt-6.2-sol#high",
      executorRef: "deepseek/deepseek-flash#high",
      session: {
        id: "ses_demo",
        parentID: null,
        title: "Demo run",
        cost: 0.52,
        timeCreated: 1_000,
        timeUpdated: 11_000,
        timeIdle: 11_000,
      },
      subagents: [{ id: "sub_1", parentID: "ses_demo", agent: "explore", cost: 0.04 }],
      messages: [
        {
          id: "m1",
          seq: 1,
          type: "assistant",
          timeCreated: 1_000,
          timeUpdated: 2_000,
          data: {
            time: { created: 1_000, completed: 2_000 },
            model: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" },
            cost: 0.2,
            tokens: { input: 3, output: 50, reasoning: 10, cache: { read: 0, write: 10000 } },
          },
        },
        {
          id: "m2",
          seq: 2,
          type: "assistant",
          timeCreated: 2_500,
          timeUpdated: 3_500,
          data: {
            time: { created: 2_500, completed: 3_500 },
            model: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" },
            cost: 0.3,
            tokens: { input: 3, output: 50, reasoning: 10, cache: { read: 2000, write: 8000 } },
          },
        },
        {
          id: "m3",
          seq: 3,
          type: "model-switched",
          timeCreated: 3_600,
          timeUpdated: 3_600,
          data: {},
        },
        {
          id: "m4",
          seq: 4,
          type: "assistant",
          timeCreated: 4_000,
          timeUpdated: 5_000,
          data: {
            time: { created: 4_000, completed: 5_000 },
            model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
            cost: 0.01,
            tokens: { input: 1000, output: 80, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
        {
          id: "m5",
          seq: 5,
          type: "assistant",
          timeCreated: 5_500,
          timeUpdated: 6_500,
          data: {
            time: { created: 5_500, completed: 6_500 },
            model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
            cost: 0.01,
            tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 9900, write: 0 } },
          },
        },
      ],
      parts: [
        {
          messageID: "m1",
          ordinal: 0,
          type: "tool",
          timeCreated: 1_500,
          timeUpdated: 1_600,
          data: { name: "compress", state: { content: "ok" } },
        },
        {
          messageID: "m2",
          ordinal: 0,
          type: "tool",
          timeCreated: 3_000,
          timeUpdated: 3_100,
          data: { name: "exit_plan_mode", state: { content: "ok" } },
        },
        {
          messageID: "m4",
          ordinal: 0,
          type: "tool",
          timeCreated: 4_500,
          timeUpdated: 4_600,
          data: {
            name: "shell",
            state: { content: "[plan review] Automatic escalation to planner" },
          },
        },
      ],
    });

    expect(card.totalSteps).toBe(4);
    expect(card.roles.planner.steps).toBe(2);
    expect(card.roles.executor.steps).toBe(2);
    expect(card.subagentCount).toBe(1);
    expect(card.combinedCost).toBeCloseTo(0.56, 6);
    expect(card.wallMs).toBe(10_000);
    expect(card.activeMs).toBe(4_000);
    expect(card.waitMs).toBe(6_000);
    expect(card.exitPlanModeCount).toBe(1);
    expect(card.requestPlanReviewCount).toBe(0);
    expect(card.modelSwitchCount).toBe(1);
    expect(card.autoEscalationCount).toBe(1);
    expect(card.cacheBusts).toHaveLength(1);
    expect(card.cacheBusts[0]).toEqual({
      seq: 2,
      model: "openai/gpt-6.2-sol#max",
      hitPct: 20,
      cacheWrite: 8000,
      cost: 0.3,
      precedingTools: ["compress"],
    });
    expect(card.roles.executor.warmCacheHitPct).toBe(99);

    const md = formatScorecardMarkdown(card);
    expect(md).toContain("parity-run (ses_demo)");
    expect(md).toContain("prev=[compress]");

    const table = formatComparisonTable([card]);
    expect(table).toContain("| parity-run | 2/2 |");
    expect(table).toContain("| PASS |");
  });
});
