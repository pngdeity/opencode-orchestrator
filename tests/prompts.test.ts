import { describe, expect, test } from "bun:test";
import {
  decideContextHook,
  decideExitPlanMode,
  decideToolAfterHook,
  parseCommandArgs,
} from "../src/core/commands.ts";
import { defaultConfig, resolveRoles } from "../src/core/config.ts";
import {
  buildPhaseSystemPrompt,
  hiddenToolsForNonOrchestrator,
  hiddenToolsForPhase,
  isMutatingShellCommand,
  shouldDenyPermission,
} from "../src/core/prompts.ts";
import { initialState, onExitPlanMode, onRequestPlanReview } from "../src/core/state.ts";

describe("core prompts, guards, and pure command decisions", () => {
  test("hiddenToolsForPhase returns tools to hide without mutating input", () => {
    const names = [
      "read",
      "edit",
      "write",
      "patch",
      "serena.replace_symbol_body",
      "serena_rename_symbol",
      "serena.safe_delete_symbol",
      "exit_plan_mode",
      "request_plan_review",
    ];
    expect(hiddenToolsForPhase(names, "planner", false)).toEqual([
      "edit",
      "write",
      "patch",
      "serena.replace_symbol_body",
      "serena_rename_symbol",
      "serena.safe_delete_symbol",
      "request_plan_review",
    ]);
    expect(hiddenToolsForPhase(names, "executor", false)).toEqual(["exit_plan_mode"]);
    expect(hiddenToolsForPhase(names, "planner", true)).toEqual([
      "exit_plan_mode",
      "request_plan_review",
    ]);
    expect(hiddenToolsForNonOrchestrator(names)).toEqual(["exit_plan_mode", "request_plan_review"]);
    expect(names.length).toBe(9);
  });

  test("isMutatingShellCommand allows read-only commands and catches writes", () => {
    expect(isMutatingShellCommand("rg -n foo src/")).toBe(false);
    expect(isMutatingShellCommand("git diff --stat")).toBe(false);
    expect(isMutatingShellCommand("bun test 2>/dev/null")).toBe(false);
    expect(isMutatingShellCommand("ls -la >/dev/null 2>&1")).toBe(false);

    expect(isMutatingShellCommand("rm -rf dist")).toBe(true);
    expect(isMutatingShellCommand("git commit -m test")).toBe(true);
    expect(isMutatingShellCommand("git switch feature")).toBe(true);
    expect(isMutatingShellCommand("git restore src/a.ts")).toBe(true);
    expect(isMutatingShellCommand("git apply fix.patch")).toBe(true);
    expect(isMutatingShellCommand("bun add foo")).toBe(true);
    expect(isMutatingShellCommand("echo hi > out.txt")).toBe(true);
    expect(isMutatingShellCommand("sed -i 's/a/b/' file.ts")).toBe(true);
    expect(isMutatingShellCommand("perl -pi -e 's/a/b/' file.ts")).toBe(true);
    expect(isMutatingShellCommand("python3 -c 'print(1)'")).toBe(true);
    expect(isMutatingShellCommand("bun -e 'console.log(1)'")).toBe(true);
    expect(isMutatingShellCommand("ln -s a b")).toBe(true);
    expect(isMutatingShellCommand("patch -p1 < a.diff")).toBe(true);
    expect(isMutatingShellCommand("ls && mkdir foo")).toBe(true);
  });

  test("shouldDenyPermission enforces read-only only outside executor and bypass", () => {
    expect(shouldDenyPermission("planner", "edit", ["src/a.ts"], false)).toContain("read-only");
    expect(shouldDenyPermission("planner", "opencode_api", ["POST /api/foo"], false)).toContain(
      "read-only",
    );
    expect(shouldDenyPermission("planner", "serena.replace_symbol_body", ["foo"], false)).toContain(
      "read-only",
    );
    expect(shouldDenyPermission("planner_review", "shell", ["rm -rf x"], false)).toContain(
      "mutating command",
    );
    expect(shouldDenyPermission("planner", "shell", ["rg foo src/"], false)).toBeNull();
    expect(shouldDenyPermission("executor", "edit", ["src/a.ts"], false)).toBeNull();
    expect(
      shouldDenyPermission("executor", "serena.replace_symbol_body", ["foo"], false),
    ).toBeNull();
    expect(shouldDenyPermission("planner", "edit", ["src/a.ts"], true)).toBeNull();
  });

  test("buildPhaseSystemPrompt renders each phase and skips same-model bypass", () => {
    const config = defaultConfig();
    const roles = resolveRoles(config);

    const plannerText = buildPhaseSystemPrompt(initialState(1), roles);
    expect(plannerText).toContain("planner phase");
    expect(plannerText).toContain("exit_plan_mode");

    const execState = onExitPlanMode(initialState(1), "Edit index.ts", 2);
    const execText = buildPhaseSystemPrompt(execState, roles);
    expect(execText).toContain("executor phase");
    expect(execText).toContain("Edit index.ts");

    const reviewState = onRequestPlanReview(execState, "2 consecutive failures", 3);
    const reviewText = buildPhaseSystemPrompt(reviewState, roles);
    expect(reviewText).toContain("[plan review]");
    expect(reviewText).toContain("2 consecutive failures");

    expect(buildPhaseSystemPrompt(initialState(1), { ...roles, sameModel: true })).toBeNull();
  });

  test("parseCommandArgs classifies subcommands purely", () => {
    expect(parseCommandArgs("")).toEqual({ kind: "status" });
    expect(parseCommandArgs("status")).toEqual({ kind: "status" });
    expect(parseCommandArgs("preset budget")).toEqual({ kind: "preset", name: "budget" });
    expect(parseCommandArgs("preset")).toEqual({ kind: "preset" });
    expect(parseCommandArgs("planner openai/gpt-6.2-sol#max")).toEqual({
      kind: "planner",
      ref: "openai/gpt-6.2-sol#max",
    });
    expect(parseCommandArgs("planner")).toEqual({ kind: "usage" });
    expect(parseCommandArgs("executor deepseek/deepseek-flash#high")).toEqual({
      kind: "executor",
      ref: "deepseek/deepseek-flash#high",
    });
    expect(parseCommandArgs("reset")).toEqual({ kind: "reset" });
    expect(parseCommandArgs("unknown")).toEqual({ kind: "usage" });
  });

  test("pure hook decision evaluators return explicit effect descriptors", () => {
    const config = defaultConfig();
    const start = initialState(10);

    const exit = decideExitPlanMode({
      rawInput: { plan: "Edit foo.ts" },
      isOrchestrator: true,
      config,
      state: start,
      now: 11,
    });
    expect(exit.nextState?.phase).toBe("executor");
    expect(exit.switchTo?.id).toBe("deepseek-flash");

    const ctxDecision = decideContextHook({
      agent: "orchestrator",
      config,
      state: exit.nextState ?? start,
      toolNames: ["read", "edit", "exit_plan_mode", "request_plan_review"],
      now: 12,
    });
    expect(ctxDecision.active).toBe(true);
    expect(ctxDecision.hideTools).toEqual(["exit_plan_mode"]);
    expect(ctxDecision.nextState?.executorSteps).toBe(1);

    const fail1 = decideToolAfterHook({
      agent: "orchestrator",
      tool: "shell",
      status: "completed",
      resultText: "Command exited with code 1.",
      config,
      state: ctxDecision.nextState ?? start,
      now: 13,
    });
    expect(fail1.switchTo).toBeUndefined();

    const fail2 = decideToolAfterHook({
      agent: "orchestrator",
      tool: "shell",
      status: "completed",
      resultText: "Command exited with code 2.",
      config,
      state: fail1.nextState ?? start,
      now: 14,
    });
    expect(fail2.switchTo?.id).toBe("gpt-6.2-sol");
    expect(fail2.notice).toContain("[plan review]");
  });
});
