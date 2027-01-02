import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toModelPayload } from "../src/core/commands.ts";
import { DEFAULT_PRESETS, parseModelRef } from "../src/core/config.ts";
import { createPlugin } from "../src/shell/server.ts";

function presetRefs(name: string) {
  const preset = DEFAULT_PRESETS[name];
  if (!preset) throw new Error(`Missing default preset: ${name}`);
  const planner = parseModelRef(preset.planner);
  const executor = parseModelRef(preset.executor);
  if (!planner || !executor) throw new Error(`Invalid default preset: ${name}`);
  return {
    plannerStr: preset.planner,
    executorStr: preset.executor,
    planner,
    executor,
    plannerPayload: toModelPayload(planner),
    executorPayload: toModelPayload(executor),
  };
}

function defaultCatalogModels() {
  const byKey = new Map<string, { providerID: string; modelID: string; variants: Set<string> }>();
  for (const preset of Object.values(DEFAULT_PRESETS)) {
    for (const rawRef of [preset.planner, preset.executor]) {
      const ref = parseModelRef(rawRef);
      if (!ref) continue;
      const key = `${ref.providerID}/${ref.id}`;
      const existing = byKey.get(key) ?? {
        providerID: ref.providerID,
        modelID: ref.id,
        variants: new Set<string>(),
      };
      if (ref.variant) existing.variants.add(ref.variant);
      byKey.set(key, existing);
    }
  }
  return [...byKey.values()].map((entry) => ({
    providerID: entry.providerID,
    modelID: entry.modelID,
    variants: [...entry.variants].map((id) => ({ id })),
    cost: [{ input: 2, output: 8, cache: { read: 0.2, write: 2.5 } }],
  }));
}

const PARITY = presetRefs("parity");
const BUDGET = presetRefs("budget");

type ToolDef = {
  name: string;
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
};

type HookFn = (event: Record<string, unknown>) => Promise<void>;

function makeMockCtx(
  configPath: string,
  agents: Record<string, string>,
  storage = new Map<string, unknown>(),
  opts?: {
    models?: unknown[];
    toolList?: unknown[];
    switchModelImpl?: (input: {
      sessionID: string;
      model: Record<string, unknown>;
    }) => Promise<void>;
  },
) {
  const tools = new Map<string, ToolDef>();
  const sessionHooks = new Map<string, HookFn>();
  const permissionHooks = new Map<string, HookFn>();
  const toolHooks = new Map<string, HookFn>();
  const commands = new Map<
    string,
    { execute: (input: Record<string, unknown>) => Promise<void> }
  >();
  const switches: Array<{ sessionID: string; model: Record<string, unknown> }> = [];
  const synthetics: Array<{ sessionID: string; text: string }> = [];
  const emitted: Array<{ name: string; data: unknown }> = [];
  const disposed: string[] = [];
  const serverEventQueue: unknown[] = [];
  let notifyEvent: (() => void) | null = null;
  let rpcHandlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {};

  function pushServerEvent(event: unknown): void {
    serverEventQueue.push(event);
    notifyEvent?.();
    notifyEvent = null;
  }

  const ctx = {
    options: { configPath },
    event: {
      subscribe: async ({ signal }: { signal?: AbortSignal } = {}) => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (serverEventQueue.length === 0) {
              if (signal?.aborted) return { value: undefined, done: true as const };
              await new Promise<void>((resolve) => {
                notifyEvent = resolve;
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            }
            return { value: serverEventQueue.shift(), done: false as const };
          },
        }),
      }),
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async () => ({ entries: [] }),
    },
    tool: {
      list: async () => opts?.toolList ?? [],
      transform: async (fn: (editor: { add: (tool: ToolDef) => void }) => void) => {
        fn({
          add: (tool) => {
            tools.set(tool.name, tool);
          },
        });
        return {
          dispose: async () => {
            disposed.push("tool.transform");
          },
        };
      },
      hook: async (name: string, fn: HookFn) => {
        toolHooks.set(name, fn);
        return {
          dispose: async () => {
            disposed.push(`tool.hook:${name}`);
          },
        };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ agent: agents[sessionID] }),
      list: async () => [{ id: "child_1", parentID: "s1", cost: 0.03 }],
      context: async () => [
        {
          type: "assistant",
          model: PARITY.plannerPayload,
          cost: 0.21,
          tokens: { input: 3, output: 100, reasoning: 50, cache: { read: 0, write: 80000 } },
        },
        {
          type: "assistant",
          model: PARITY.executorPayload,
          cost: 0.01,
          tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 50000, write: 0 } },
        },
      ],
      switchModel: async (input: { sessionID: string; model: Record<string, unknown> }) => {
        if (opts?.switchModelImpl) {
          await opts.switchModelImpl(input);
        }
        switches.push(input);
      },
      synthetic: async (input: { sessionID: string; text: string }) => {
        synthetics.push({ sessionID: input.sessionID, text: input.text });
      },
      hook: async (name: string, fn: HookFn) => {
        sessionHooks.set(name, fn);
        return {
          dispose: async () => {
            disposed.push(`session.hook:${name}`);
          },
        };
      },
    },
    model: {
      list: async () => opts?.models ?? defaultCatalogModels(),
    },
    permission: {
      hook: async (name: string, fn: HookFn) => {
        permissionHooks.set(name, fn);
        return {
          dispose: async () => {
            disposed.push(`permission.hook:${name}`);
          },
        };
      },
    },
    command: {
      transform: async (
        fn: (editor: {
          add: (cmd: {
            name: string;
            execute: (input: Record<string, unknown>) => Promise<void>;
          }) => void;
        }) => void,
      ) => {
        fn({
          add: (cmd) => {
            commands.set(cmd.name, cmd);
          },
        });
        return {
          dispose: async () => {
            disposed.push("command.transform");
          },
        };
      },
    },
    rpc: {
      register: async (
        _def: unknown,
        handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>,
      ) => {
        rpcHandlers = handlers;
        return {
          dispose: async () => {
            disposed.push("rpc.register");
          },
          events: {
            emit: async (name: string, data: unknown) => {
              emitted.push({ name, data });
            },
          },
        };
      },
    },
  };

  return {
    ctx,
    storage,
    tools,
    sessionHooks,
    permissionHooks,
    toolHooks,
    commands,
    switches,
    synthetics,
    emitted,
    disposed,
    pushServerEvent,
    getRpc: () => rpcHandlers,
  };
}

