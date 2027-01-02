import { describe, expect, test } from "bun:test";
import { classifyServerEvent, extractExitCode } from "../src/core/commands.ts";
import {
  classifyToolFailure,
  classifyToolFailureKind,
  classifyToolOutcome,
  clearSessionScope,
  initialState,
  keysToEvict,
  onExecutorContextStep,
  onExecutorToolAfter,
  onExitPlanMode,
  onRequestPlanReview,
  onTurnCompleted,
  onUserPrompt,
  parseStoredState,
  serializeState,
  withSessionScope,
} from "../src/core/state.ts";

describe("core state machine", () => {
  test("full planner -> executor -> planner_review -> executor lifecycle", () => {
    const s0 = initialState(1);
    expect(s0.phase).toBe("planner");
    expect(s0.handoffCount).toBe(0);

    const s1 = onExitPlanMode(s0, "Step 1: edit a.ts", 2);
    expect(s1.phase).toBe("executor");
    expect(s1.activePlan).toBe("Step 1: edit a.ts");
    expect(s1.handoffCount).toBe(1);
    expect(s1.executorSteps).toBe(0);

    const s2 = onExecutorContextStep(s1, 3);
    expect(s2.executorSteps).toBe(1);

    const s3 = onRequestPlanReview(s2, "unexpected API", 4);
    expect(s3.phase).toBe("planner_review");
    expect(s3.lastReviewReason).toBe("unexpected API");
    expect(s3.activePlan).toBe("Step 1: edit a.ts");

    const s4 = onExitPlanMode(s3, "Updated plan", 5);
    expect(s4.phase).toBe("executor");
    expect(s4.handoffCount).toBe(2);
    expect(s4.lastReviewReason).toBeUndefined();
  });

  test("parseStoredState and serializeState roundtrip cleanly", () => {
    const state = onRequestPlanReview(onExitPlanMode(initialState(1), "plan A", 2), "reason", 3);
    expect(parseStoredState(serializeState(state))).toEqual(state);
    const nudged = { ...onExitPlanMode(initialState(1), "plan B", 2), lastWrapUpStep: 4 };
    expect(parseStoredState(serializeState(nudged))).toEqual(nudged);
    const scoped = withSessionScope(
      nudged,
      { activePreset: "budget", overrides: { executor: "google/gemini-helium#high" } },
      3,
    );
    expect(parseStoredState(serializeState(scoped))).toEqual(scoped);
    const afterTransition = onTurnCompleted(onExitPlanMode(scoped, "p2", 4), 5);
    expect(afterTransition.sessionPreset).toBe("budget");
    expect(afterTransition.sessionOverrides?.executor).toBe("google/gemini-helium#high");
    const cleared = clearSessionScope(afterTransition, 6);
    expect(cleared.sessionPreset).toBeUndefined();
    expect(cleared.sessionOverrides).toBeUndefined();
    const withBenign = { ...onExitPlanMode(initialState(1), "plan B", 2), benignFailures: 2 };
    expect(parseStoredState(serializeState(withBenign))).toEqual(withBenign);
    const withTracked: typeof withBenign = {
      ...withBenign,
      lastFailureSource: "shell",
      handoffFailures: 3,
    };
    expect(parseStoredState(serializeState(withTracked))).toEqual(withTracked);
    expect(onExitPlanMode(withTracked, "plan C", 3).benignFailures).toBeUndefined();
    expect(onExitPlanMode(withTracked, "plan C", 3).lastFailureSource).toBeUndefined();
    expect(onExitPlanMode(withTracked, "plan C", 3).handoffFailures).toBeUndefined();
    expect(onRequestPlanReview(withTracked, "reason", 3).lastFailureSource).toBeUndefined();
    expect(onRequestPlanReview(withTracked, "reason", 3).handoffFailures).toBeUndefined();
    expect(onTurnCompleted(withTracked, 3).lastFailureSource).toBeUndefined();
    expect(onTurnCompleted(withTracked, 3).handoffFailures).toBeUndefined();
    expect(onUserPrompt(withTracked, 3).next.lastFailureSource).toBeUndefined();
    expect(onUserPrompt(withTracked, 3).next.handoffFailures).toBeUndefined();
    expect(parseStoredState({ phase: "invalid" })).toBeNull();
    expect(parseStoredState(null)).toBeNull();
  });

  test("keysToEvict computes LRU eviction keys purely", () => {
    expect(keysToEvict(["a", "b"], "c", 3)).toEqual([]);
    expect(keysToEvict(["a", "b", "c"], "d", 3)).toEqual(["a"]);
    expect(keysToEvict(["a", "b", "c"], "b", 3)).toEqual([]);
    expect(keysToEvict(["a", "b", "c", "d"], "e", 2)).toEqual(["a", "b", "c"]);
  });

  test("escalates after max consecutive failures and resets on passing tool", () => {
    const limits = { maxConsecutiveFailures: 2, reviewIntervalSteps: 12 };
    let state = onExitPlanMode(initialState(1), "plan", 2);

    const firstFail = onExecutorToolAfter(state, true, limits, 3);
    expect(firstFail.escalate).toBe(false);
    expect(firstFail.next.consecutiveFailures).toBe(1);
    state = firstFail.next;

    const pass = onExecutorToolAfter(state, false, limits, 4);
    expect(pass.escalate).toBe(false);
    expect(pass.next.consecutiveFailures).toBe(0);
    state = pass.next;

    const fail1 = onExecutorToolAfter(state, true, limits, 5);
    expect(fail1.escalate).toBe(false);
    const fail2 = onExecutorToolAfter(fail1.next, true, limits, 6);
    expect(fail2.escalate).toBe(true);
    expect(fail2.next.phase).toBe("planner_review");
    expect(fail2.reason).toContain("2 consecutive");
  });

  test("emits one soft wrap-up nudge at step N-1 and escalates at step N", () => {
    const limits = { maxConsecutiveFailures: 2, reviewIntervalSteps: 3 };
    let state = onExitPlanMode(initialState(1), "plan", 2);
    state = onExecutorContextStep(state, 3);
    state = onExecutorContextStep(state, 4);

    const nudge = onExecutorToolAfter(state, false, limits, 5);
    expect(nudge.escalate).toBe(false);
    expect(nudge.wrapUpNudge).toBe(true);
    expect(nudge.next.lastWrapUpStep).toBe(2);

    const noRepeat = onExecutorToolAfter(nudge.next, false, limits, 6);
    expect(noRepeat.escalate).toBe(false);
    expect(noRepeat.wrapUpNudge).toBeUndefined();

    const step3 = onExecutorContextStep(noRepeat.next, 7);
    const outcome = onExecutorToolAfter(step3, false, limits, 8);
    expect(outcome.escalate).toBe(true);
    expect(outcome.next.phase).toBe("planner_review");
    expect(outcome.next.executorSteps).toBe(0);
    expect(outcome.next.lastWrapUpStep).toBeUndefined();
    expect(outcome.reason).toContain("3 executor steps");

    const oneStep = onExecutorContextStep(onExitPlanMode(initialState(1), "plan", 2), 3);
    const immediate = onExecutorToolAfter(
      oneStep,
      false,
      { maxConsecutiveFailures: 2, reviewIntervalSteps: 1 },
      4,
    );
    expect(immediate.escalate).toBe(true);
    expect(immediate.wrapUpNudge).toBeUndefined();
  });

  test("user prompt interrupts executor into planner_review", () => {
    const execState = onExitPlanMode(initialState(1), "plan", 2);
    const interrupted = onUserPrompt(execState, 3);
    expect(interrupted.interruptedExecutor).toBe(true);
    expect(interrupted.next.phase).toBe("planner_review");
    expect(interrupted.next.lastReviewReason).toBe("mid-turn user message");

    const fromPlanner = onUserPrompt(initialState(4), 5);
    expect(fromPlanner.interruptedExecutor).toBe(false);
    expect(fromPlanner.next.phase).toBe("planner");
  });

  test("preserves shell failure streaks across reads/edits and caps total handoff failures", () => {
    expect(classifyToolOutcome("shell", "completed", "ok", 0)).toBe("shell_ok");
    expect(classifyToolOutcome("shell", "completed", "fail", 1)).toBe("shell_err");
    expect(classifyToolOutcome("read", "completed", "contents")).toBe("probe_ok");
    expect(classifyToolOutcome("read", "error", "ENOENT")).toBe("benign_err");
    expect(classifyToolOutcome("edit", "completed", "ok")).toBe("edit_ok");
    expect(classifyToolOutcome("edit", "error", "boom")).toBe("tool_err");
    expect(classifyToolOutcome("exit_plan_mode", "error", "boom")).toBe("probe_ok");

    const limits = { maxConsecutiveFailures: 2, reviewIntervalSteps: 20 };

    // B3 regression: shell_err -> probe_ok -> shell_err escalates
    let s = onExitPlanMode(initialState(1), "plan", 2);
    s = onExecutorToolAfter(s, "shell_err", limits, 3).next;
    expect(s.consecutiveFailures).toBe(1);
    expect(s.lastFailureSource).toBe("shell");
    s = onExecutorToolAfter(s, "probe_ok", limits, 4).next;
    expect(s.consecutiveFailures).toBe(1);
    expect(s.lastFailureSource).toBe("shell");
    const b3Esc = onExecutorToolAfter(s, "shell_err", limits, 5);
    expect(b3Esc.escalate).toBe(true);
    expect(b3Esc.reason).toContain("2 consecutive tool/verification failures");

    // shell_err -> probe_ok -> edit_ok -> shell_err escalates
    s = onExitPlanMode(initialState(10), "plan", 11);
    s = onExecutorToolAfter(s, "shell_err", limits, 12).next;
    s = onExecutorToolAfter(s, "probe_ok", limits, 13).next;
    s = onExecutorToolAfter(s, "edit_ok", limits, 14).next;
    expect(s.consecutiveFailures).toBe(1);
    expect(s.lastFailureSource).toBe("shell");
    expect(onExecutorToolAfter(s, "shell_err", limits, 15).escalate).toBe(true);

    // shell_err -> edit_ok -> shell_ok resets consecutiveFailures
    s = onExitPlanMode(initialState(20), "plan", 21);
    s = onExecutorToolAfter(s, "shell_err", limits, 22).next;
    s = onExecutorToolAfter(s, "edit_ok", limits, 23).next;
    s = onExecutorToolAfter(s, "shell_ok", limits, 24).next;
    expect(s.consecutiveFailures).toBe(0);
    expect(s.lastFailureSource).toBeUndefined();
    expect(s.handoffFailures).toBe(1);

    // tool_err -> probe_ok -> edit_ok resets consecutiveFailures
    s = onExitPlanMode(initialState(30), "plan", 31);
    s = onExecutorToolAfter(s, "tool_err", limits, 32).next;
    s = onExecutorToolAfter(s, "probe_ok", limits, 33).next;
    expect(s.consecutiveFailures).toBe(1);
    s = onExecutorToolAfter(s, "edit_ok", limits, 34).next;
    expect(s.consecutiveFailures).toBe(0);
    expect(s.lastFailureSource).toBeUndefined();

    // 4 non-consecutive shell_errs in one handoff triggers thrash escalation
    s = onExitPlanMode(initialState(40), "plan", 41);
    for (let i = 0; i < 3; i++) {
      s = onExecutorToolAfter(s, "shell_err", limits, 42 + i * 2).next;
      s = onExecutorToolAfter(s, "shell_ok", limits, 43 + i * 2).next;
      expect(s.consecutiveFailures).toBe(0);
      expect(s.handoffFailures).toBe(i + 1);
    }
    const thrash = onExecutorToolAfter(s, "shell_err", limits, 50);
    expect(thrash.escalate).toBe(true);
    expect(thrash.reason).toBe("4 total tool/verification failures in this handoff");
    expect(thrash.next.handoffFailures).toBeUndefined();
  });

  test("distinguishes benign probe errors from substantive failures", () => {
    expect(classifyToolFailureKind("read", "error", "ENOENT")).toBe("benign");
    expect(classifyToolFailureKind("webfetch", "error", "404")).toBe("benign");
    expect(classifyToolFailureKind("serena.get_symbols_overview", "error", "not found")).toBe(
      "benign",
    );
    expect(classifyToolFailureKind("github.create_issue", "error", "403")).toBe("substantive");
    expect(classifyToolFailureKind("edit", "error", "failed")).toBe("substantive");
    expect(classifyToolFailureKind("shell", "completed", "ok", 1)).toBe("substantive");
    expect(classifyToolFailureKind("exit_plan_mode", "error", "boom")).toBe("none");

    const limits = { maxConsecutiveFailures: 2, reviewIntervalSteps: 20 };
    let state = onExitPlanMode(initialState(1), "plan", 2);

    const b1 = onExecutorToolAfter(state, "benign", limits, 3);
    expect(b1.escalate).toBe(false);
    expect(b1.next.benignFailures).toBe(1);
    expect(b1.next.consecutiveFailures).toBe(0);
    const b2 = onExecutorToolAfter(b1.next, "benign", limits, 4);
    expect(b2.escalate).toBe(false);
    expect(b2.next.benignFailures).toBe(2);

    const b3 = onExecutorToolAfter(b2.next, "benign", limits, 5);
    expect(b3.escalate).toBe(false);
    const b4 = onExecutorToolAfter(b3.next, "benign", limits, 6);
    expect(b4.escalate).toBe(true);
    expect(b4.reason).toBe("4 consecutive read/search tool errors");
    expect(b4.next.benignFailures).toBeUndefined();

    state = onExitPlanMode(initialState(10), "plan2", 11);
    const s1 = onExecutorToolAfter(state, "substantive", limits, 12);
    expect(s1.escalate).toBe(false);
    expect(s1.next.consecutiveFailures).toBe(1);
    const bMid = onExecutorToolAfter(s1.next, "benign", limits, 13);
    expect(bMid.escalate).toBe(false);
    expect(bMid.next.consecutiveFailures).toBe(1);
    expect(bMid.next.benignFailures).toBe(1);
    const s2 = onExecutorToolAfter(bMid.next, "substantive", limits, 14);
    expect(s2.escalate).toBe(true);
    expect(s2.reason).toContain("2 consecutive tool/verification failures");
  });

  test("classifyToolFailure ignores control tools and detects nonzero shell exits", () => {
    expect(classifyToolFailure("exit_plan_mode", "error", "boom")).toBe(false);
    expect(classifyToolFailure("request_plan_review", "error", "boom")).toBe(false);
    expect(classifyToolFailure("edit", "error", "failed")).toBe(true);
    expect(classifyToolFailure("shell", "completed", "Command exited with code 0.\nok")).toBe(
      false,
    );
    expect(classifyToolFailure("shell", "completed", "Command exited with code 1.\nfail")).toBe(
      true,
    );
    expect(classifyToolFailure("bash", "completed", "exit status 2")).toBe(true);
    expect(classifyToolFailure("read", "completed", "Command exited with code 1.")).toBe(false);
    expect(classifyToolFailure("shell", "completed", "[FAIL] FAILURES:\n 0 pass\n 1 fail", 1)).toBe(
      true,
    );
    expect(classifyToolFailure("shell", "completed", "Command exited with code 1.", 0)).toBe(false);
  });

  test("extractExitCode reads flat, nested, and output exit codes", () => {
    expect(extractExitCode("completed", { metadata: { exit: 1 } })).toBe(1);
    expect(extractExitCode("completed", { metadata: { metadata: { exit: 2 } } })).toBe(2);
    expect(extractExitCode("completed", { metadata: { exit: 0 } })).toBe(0);
    expect(extractExitCode("completed", { output: { exitCode: 3 } })).toBe(3);
    expect(extractExitCode("completed", { content: "ok" })).toBeUndefined();
    expect(extractExitCode("error", { metadata: { exit: 1 } })).toBeUndefined();
  });

  test("onTurnCompleted resets executor to planner and preserves other phases", () => {
    const execState = onExecutorContextStep(onExitPlanMode(initialState(1), "do work", 2), 3);
    const done = onTurnCompleted(execState, 4);
    expect(done.phase).toBe("planner");
    expect(done.executorSteps).toBe(0);
    expect(done.consecutiveFailures).toBe(0);
    expect(done.activePlan).toBeUndefined();
    expect(done.lastReviewReason).toBeUndefined();
    expect(done.handoffCount).toBe(1);

    const planner = initialState(5);
    expect(onTurnCompleted(planner, 6)).toBe(planner);

    const review = onRequestPlanReview(execState, "blocked", 7);
    expect(onTurnCompleted(review, 8)).toBe(review);
  });

  test("classifyServerEvent parses agent selection and execution completion events", () => {
    expect(
      classifyServerEvent({
        type: "session.agent.selected",
        data: { sessionID: "s1", agent: "orchestrator" },
      }),
    ).toEqual({ kind: "agent_selected", sessionID: "s1", agent: "orchestrator" });
    expect(
      classifyServerEvent({
        type: "session.execution.succeeded",
        data: { sessionID: "s1" },
      }),
    ).toEqual({ kind: "turn_completed", sessionID: "s1" });
    expect(
      classifyServerEvent({
        type: "session.execution.started",
        data: { sessionID: "s1" },
      }),
    ).toEqual({ kind: "execution_started", sessionID: "s1" });
    expect(
      classifyServerEvent({
        type: "session.execution.failed",
        data: { sessionID: "s1" },
      }),
    ).toEqual({ kind: "execution_failed", sessionID: "s1" });
    expect(
      classifyServerEvent({
        type: "session.status",
        data: { sessionID: "s1", status: { type: "busy" } },
      }),
    ).toEqual({ kind: "execution_started", sessionID: "s1" });
    expect(
      classifyServerEvent({
        type: "session.status",
        data: { sessionID: "s1", status: { type: "idle" } },
      }),
    ).toEqual({ kind: "execution_idle", sessionID: "s1" });
    expect(
      classifyServerEvent({
        type: "session.execution.interrupted",
        data: { sessionID: "s1", reason: "user" },
      }),
    ).toEqual({ kind: "turn_completed", sessionID: "s1" });
    expect(classifyServerEvent({ type: "session.idle", data: { sessionID: "s1" } })).toEqual({
      kind: "ignore",
    });
  });
});
