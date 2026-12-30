import { describe, expect, test } from "bun:test";
import { roleColor } from "../src/core/tui-theme.ts";
import {
  buildPresetDialogOptions,
  classifyTuiEvent,
  formatFooterBadge,
  formatSidebarModel,
  isStatusPayload,
  phaseGlyph,
  phaseLabel,
  phaseRole,
  sameStatus,
  shortModelLabel,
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
  });

  test("formatSidebarModel reflects inactive and active states", () => {
    const inactive = formatSidebarModel(makeStatus(), "build");
    expect(inactive.active).toBe(false);
    expect(inactive.caption).toBe("inactive");

    const active = formatSidebarModel(
      makeStatus({ phase: "executor", executorSteps: 3, consecutiveFailures: 1 }),
      "orchestrator",
    );
    expect(active.active).toBe(true);
    expect(active.plannerLine).toBe("plan  gpt-6.2-sol#max");
    expect(active.executorLine).toBe("exec  deepseek-flash#high");
    expect(active.detailLine).toBe("steps 3/12 · fails 1/2");

    const review = formatSidebarModel(
      makeStatus({ phase: "planner_review", lastReviewReason: "2 consecutive failures" }),
      "orchestrator",
    );
    expect(review.detailLine).toBe("review: 2 consecutive failures");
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
  });

  test("buildPresetDialogOptions includes presets, custom, and reset", () => {
    const options = buildPresetDialogOptions(makeStatus());
    expect(options.length).toBe(4);
    expect(options[0]?.title).toBe("budget");
    expect(options[0]?.footer).toBe("deepseek-v4-pro#high -> deepseek-flash#high");
    expect(options[1]?.title).toBe("parity (active)");
    expect(options[2]?.value).toEqual({ kind: "custom" });
    expect(options[3]?.value).toEqual({ kind: "reset" });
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
});