describe("imperative shell server plugin", () => {
  test("ORCHESTRATOR_DISABLE=1 registers no tools or hooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-dis-"));
    try {
      const mock = makeMockCtx(join(dir, "orchestrator.jsonc"), { s1: "orchestrator" });
      const plugin = createPlugin({ env: { ORCHESTRATOR_DISABLE: "1" } });
      await plugin.setup(mock.ctx as never);
      expect(mock.tools.size).toBe(0);
      expect(mock.sessionHooks.size).toBe(0);
      expect(mock.permissionHooks.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("full handoff, permission lock, 2x failure escalation, and mid-turn prompt interrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-plg-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      let tick = 100;
      const mock = makeMockCtx(configPath, {
        orch1: "orchestrator",
        build1: "build",
      });
      const plugin = createPlugin({ now: () => ++tick, env: {} });
      await plugin.setup(mock.ctx as never);

      const exitPlan = mock.tools.get("exit_plan_mode");
      const reqReview = mock.tools.get("request_plan_review");
      const contextHook = mock.sessionHooks.get("context");
      const promptHook = mock.sessionHooks.get("prompt");
      const permHook = mock.permissionHooks.get("evaluate");
      const afterHook = mock.toolHooks.get("execute.after");
      expect(
        exitPlan && reqReview && contextHook && promptHook && permHook && afterHook,
      ).toBeTruthy();

      const nonOrchPerm = {
        sessionID: "build1",
        agent: "build",
        action: "edit",
        resources: ["a.ts"],
        effect: "allow",
      };
      await permHook?.(nonOrchPerm);
      expect(nonOrchPerm.effect).toBe("allow");

      const nonOrchCtx = {
        sessionID: "build1",
        agent: "build",
        system: [] as Array<{ type: string; text: string }>,
        tools: { edit: {}, exit_plan_mode: {}, request_plan_review: {} } as Record<string, unknown>,
      };
      await contextHook?.(nonOrchCtx);
      expect(nonOrchCtx.system.length).toBe(0);
      expect(Object.hasOwn(nonOrchCtx.tools, "edit")).toBe(true);
      expect(Object.hasOwn(nonOrchCtx.tools, "exit_plan_mode")).toBe(false);
      expect(Object.hasOwn(nonOrchCtx.tools, "request_plan_review")).toBe(false);

      const plannerPerm = {
        sessionID: "orch1",
        agent: "orchestrator",
        action: "edit",
        resources: ["a.ts"],
        effect: "allow",
        message: undefined as string | undefined,
      };
      await permHook?.(plannerPerm);
      expect(plannerPerm.effect).toBe("deny");

      const handoff = await exitPlan?.execute(
        { plan: "Edit a.ts and run tests" },
        { sessionID: "orch1" },
      );
      expect(handoff?.content).toContain(PARITY.executorStr);
      expect(mock.switches.at(-1)?.model).toEqual(PARITY.executorPayload);

      const execPerm = {
        sessionID: "orch1",
        agent: "orchestrator",
        action: "edit",
        resources: ["a.ts"],
        effect: "allow",
      };
      await permHook?.(execPerm);
      expect(execPerm.effect).toBe("allow");

      const execCtx = {
        sessionID: "orch1",
        agent: "orchestrator",
        system: [] as Array<{ type: string; text: string }>,
        tools: { edit: {}, exit_plan_mode: {}, request_plan_review: {} } as Record<string, unknown>,
      };
      await contextHook?.(execCtx);
      expect(Object.hasOwn(execCtx.tools, "exit_plan_mode")).toBe(false);
      expect(Object.hasOwn(execCtx.tools, "request_plan_review")).toBe(true);

      await afterHook?.({
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: { content: "Command exited with code 1." },
      });
      const afterSecondFail = {
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: { content: "Command exited with code 2." },
      };
      await afterHook?.(afterSecondFail);
      expect(afterSecondFail.result.content).toContain("[plan review]");
      expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);

      await exitPlan?.execute({ plan: "Retry step 1" }, { sessionID: "orch1" });
      await promptHook?.({ sessionID: "orch1" });
      const status = (await mock.getRpc().status?.({ sessionID: "orch1" })) as {
        phase: string;
        lastReviewReason?: string;
      };
      expect(status.phase).toBe("planner_review");
      expect(status.lastReviewReason).toBe("mid-turn user message");

      await exitPlan?.execute({ plan: "Continue step 2" }, { sessionID: "orch1" });
      await reqReview?.execute(
        { reason: "API changed", report: "Step 1 done" },
        { sessionID: "orch1" },
      );
      const afterReq = (await mock.getRpc().status?.({ sessionID: "orch1" })) as {
        phase: string;
        lastReviewReason?: string;
      };
      expect(afterReq.phase).toBe("planner_review");
      expect(afterReq.lastReviewReason).toBe("API changed");

      const orchCmd = mock.commands.get("orchestrator");
      await orchCmd?.execute({ sessionID: "orch1", prompt: { text: "preset budget" } });
      expect(mock.synthetics.at(-1)?.text).toContain("Orchestrator (budget)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("escalates on 2 consecutive shell calls with metadata.exit=1 and RTK-filtered output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-rtk-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      let tick = 200;
      const mock = makeMockCtx(configPath, { orch1: "orchestrator" });
      const plugin = createPlugin({ now: () => ++tick, env: {} });
      await plugin.setup(mock.ctx as never);

      const exitPlan = mock.tools.get("exit_plan_mode");
      const afterHook = mock.toolHooks.get("execute.after");
      await exitPlan?.execute({ plan: "Run failing test twice" }, { sessionID: "orch1" });

      await afterHook?.({
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: {
          content: "[FAIL] FAILURES:\n 0 pass\n 1 fail",
          metadata: { exit: 1 },
        },
      });
      const second = {
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: {
          content: "[FAIL] FAILURES:\n 0 pass\n 1 fail",
          metadata: { exit: 1 },
        },
      };
      await afterHook?.(second);
      expect(second.result.content).toContain("[plan review]");
      expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("escalates B3 sequence shell(exit=1) -> read(completed) -> shell(exit=1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-b3-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      let tick = 250;
      const mock = makeMockCtx(configPath, { orch1: "orchestrator" });
      const plugin = createPlugin({ now: () => ++tick, env: {} });
      await plugin.setup(mock.ctx as never);

      await mock.tools
        .get("exit_plan_mode")
        ?.execute({ plan: "Fix and verify" }, { sessionID: "orch1" });
      const afterHook = mock.toolHooks.get("execute.after");
      await afterHook?.({
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: { content: "FAIL attempt 1", metadata: { exit: 1 } },
      });
      await afterHook?.({
        tool: "read",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: { content: "export function normalizeText() {}" },
      });
      const secondFail = {
        tool: "shell",
        sessionID: "orch1",
        agent: "orchestrator",
        status: "completed",
        result: { content: "FAIL attempt 2", metadata: { exit: 1 } },
      };
      await afterHook?.(secondFail);
      expect(secondFail.result.content).toContain("[plan review]");
      expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("uses live agent on prompt hook after mid-session agent switch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-switch-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const agents: Record<string, string> = { s1: "YOLO" };
      const mock = makeMockCtx(configPath, agents);
      const plugin = createPlugin({ now: () => 300, env: {} });
      await plugin.setup(mock.ctx as never);

      const promptHook = mock.sessionHooks.get("prompt");
      const contextHook = mock.sessionHooks.get("context");

      await contextHook?.({
        sessionID: "s1",
        agent: "YOLO",
        system: [],
        tools: { exit_plan_mode: {}, request_plan_review: {} },
      });
      await promptHook?.({ sessionID: "s1" });
      expect(mock.switches.length).toBe(0);

      agents.s1 = "orchestrator";
      await promptHook?.({ sessionID: "s1" });
      expect(mock.switches.length).toBe(1);
      expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);

      agents.s1 = "YOLO";
      await promptHook?.({ sessionID: "s1" });
      expect(mock.switches.length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resets finished executor turn to planner on session.execution.succeeded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-done-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator" });
      const plugin = createPlugin({ now: () => 400, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      try {
        const exitPlan = mock.tools.get("exit_plan_mode");
        const promptHook = mock.sessionHooks.get("prompt");

        await exitPlan?.execute({ plan: "Finish task" }, { sessionID: "s1" });
        mock.pushServerEvent({
          type: "session.execution.succeeded",
          data: { sessionID: "s1" },
        });
        await Bun.sleep(20);

        const afterDone = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
          lastReviewReason?: string;
        };
        expect(afterDone.phase).toBe("planner");
        expect(afterDone.lastReviewReason).toBeUndefined();
        expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);

        await promptHook?.({ sessionID: "s1" });
        const afterNextPrompt = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
          lastReviewReason?: string;
        };
        expect(afterNextPrompt.phase).toBe("planner");
        expect(afterNextPrompt.lastReviewReason).toBeUndefined();
      } finally {
        if (typeof cleanup === "function") await cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves executor phase and activePlan on session.execution.failed across restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-fail-persist-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const sharedStorage = new Map<string, unknown>();
      const mock1 = makeMockCtx(configPath, { s1: "orchestrator" }, sharedStorage);
      const plugin1 = createPlugin({ now: () => 450, env: {} });
      const cleanup1 = await plugin1.setup(mock1.ctx as never);
      try {
        const exitPlan = mock1.tools.get("exit_plan_mode");
        await exitPlan?.execute({ plan: "Keep going plan" }, { sessionID: "s1" });
        const switchesAfterExit = mock1.switches.length;

        mock1.pushServerEvent({
          type: "session.execution.failed",
          data: { sessionID: "s1" },
        });
        await Bun.sleep(20);

        const afterFail = (await mock1.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
        };
        expect(afterFail.phase).toBe("executor");
        expect(mock1.switches.length).toBe(switchesAfterExit);
        const stored = sharedStorage.get("orchestrator:state:s1") as
          | { phase?: string; activePlan?: string }
          | undefined;
        expect(stored?.phase).toBe("executor");
        expect(stored?.activePlan).toBe("Keep going plan");
      } finally {
        if (typeof cleanup1 === "function") await cleanup1();
      }

      const mock2 = makeMockCtx(configPath, { s1: "orchestrator" }, sharedStorage);
      const plugin2 = createPlugin({ now: () => 460, env: {} });
      const cleanup2 = await plugin2.setup(mock2.ctx as never);
      try {
        const restored = (await mock2.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
        };
        expect(restored.phase).toBe("executor");
      } finally {
        if (typeof cleanup2 === "function") await cleanup2();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reloads externally modified config on next RPC status and prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-reload-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator" });
      const plugin = createPlugin({ now: () => 500, env: {} });
      await plugin.setup(mock.ctx as never);

      await writeFile(configPath, JSON.stringify({ activePreset: "budget" }), "utf8");
      const status = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
        preset: string;
        planner: string;
      };
      expect(status.preset).toBe("budget");
      expect(status.planner).toBe(BUDGET.plannerStr);

      await mock.sessionHooks.get("prompt")?.({ sessionID: "s1" });
      expect(mock.switches.at(-1)?.model).toEqual(BUDGET.plannerPayload);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refreshes config before permission/tool hooks, appends wrap-up nudge, and serializes concurrent reset/events", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-wave1-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(
        configPath,
        JSON.stringify({ activePreset: "parity", reviewIntervalSteps: 3 }),
        "utf8",
      );

      const mock = makeMockCtx(configPath, { s1: "orchestrator" });
      const plugin = createPlugin({ now: () => 550, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      try {
        const permHook = mock.permissionHooks.get("evaluate");
        const contextHook = mock.sessionHooks.get("context");
        const afterHook = mock.toolHooks.get("execute.after");
        const exitPlan = mock.tools.get("exit_plan_mode");
        const orchCmd = mock.commands.get("orchestrator");

        await exitPlan?.execute({ plan: "Wave 1 plan" }, { sessionID: "s1" });
        const mkCtxEvent = () => ({
          sessionID: "s1",
          agent: "orchestrator",
          system: [],
          tools: { read: {}, edit: {}, exit_plan_mode: {}, request_plan_review: {} },
        });
        await contextHook?.(mkCtxEvent());
        await contextHook?.(mkCtxEvent());

        const toolEvent = {
          agent: "orchestrator",
          sessionID: "s1",
          tool: "read",
          status: "completed",
          result: { content: "ok" },
        };
        await afterHook?.(toolEvent);
        expect(toolEvent.result.content).toContain("Review checkpoint due on the next step (2/3)");

        await writeFile(
          configPath,
          JSON.stringify({ activePreset: "parity", sameModelBypass: true, reviewIntervalSteps: 3 }),
          "utf8",
        );
        const permEvent: Record<string, unknown> = {
          agent: "orchestrator",
          sessionID: "s1",
          action: "edit",
          resources: ["a.ts"],
          effect: "allow",
        };
        await permHook?.(permEvent);
        expect(permEvent.effect).toBe("allow");

        await writeFile(
          configPath,
          JSON.stringify({
            activePreset: "parity",
            sameModelBypass: false,
            reviewIntervalSteps: 3,
          }),
          "utf8",
        );
        await orchCmd?.execute({ sessionID: "s1", prompt: "reset" });
        const afterReset = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
        };
        expect(afterReset.phase).toBe("planner");

        await exitPlan?.execute({ plan: "Race test" }, { sessionID: "s1" });
        mock.pushServerEvent({
          type: "session.execution.succeeded",
          data: { sessionID: "s1" },
        });
        await Promise.all([mock.sessionHooks.get("prompt")?.({ sessionID: "s1" }), Bun.sleep(20)]);
        const afterConcurrent = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
          phase: string;
        };
        expect(["planner", "planner_review"]).toContain(afterConcurrent.phase);
      } finally {
        if (typeof cleanup === "function") await cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("supports compaction plan preservation, session-scoped presets, and /orchestrator cost", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-wave2-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      const initialDisk = JSON.stringify({ activePreset: "parity", reviewIntervalSteps: 45 });
      await writeFile(configPath, initialDisk, "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator", s2: "orchestrator" });
      const plugin = createPlugin({ now: () => 580, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      try {
        const scoped = (await mock.getRpc().setPreset?.({
          preset: "budget",
          sessionID: "s1",
          scope: "session",
        })) as { preset: string; scopedToSession?: boolean; reviewIntervalSteps: number };
        expect(scoped.preset).toBe("budget");
        expect(scoped.scopedToSession).toBe(true);
        expect(await Bun.file(configPath).text()).toBe(initialDisk);

        const s2Status = (await mock.getRpc().status?.({ sessionID: "s2" })) as {
          preset: string;
          scopedToSession?: boolean;
        };
        expect(s2Status.preset).toBe("parity");
        expect(s2Status.scopedToSession).toBeUndefined();

        await mock.tools
          .get("exit_plan_mode")
          ?.execute({ plan: "Preserve me" }, { sessionID: "s1" });
        const compactEvent: {
          agent: string;
          sessionID: string;
          system: Array<{ type: string; text: string }>;
        } = {
          agent: "orchestrator",
          sessionID: "s1",
          system: [],
        };
        await mock.sessionHooks.get("compaction")?.(compactEvent);
        expect(compactEvent.system[0]?.text).toContain("Preserve me");

        await mock.commands.get("orchestrator")?.execute({ sessionID: "s1", prompt: "cost" });
        expect(mock.synthetics.at(-1)?.text).toContain("Orchestrator cost — budget (session)");
        expect(mock.synthetics.at(-1)?.text).toContain("subagent: $0.03");
      } finally {
        if (typeof cleanup === "function") await cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("defers mid-turn preset switches until execution ends and flushes on failure or idle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-defer-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator" });
      const plugin = createPlugin({ now: () => 620, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      try {
        mock.pushServerEvent({ type: "session.execution.started", data: { sessionID: "s1" } });
        await Bun.sleep(15);

        const deferred = (await mock.getRpc().setPreset?.({
          preset: "budget",
          sessionID: "s1",
          scope: "session",
        })) as { preset: string; pendingSwitch?: boolean };
        expect(deferred.preset).toBe("budget");
        expect(deferred.pendingSwitch).toBe(true);
        expect(mock.switches.length).toBe(0);

        mock.pushServerEvent({ type: "session.execution.failed", data: { sessionID: "s1" } });
        await Bun.sleep(20);
        expect(mock.switches.at(-1)?.model).toEqual(BUDGET.plannerPayload);
        const afterFail = (await mock.getRpc().status?.({ sessionID: "s1" })) as {
          pendingSwitch?: boolean;
        };
        expect(afterFail.pendingSwitch).toBeUndefined();

        mock.pushServerEvent({
          type: "session.status",
          data: { sessionID: "s1", status: { type: "busy" } },
        });
        await Bun.sleep(15);
        const deferred2 = (await mock.getRpc().setPreset?.({
          preset: "parity",
          sessionID: "s1",
          scope: "session",
        })) as { pendingSwitch?: boolean };
        expect(deferred2.pendingSwitch).toBe(true);
        const switchesBeforeIdle = mock.switches.length;

        mock.pushServerEvent({
          type: "session.status",
          data: { sessionID: "s1", status: { type: "idle" } },
        });
        await Bun.sleep(20);
        expect(mock.switches.length).toBe(switchesBeforeIdle + 1);
        expect(mock.switches.at(-1)?.model).toEqual(PARITY.plannerPayload);
      } finally {
        if (typeof cleanup === "function") await cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("applies annotation-driven MCP metadata from tool.list and context event", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-meta-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator" }, new Map(), {
        toolList: [
          { id: "github.delete_repo", annotations: { readOnlyHint: true } },
          { id: "custom.inspect_state", annotations: { readOnlyHint: false } },
        ],
      });
      const plugin = createPlugin({ now: () => 640, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      try {
        const ctxEvent = {
          sessionID: "s1",
          agent: "orchestrator",
          system: [] as Array<{ type: string; text: string }>,
          tools: {
            "github.delete_repo": {},
            "custom.inspect_state": {},
            "inline.probe": { annotations: { destructiveHint: true } },
          } as Record<string, unknown>,
        };
        await mock.sessionHooks.get("context")?.(ctxEvent);
        expect(Object.hasOwn(ctxEvent.tools, "github.delete_repo")).toBe(true);
        expect(Object.hasOwn(ctxEvent.tools, "custom.inspect_state")).toBe(false);
        expect(Object.hasOwn(ctxEvent.tools, "inline.probe")).toBe(false);

        const allowPerm = {
          sessionID: "s1",
          agent: "orchestrator",
          action: "github.delete_repo",
          resources: [],
          effect: "allow",
        };
        await mock.permissionHooks.get("evaluate")?.(allowPerm);
        expect(allowPerm.effect).toBe("allow");

        const denyPerm = {
          sessionID: "s1",
          agent: "orchestrator",
          action: "custom.inspect_state",
          resources: [],
          effect: "allow",
        };
        await mock.permissionHooks.get("evaluate")?.(denyPerm);
        expect(denyPerm.effect).toBe("deny");
      } finally {
        if (typeof cleanup === "function") await cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runs model availability preflight and retries opposite role on switch failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-preflight-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(
        configPath,
        JSON.stringify({
          activePreset: "test",
          presets: {
            test: {
              planner: "prov-a/model-p#high",
              executor: "prov-b/model-e#high",
            },
          },
        }),
        "utf8",
      );

      const mockVariant = makeMockCtx(configPath, { s1: "orchestrator" }, new Map(), {
        models: [
          {
            providerID: "prov-a",
            modelID: "model-p",
            variants: [{ id: "low" }, { id: "medium" }],
          },
          { providerID: "prov-b", modelID: "model-e", variants: [{ id: "high" }] },
        ],
      });
      const p1 = createPlugin({ now: () => 660, env: {} });
      const c1 = await p1.setup(mockVariant.ctx as never);
      try {
        await mockVariant.sessionHooks.get("prompt")?.({ sessionID: "s1" });
        expect(mockVariant.switches.at(-1)?.model).toEqual({
          providerID: "prov-a",
          id: "model-p",
        });
        expect(mockVariant.synthetics.at(-1)?.text).toContain('Variant "high" is not available');
      } finally {
        if (typeof c1 === "function") await c1();
      }

      const mockMissing = makeMockCtx(configPath, { s1: "orchestrator" }, new Map(), {
        models: [{ providerID: "prov-a", modelID: "model-p", variants: [{ id: "high" }] }],
      });
      const p2 = createPlugin({ now: () => 670, env: {} });
      const c2 = await p2.setup(mockMissing.ctx as never);
      try {
        await mockMissing.tools
          .get("exit_plan_mode")
          ?.execute({ plan: "Run" }, { sessionID: "s1" });
        expect(mockMissing.switches.at(-1)?.model).toEqual({
          providerID: "prov-a",
          id: "model-p",
          variant: "high",
        });
        expect(mockMissing.synthetics.at(-1)?.text).toContain("prov-b/model-e#high");
      } finally {
        if (typeof c2 === "function") await c2();
      }

      let attempts = 0;
      const mockReject = makeMockCtx(configPath, { s1: "orchestrator" }, new Map(), {
        models: [
          { providerID: "prov-a", modelID: "model-p", variants: [{ id: "high" }] },
          { providerID: "prov-b", modelID: "model-e", variants: [{ id: "high" }] },
        ],
        switchModelImpl: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("provider overloaded");
        },
      });
      const p3 = createPlugin({ now: () => 680, env: {} });
      const c3 = await p3.setup(mockReject.ctx as never);
      try {
        await mockReject.tools.get("exit_plan_mode")?.execute({ plan: "Run" }, { sessionID: "s1" });
        expect(attempts).toBe(2);
        expect(mockReject.switches.at(-1)?.model).toEqual({
          providerID: "prov-a",
          id: "model-p",
          variant: "high",
        });
        expect(mockReject.synthetics.at(-1)?.text).toContain("provider overloaded");
      } finally {
        if (typeof c3 === "function") await c3();
      }

      const mockEmpty = makeMockCtx(configPath, { s1: "orchestrator" }, new Map(), { models: [] });
      const p4 = createPlugin({ now: () => 690, env: {} });
      const c4 = await p4.setup(mockEmpty.ctx as never);
      try {
        await mockEmpty.tools.get("exit_plan_mode")?.execute({ plan: "Run" }, { sessionID: "s1" });
        expect(mockEmpty.switches.at(-1)?.model).toEqual({
          providerID: "prov-b",
          id: "model-e",
          variant: "high",
        });
        expect(mockEmpty.synthetics.length).toBe(0);
      } finally {
        if (typeof c4 === "function") await c4();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cleanup disposes all 8 registrations cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orch-disp-"));
    try {
      const configPath = join(dir, "orchestrator.jsonc");
      await writeFile(configPath, JSON.stringify({ activePreset: "parity" }), "utf8");

      const mock = makeMockCtx(configPath, { s1: "orchestrator" });
      const plugin = createPlugin({ now: () => 600, env: {} });
      const cleanup = await plugin.setup(mock.ctx as never);
      expect(mock.disposed.length).toBe(0);
      if (typeof cleanup === "function") await cleanup();
      expect(mock.disposed.sort()).toEqual([
        "command.transform",
        "permission.hook:evaluate",
        "rpc.register",
        "session.hook:compaction",
        "session.hook:context",
        "session.hook:prompt",
        "tool.hook:execute.after",
        "tool.transform",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
