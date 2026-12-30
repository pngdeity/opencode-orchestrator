import { describe, expect, test } from "bun:test";
import { classifyServerEvent, extractExitCode } from "../src/core/commands.ts";
import {
  classifyToolFailure,
  initialState,
  onExecutorContextStep,
  onExecutorToolAfter,
  onExitPlanMode,
  onRequestPlanReview,
  onTurnCompleted,
  onUserPrompt,
  parseStoredState,
  serializeState,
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
    expect(parseStoredState({ phase: "invalid" })).toBeNull();
    expect(parseStoredState(null)).toBeNull();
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

  test("escalates on scheduled step interval", () => {
    const limits = { maxConsecutiveFailures: 2, reviewIntervalSteps: 3 };
    let state = onExitPlanMode(initialState(1), "plan", 2);
    state = onExecutorContextStep(state, 3);
    state = onExecutorContextStep(state, 4);
    state = onExecutorContextStep(state, 5);

    const outcome = onExecutorToolAfter(state, false, limits, 6);
    expect(outcome.escalate).toBe(true);
    expect(outcome.next.phase).toBe("planner_review");
    expect(outcome.next.executorSteps).toBe(0);
    expect(outcome.reason).toContain("3 executor steps");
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
        type: "session.execution.failed",
        data: { sessionID: "s1" },
      }),
    ).toEqual({ kind: "turn_completed", sessionID: "s1" });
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
