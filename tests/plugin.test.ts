import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlugin } from "../src/shell/server.ts";

type ToolDef = {
  name: string;
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
};

type HookFn = (event: Record<string, unknown>) => Promise<void>;

function makeMockCtx(configPath: string, agents: Record<string, string>) {
  const storage = new Map<string, unknown>();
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
      switchModel: async (input: { sessionID: string; model: Record<string, unknown> }) => {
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
      expect(handoff?.content).toContain("deepseek/deepseek-flash#high");
      expect(mock.switches.at(-1)?.model).toEqual({
        providerID: "deepseek",
        id: "deepseek-flash",
        variant: "high",
      });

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
      expect(mock.switches.at(-1)?.model).toEqual({
        providerID: "openai",
        id: "gpt-6.2-sol",
        variant: "max",
      });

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
      expect(mock.switches.at(-1)?.model).toEqual({
        providerID: "openai",
        id: "gpt-6.2-sol",
        variant: "max",
      });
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
      expect(mock.switches.at(-1)?.model).toEqual({
        providerID: "openai",
        id: "gpt-6.2-sol",
        variant: "max",
      });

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
        expect(mock.switches.at(-1)?.model).toEqual({
          providerID: "openai",
          id: "gpt-6.2-sol",
          variant: "max",
        });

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
      expect(status.planner).toBe("deepseek/deepseek-v4-pro#high");

      await mock.sessionHooks.get("prompt")?.({ sessionID: "s1" });
      expect(mock.switches.at(-1)?.model).toEqual({
        providerID: "deepseek",
        id: "deepseek-v4-pro",
        variant: "high",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cleanup disposes all 7 registrations cleanly", async () => {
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
