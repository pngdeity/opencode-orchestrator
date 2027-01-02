import { describe, expect, test } from "bun:test";
import { computeSessionBilling } from "../src/core/billing.ts";
import { roleColor } from "../src/core/tui-theme.ts";
import {
  buildCatalogModelOptions,
  buildPresetDialogOptions,
  classifyTuiEvent,
  detectEscalationToast,
  extractCatalogModels,
  formatFooterBadge,
  formatSidebarModel,
  isStatusPayload,
  nextPollDelayMs,
  phaseGlyph,
  phaseLabel,
  phaseRole,
  sameStatus,
  shortModelLabel,
  shouldPollRefresh,
} from "../src/core/tui-view.ts";
import type { OrchestratorStatusPayload } from "../src/core/types.ts";

function makeStatus(overrides?: Partial<OrchestratorStatusPayload>): OrchestratorStatusPayload {
  return {
    sessionID: "ses_1",
    agent: "orchestrator",
    preset: "parity",
    planner: "openai/gpt-6.2-sol#max",
    executor: "deepseek/deepseek-flash#high",
    sameModel: false,
    phase: "planner",
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: 0,
    maxConsecutiveFailures: 2,
    reviewIntervalSteps: 12,
    presets: [
      {
        name: "budget",
        description: "Low cost",
        planner: "deepseek/deepseek-v4-pro#high",
        executor: "deepseek/deepseek-flash#high",
      },
      {
        name: "parity",
        description: "Parity value",
        planner: "openai/gpt-6.2-sol#max",
        executor: "deepseek/deepseek-flash#high",
      },
    ],
    ...overrides,
  };
}

describe("core tui-theme", () => {
  test("roleColor resolves tokens and handles missing theme gracefully", () => {
    const theme = {
      text: {
        base: "base-tok",
        muted: "muted-tok",
        subtle: "subtle-tok",
        feedback: {
          success: { base: "ok-tok" },
          warning: { base: "warn-tok" },
          error: { base: "bad-tok" },
          info: { base: "info-tok" },
        },
      },
    };
    expect(roleColor(theme, "text")).toBe("base-tok");
    expect(roleColor(theme, "muted")).toBe("muted-tok");
    expect(roleColor(theme, "subtle")).toBe("subtle-tok");
    expect(roleColor(theme, "ok")).toBe("ok-tok");
    expect(roleColor(theme, "warn")).toBe("warn-tok");
    expect(roleColor(theme, "bad")).toBe("bad-tok");
    expect(roleColor(theme, "info")).toBe("info-tok");
    expect(roleColor(undefined, "ok")).toBeUndefined();
    expect(roleColor({}, "warn")).toBeUndefined();
  });
});

