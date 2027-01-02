import { describe, expect, test } from "bun:test";
import {
  appendNoticeToContent,
  decideContextHook,
  decideExitPlanMode,
  decideToolAfterHook,
  parseCommandArgs,
  selectModelForPhase,
} from "../src/core/commands.ts";
import { defaultConfig, resolveRoles } from "../src/core/config.ts";
import {
  buildCompactionPlanPrompt,
  buildPhaseSystemPrompt,
  extractToolReadOnlyMeta,
  hiddenToolsForNonOrchestrator,
  hiddenToolsForPhase,
  isMutatingShellCommand,
  isMutatingTool,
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
      "compress",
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
    expect(hiddenToolsForPhase(names, "planner_review", false)).toEqual([
      "edit",
      "write",
      "patch",
      "compress",
      "serena.replace_symbol_body",
      "serena_rename_symbol",
      "serena.safe_delete_symbol",
      "request_plan_review",
    ]);
    expect(hiddenToolsForPhase(names, "planner_review", true)).toEqual([
      "exit_plan_mode",
      "request_plan_review",
    ]);
    expect(hiddenToolsForPhase(names, "executor", false)).toEqual(["exit_plan_mode"]);
    expect(hiddenToolsForPhase(names, "planner", true)).toEqual([
      "exit_plan_mode",
      "request_plan_review",
    ]);
    expect(hiddenToolsForNonOrchestrator(names)).toEqual(["exit_plan_mode", "request_plan_review"]);
    expect(names.length).toBe(10);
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
    expect(
      isMutatingShellCommand("python3 -c 'from copier import _vcs; print(_vcs.__file__)'"),
    ).toBe(false);
    expect(
      isMutatingShellCommand(
        `git status --short; bun -e 'console.log(/^\\d{4}-\\d{2}-\\d{2}$/.test("2024-02-29\\n"))'`,
      ),
    ).toBe(false);
    expect(isMutatingShellCommand(`python3 -c 'open("x.txt", "w").write("hi")'`)).toBe(true);
    expect(isMutatingShellCommand(`bun -e 'await Bun.write("x.txt", "hi")'`)).toBe(true);
    expect(isMutatingShellCommand(`node -e 'fs.writeFileSync("x.txt", "hi")'`)).toBe(true);
    expect(
      isMutatingShellCommand(`python3 -c 'import subprocess; subprocess.run(["rm", "a"])'`),
    ).toBe(true);
    expect(isMutatingShellCommand("ln -s a b")).toBe(true);
    expect(isMutatingShellCommand("patch -p1 < a.diff")).toBe(true);
    expect(isMutatingShellCommand("ls && mkdir foo")).toBe(true);
    expect(isMutatingShellCommand("git clean -fd")).toBe(true);
    expect(isMutatingShellCommand("git init")).toBe(true);
    expect(isMutatingShellCommand("git branch -D old")).toBe(true);
    expect(isMutatingShellCommand("git tag -d v1")).toBe(true);
    expect(isMutatingShellCommand("copier copy tmpl out")).toBe(true);
    expect(isMutatingShellCommand("curl -o out.txt https://example.com")).toBe(true);
    expect(isMutatingShellCommand("wget https://example.com/file")).toBe(true);
    expect(isMutatingShellCommand("timeout 30 rm -rf dist")).toBe(true);
    expect(isMutatingShellCommand("FOO=1 git commit -m a")).toBe(true);
    expect(isMutatingShellCommand("env X=1 bun add foo")).toBe(true);
    expect(isMutatingShellCommand("timeout 10 rg foo src/")).toBe(false);
    expect(isMutatingShellCommand("curl -fsSL https://example.com")).toBe(false);
    expect(isMutatingShellCommand("git branch")).toBe(false);
    expect(isMutatingShellCommand("git tag")).toBe(false);
  });

  test("extractToolReadOnlyMeta and isMutatingTool enforce annotation precedence", () => {
    expect(extractToolReadOnlyMeta({ annotations: { readOnlyHint: true } })).toEqual({
      readOnlyHint: true,
    });
    expect(
      extractToolReadOnlyMeta({
        metadata: { annotations: { destructiveHint: true } },
        options: { permission: "edit" },
      }),
    ).toEqual({
      destructiveHint: true,
      permission: "edit",
    });

    expect(isMutatingTool("github.delete_repo", { readOnlyHint: true })).toBe(false);
    expect(
      isMutatingTool("github.delete_repo", { readOnlyHint: true, destructiveHint: true }),
    ).toBe(true);
    expect(isMutatingTool("custom.inspect_state", { readOnlyHint: false })).toBe(true);
    expect(isMutatingTool("custom.inspect_state", { destructiveHint: true })).toBe(true);
    expect(isMutatingTool("custom.apply", { permission: "edit" })).toBe(true);
    expect(isMutatingTool("github.create_issue")).toBe(true);
    expect(isMutatingTool("linear:update_ticket")).toBe(true);
    expect(isMutatingTool("mcp/delete_record")).toBe(true);
    expect(isMutatingTool("srv__post_comment")).toBe(true);
    expect(isMutatingTool("read")).toBe(false);
    expect(isMutatingTool("shell")).toBe(false);
    expect(isMutatingTool("execute")).toBe(false);
    expect(isMutatingTool("compress")).toBe(false);

    const meta = new Map([
      ["github.delete_repo", { readOnlyHint: true }],
      ["custom.inspect_state", { readOnlyHint: false }],
    ]);
    expect(
      hiddenToolsForPhase(
        ["read", "github.delete_repo", "custom.inspect_state", "github.create_issue"],
        "planner",
        false,
        meta,
      ),
    ).toEqual(["custom.inspect_state", "github.create_issue"]);
    expect(
      shouldDenyPermission("planner", "github.delete_repo", [], false, { readOnlyHint: true }),
    ).toBeNull();
    expect(
      shouldDenyPermission("planner", "custom.inspect_state", [], false, { readOnlyHint: false }),
    ).toContain("read-only");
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
    expect(plannerText).toContain("Settled follow-ups");
    expect(plannerText).toContain("exit_plan_mode");
    expect(plannerText).toContain("explore");
    expect(plannerText).toContain(">3 files");
    expect(plannerText).toContain("compress");
    expect(plannerText).toContain("external API");
    expect(plannerText).toContain("5-8 steps");
    expect(plannerText).toContain("node_modules/");
    expect(plannerText).toContain("*.d.ts");
    expect(plannerText).toContain("intentionally hidden");
    expect(plannerText).toContain("planning skills");

    const execState = onExitPlanMode(initialState(1), "Edit index.ts", 2);
    const execText = buildPhaseSystemPrompt(execState, roles);
    const execTextLater = buildPhaseSystemPrompt({ ...execState, executorSteps: 10 }, roles);
    expect(execText).toContain("executor phase");
    expect(execText).toContain("exit_plan_mode");
    expect(execText).toContain("node_modules/");
    expect(execText).toContain("swallowing nonzero exit codes");
    expect(execText).not.toContain("Edit index.ts");
    expect(execText).not.toContain("steps=");
    expect(execTextLater).toBe(execText);

    const reviewState = onRequestPlanReview(execState, "2 consecutive failures", 3);
    const reviewText = buildPhaseSystemPrompt(reviewState, roles);
    expect(reviewText).toContain("[plan review]");
    expect(reviewText).toContain("2 consecutive failures");
    expect(reviewText).toContain("1-3 steps");
    expect(reviewText).toContain("exit_plan_mode");
    expect(reviewText).not.toContain("Edit index.ts");

    expect(buildPhaseSystemPrompt(initialState(1), { ...roles, sameModel: true })).toBeNull();
  });

  test("parseCommandArgs classifies subcommands purely", () => {
    expect(parseCommandArgs("")).toEqual({ kind: "status" });
    expect(parseCommandArgs("status")).toEqual({ kind: "status" });
    expect(parseCommandArgs("cost")).toEqual({ kind: "cost" });
    expect(parseCommandArgs("preset budget")).toEqual({ kind: "preset", name: "budget" });
    expect(parseCommandArgs("preset budget --session")).toEqual({
      kind: "preset",
      name: "budget",
      scope: "session",
    });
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
    expect(parseCommandArgs("reset -s")).toEqual({ kind: "reset", scope: "session" });
    expect(parseCommandArgs("unknown")).toEqual({ kind: "usage" });
  });

  test("buildCompactionPlanPrompt preserves active plan only during split-model execution/review", () => {
    const roles = resolveRoles(defaultConfig());
    expect(buildCompactionPlanPrompt(initialState(1), roles)).toBeNull();
    const execState = onExitPlanMode(initialState(1), "Step 1: edit a.ts", 2);
    expect(buildCompactionPlanPrompt(execState, { ...roles, sameModel: true })).toBeNull();
    expect(buildCompactionPlanPrompt(execState, roles)).toContain("Step 1: edit a.ts");
    const reviewState = onRequestPlanReview(execState, "blocked", 3);
    expect(buildCompactionPlanPrompt(reviewState, roles)).toContain("Step 1: edit a.ts");
  });

  test("pure hook decision evaluators return explicit effect descriptors", () => {
    const config = defaultConfig();
    const roles = resolveRoles(config);
    const start = initialState(10);

    const exit = decideExitPlanMode({
      rawInput: { plan: "Edit foo.ts" },
      isOrchestrator: true,
      config,
      state: start,
      now: 11,
    });
    expect(exit.nextState?.phase).toBe("executor");
    expect(exit.switchTo).toEqual(roles.executor);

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
    expect(fail2.switchTo).toEqual(roles.planner);
    expect(fail2.notice).toContain("[plan review]");
  });

  test("selectModelForPhase and appendNoticeToContent are pure", () => {
    const roles = resolveRoles(defaultConfig());
    expect(selectModelForPhase("planner", roles)).toEqual(roles.planner);
    expect(selectModelForPhase("planner_review", roles)).toEqual(roles.planner);
    expect(selectModelForPhase("executor", roles)).toEqual(roles.executor);

    expect(appendNoticeToContent("ok", "note")).toBe("ok\n\nnote");
    expect(appendNoticeToContent("", "note")).toBe("note");
    const parts = [{ type: "text", text: "a" }];
    const appended = appendNoticeToContent(parts, "note");
    expect(parts.length).toBe(1);
    expect(appended).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "note" },
    ]);
    expect(appendNoticeToContent(undefined, "note")).toBe("note");
  });
});