describe("core tui-view", () => {
  test("phase helpers encode phase and same-model bypass", () => {
    expect(phaseGlyph("planner", false)).toBe("○");
    expect(phaseGlyph("executor", false)).toBe("●");
    expect(phaseGlyph("planner_review", false)).toBe("◐");
    expect(phaseGlyph("executor", true)).toBe("·");

    expect(phaseRole("planner", false)).toBe("info");
    expect(phaseRole("executor", false)).toBe("ok");
    expect(phaseRole("planner_review", false)).toBe("warn");
    expect(phaseRole("planner", true)).toBe("muted");

    expect(phaseLabel("planner", false)).toBe("PLAN");
    expect(phaseLabel("executor", false)).toBe("EXEC");
    expect(phaseLabel("planner_review", false)).toBe("REVIEW");
    expect(phaseLabel("executor", true)).toBe("DIRECT");
  });

  test("shortModelLabel strips provider prefix", () => {
    expect(shortModelLabel("openai/gpt-6.2-sol#max")).toBe("gpt-6.2-sol#max");
    expect(shortModelLabel("gpt-6.2-sol")).toBe("gpt-6.2-sol");
    expect(shortModelLabel("openai/")).toBe("openai/");
  });

  test("formatFooterBadge hides on non-orchestrator agents and formats each phase", () => {
    const status = makeStatus();
    expect(formatFooterBadge(null, "orchestrator")).toBeNull();
    expect(formatFooterBadge(status, "build")).toBeNull();
    expect(formatFooterBadge(status, "YOLO")).toBeNull();

    expect(formatFooterBadge(status, "orchestrator")).toEqual({
      role: "info",
      text: "○ orch:parity PLAN",
    });

    expect(
      formatFooterBadge(makeStatus({ phase: "executor", executorSteps: 4 }), "orchestrator"),
    ).toEqual({
      role: "ok",
      text: "● orch:parity EXEC 4/12",
    });

    expect(
      formatFooterBadge(
        makeStatus({ phase: "executor", executorSteps: 4, reviewIntervalSteps: 0 }),
        "orchestrator",
      ),
    ).toEqual({
      role: "ok",
      text: "● orch:parity EXEC 4",
    });

    expect(formatFooterBadge(makeStatus({ phase: "planner_review" }), "orchestrator")).toEqual({
      role: "warn",
      text: "◐ orch:parity REVIEW",
    });

    expect(
      formatFooterBadge(makeStatus({ preset: "budget", sameModel: true }), "orchestrator"),
    ).toEqual({
      role: "muted",
      text: "· orch:budget DIRECT",
    });

    expect(formatFooterBadge(status, "orchestrator", "ses_1")).toEqual({
      role: "info",
      text: "○ orch:parity PLAN",
    });
    expect(formatFooterBadge(status, "orchestrator", "ses_other")).toBeNull();
    expect(formatFooterBadge(makeStatus({ sessionID: "" }), "orchestrator", "ses_other")).toEqual({
      role: "info",
      text: "○ orch:parity PLAN",
    });
  });

  test("formatSidebarModel reflects inactive and active states", () => {
    const inactive = formatSidebarModel(makeStatus(), "build");
    expect(inactive.active).toBe(false);
    expect(inactive.caption).toBe("inactive");

    const wrongSession = formatSidebarModel(makeStatus(), "orchestrator", "ses_other");
    expect(wrongSession.active).toBe(false);
    expect(wrongSession.caption).toBe("inactive");

    const active = formatSidebarModel(
      makeStatus({ phase: "executor", executorSteps: 3, consecutiveFailures: 1 }),
      "orchestrator",
    );
    expect(active.active).toBe(true);
    expect(active.plannerLine).toBe("plan  gpt-6.2-sol#max");
    expect(active.executorLine).toBe("exec  deepseek-flash#high");
    expect(active.detailLine).toBe("steps 3/12 · fails 1/2");

    const pending = formatSidebarModel(
      makeStatus({ phase: "executor", executorSteps: 3, pendingSwitch: true }),
      "orchestrator",
    );
    expect(pending.detailLine).toBe("steps 3/12 · fails 0/2 · switch pending");

    const review = formatSidebarModel(
      makeStatus({ phase: "planner_review", lastReviewReason: "2 consecutive failures" }),
      "orchestrator",
    );
    expect(review.detailLine).toBe("review: 2 consecutive failures");

    const billing = computeSessionBilling({
      plannerRef: "openai/gpt-6.2-sol#max",
      executorRef: "deepseek/deepseek-flash#high",
      sameModel: false,
      subagentCost: 0.01,
      subagentCount: 1,
      sessionCostWarnUsd: 0.2,
      messages: [
        {
          type: "assistant",
          model: { providerID: "openai", id: "gpt-6.2-sol", variant: "max" },
          cost: 0.22,
          tokens: { input: 3, output: 100, reasoning: 0, cache: { read: 0, write: 80000 } },
        },
        {
          type: "assistant",
          model: { providerID: "deepseek", id: "deepseek-flash", variant: "high" },
          cost: 0.002,
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 99000, write: 0 } },
        },
      ],
    });
    const withBilling = formatSidebarModel(
      makeStatus({ phase: "executor", executorSteps: 3, scopedToSession: true }),
      "orchestrator",
      "ses_1",
      billing,
    );
    expect(withBilling.caption).toBe("parity (session)");
    expect(withBilling.plannerLine).toBe("plan  gpt-6.2-sol#max  $0.22 (1)");
    expect(withBilling.executorLine).toBe("exec  deepseek-flash#high  $0.002 (1)");
    expect(withBilling.billingLine).toBe("last $0.002 · sub $0.01");
    expect(withBilling.anomaly?.role).toBe("bad");
  });

  test("sameStatus deduplicates identical snapshots and detects changes", () => {
    const a = makeStatus();
    const b = makeStatus();
    expect(sameStatus(a, b)).toBe(true);
    expect(sameStatus(null, null)).toBe(true);
    expect(sameStatus(a, null)).toBe(false);
    expect(sameStatus(a, makeStatus({ executorSteps: 1 }))).toBe(false);
    expect(sameStatus(a, makeStatus({ preset: "frontier" }))).toBe(false);
    expect(sameStatus(a, makeStatus({ lastReviewReason: "changed" }))).toBe(false);
    expect(sameStatus(a, makeStatus({ pendingSwitch: true }))).toBe(false);
    expect(sameStatus(a, makeStatus({ scopedToSession: true }))).toBe(false);
    expect(sameStatus(a, makeStatus({ sessionCostWarnUsd: 1.5 }))).toBe(false);
    expect(
      sameStatus(
        a,
        makeStatus({
          presets: [
            {
              name: "budget",
              description: "Low cost",
              planner: "deepseek/deepseek-v4-pro#high",
              executor: "deepseek/deepseek-flash#high",
              reviewIntervalSteps: 25,
            },
            {
              name: "parity",
              description: "Parity value",
              planner: "openai/gpt-6.2-sol#max",
              executor: "deepseek/deepseek-flash#high",
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      sameStatus(
        a,
        makeStatus({
          presets: [
            {
              name: "budget",
              description: "Updated",
              planner: "deepseek/deepseek-v4-pro#high",
              executor: "deepseek/deepseek-flash#high",
            },
            {
              name: "parity",
              description: "Parity value",
              planner: "openai/gpt-6.2-sol#max",
              executor: "deepseek/deepseek-flash#high",
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  test("buildPresetDialogOptions includes presets, reviewIntervalSteps, custom, and reset", () => {
    const options = buildPresetDialogOptions(
      makeStatus({
        presets: [
          {
            name: "budget",
            description: "Low cost",
            planner: "deepseek/deepseek-v4-pro#high",
            executor: "deepseek/deepseek-flash#high",
            reviewIntervalSteps: 25,
          },
          {
            name: "manual",
            description: "Manual",
            planner: "openai/gpt-6.2-sol#high",
            executor: "deepseek/deepseek-flash#high",
            reviewIntervalSteps: 0,
          },
          {
            name: "parity",
            description: "Parity value",
            planner: "openai/gpt-6.2-sol#max",
            executor: "deepseek/deepseek-flash#high",
          },
        ],
      }),
    );
    expect(options.length).toBe(7);
    expect(options[0]?.title).toBe("budget");
    expect(options[0]?.footer).toBe("deepseek-v4-pro#high -> deepseek-flash#high · review 25");
    expect(options[1]?.footer).toBe("gpt-6.2-sol#high -> deepseek-flash#high · manual review");
    expect(options[2]?.title).toBe("parity (active)");
    expect(options[2]?.footer).toBe("gpt-6.2-sol#max -> deepseek-flash#high");
    expect(options[3]?.value).toEqual({ kind: "session_preset" });
    expect(options[4]?.value).toEqual({ kind: "custom" });
    expect(options[5]?.value).toEqual({ kind: "cost" });
    expect(options[6]?.value).toEqual({ kind: "reset" });
  });

  test("extractCatalogModels, buildCatalogModelOptions, and detectEscalationToast", () => {
    const models = extractCatalogModels([
      {
        providerID: "openai",
        modelID: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        enabled: true,
        variants: [{ id: "high" }, { id: "max" }],
        cost: [{ input: 2, output: 8 }],
      },
      { providerID: "disabled", id: "x", enabled: false },
    ]);
    expect(models.length).toBe(1);
    const opts = buildCatalogModelOptions(models, "openai/gpt-6.2-sol#high");
    expect(opts.map((o) => o.title)).toEqual([
      "openai/gpt-6.2-sol",
      "openai/gpt-6.2-sol#high (current)",
      "openai/gpt-6.2-sol#max",
      "Type custom model ref...",
    ]);
    expect(opts[0]?.footer).toBe("$2/$8 /1M");

    const exec = makeStatus({ phase: "executor" });
    const rev = makeStatus({ phase: "planner_review", lastReviewReason: "2 failures" });
    expect(detectEscalationToast(exec, rev)).toEqual({
      title: "Orchestrator Escalated",
      message: "2 failures",
    });
    expect(
      detectEscalationToast(exec, makeStatus({ sessionID: "other", phase: "planner_review" })),
    ).toBeNull();
    expect(detectEscalationToast(rev, exec)).toBeNull();
  });

  test("isStatusPayload and classifyTuiEvent behave purely", () => {
    const payload = makeStatus();
    expect(isStatusPayload(payload)).toBe(true);
    expect(isStatusPayload(null)).toBe(false);
    expect(isStatusPayload({ phase: "planner" })).toBe(false);

    expect(classifyTuiEvent({ type: "rpc.orchestrator.changed", data: payload }, "ses_1")).toEqual({
      kind: "publish",
      status: payload,
    });
    expect(
      classifyTuiEvent({ type: "rpc.orchestrator.changed", data: payload }, "ses_other"),
    ).toEqual({ kind: "ignore" });
    expect(classifyTuiEvent({ type: "session.agent.selected" }, "ses_1")).toEqual({
      kind: "refresh",
    });
    expect(classifyTuiEvent({ type: "unrelated" }, "ses_1")).toEqual({ kind: "ignore" });
  });

  test("nextPollDelayMs applies capped exponential backoff", () => {
    expect(nextPollDelayMs(0)).toBe(3_000);
    expect(nextPollDelayMs(-1)).toBe(3_000);
    expect(nextPollDelayMs(1)).toBe(6_000);
    expect(nextPollDelayMs(2)).toBe(12_000);
    expect(nextPollDelayMs(3)).toBe(24_000);
    expect(nextPollDelayMs(5)).toBe(24_000);
  });

  test("shouldPollRefresh recovers from null status/errors and tracks sessions", () => {
    const status = makeStatus({ sessionID: "ses_1" });
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_1",
        activeSessionID: "ses_1",
        activeAgent: "orchestrator",
        status: null,
        consecutiveErrors: 1,
      }),
    ).toBe(true);
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_1",
        activeSessionID: "ses_1",
        activeAgent: "YOLO",
        status,
        consecutiveErrors: 2,
      }),
    ).toBe(true);
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_2",
        activeSessionID: "ses_1",
        activeAgent: "YOLO",
        status,
        consecutiveErrors: 0,
      }),
    ).toBe(true);
    expect(
      shouldPollRefresh({
        currentSessionID: undefined,
        activeSessionID: "ses_1",
        activeAgent: undefined,
        status,
        consecutiveErrors: 0,
      }),
    ).toBe(true);
    expect(
      shouldPollRefresh({
        currentSessionID: undefined,
        activeSessionID: undefined,
        activeAgent: undefined,
        status: null,
        consecutiveErrors: 0,
      }),
    ).toBe(false);
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_1",
        activeSessionID: "ses_1",
        activeAgent: "YOLO",
        status,
        consecutiveErrors: 0,
      }),
    ).toBe(false);
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_1",
        activeSessionID: "ses_1",
        activeAgent: "orchestrator",
        status,
        consecutiveErrors: 0,
      }),
    ).toBe(true);
    expect(
      shouldPollRefresh({
        currentSessionID: "ses_2",
        activeSessionID: "ses_2",
        activeAgent: "YOLO",
        status,
        consecutiveErrors: 0,
      }),
    ).toBe(true);
  });
});
