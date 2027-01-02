import { describe, expect, test } from "bun:test";
import type { OrchestratorStatusPayload } from "../src/core/types.ts";
import { createTuiPlugin } from "../src/shell/tui.tsx";

function makeStatus(overrides?: Partial<OrchestratorStatusPayload>): OrchestratorStatusPayload {
  return {
    sessionID: "ses_1",
    agent: "orchestrator",
    preset: "parity",
    planner: "openai/gpt-6.2-sol#high",
    executor: "deepseek/deepseek-flash#high",
    sameModel: false,
    phase: "planner",
    executorSteps: 0,
    consecutiveFailures: 0,
    handoffCount: 0,
    maxConsecutiveFailures: 2,
    reviewIntervalSteps: 45,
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
        planner: "openai/gpt-6.2-sol#high",
        executor: "deepseek/deepseek-flash#high",
      },
    ],
    ...overrides,
  };
}

function makeMockTuiCtx(opts?: {
  initialSessionID?: string;
  agents?: Record<string, string>;
  onStatus?: (input: { sessionID: string }) => Promise<unknown>;
  onSelect?: () => Promise<unknown>;
  onPrompt?: (input: { title: string; value?: string }) => Promise<string | undefined>;
}) {
  let currentSid = opts?.initialSessionID ?? "ses_1";
  const agents = opts?.agents ?? { ses_1: "orchestrator", ses_2: "orchestrator" };
  const toasts: Array<{ variant: string; title: string; message: string }> = [];
  const alerts: Array<{ title: string; message: string }> = [];
  const dataListeners: Array<(event: { details: unknown }) => void> = [];
  const rpcListeners: Array<(event: unknown) => void> = [];
  const commands: Array<{ id: string; run: (input?: string) => Promise<void> }> = [];
  const slots: Array<{ append: string; render: (input: { sessionID: string }) => unknown }> = [];
  const calls = {
    status: 0,
    setPreset: [] as Array<Record<string, unknown>>,
    setRoles: [] as Array<Record<string, unknown>>,
    unlistenData: 0,
    unlistenRpc: 0,
    unregSlots: 0,
  };

  const ctx = {
    location: { directory: "/tmp/proj" },
    theme: {},
    client: {
      rpc: () => ({
        status: async (input: { sessionID: string }) => {
          calls.status += 1;
          if (opts?.onStatus) return opts.onStatus(input);
          return makeStatus({ sessionID: input.sessionID });
        },
        setPreset: async (input: Record<string, unknown>) => {
          calls.setPreset.push(input);
          return makeStatus({
            sessionID: String(input.sessionID ?? currentSid),
            preset: String(input.preset ?? "parity"),
          });
        },
        setRoles: async (input: Record<string, unknown>) => {
          calls.setRoles.push(input);
          return makeStatus({ sessionID: String(input.sessionID ?? currentSid) });
        },
        events: {
          on: (_name: string, cb: (event: unknown) => void) => {
            rpcListeners.push(cb);
            return () => {
              calls.unlistenRpc += 1;
            };
          },
        },
      }),
      session: {
        command: async () => {},
      },
    },
    data: {
      location: {
        default: () => ({ directory: "/tmp/proj" }),
        model: {
          list: () => [
            {
              providerID: "openai",
              modelID: "gpt-6.3-astra",
              name: "GPT-6.3 Astra",
              enabled: true,
              variants: [{ id: "max" }],
              cost: [{ input: 5, output: 20, cache: { read: 0.5, write: 6 } }],
            },
          ],
        },
      },
      session: {
        get: (sid: string) => ({ agent: agents[sid] }),
        family: (sid: string) => [sid, "child_1"],
        cost: (sid: string) => (sid === "child_1" ? 0.02 : 0.1),
        message: {
          list: () => [
            {
              type: "assistant",
              model: { providerID: "openai", id: "gpt-6.2-sol", variant: "high" },
              cost: 0.08,
              tokens: { input: 3, output: 100, reasoning: 0, cache: { read: 0, write: 30000 } },
            },
          ],
        },
      },
      listen: (cb: (event: { details: unknown }) => void) => {
        dataListeners.push(cb);
        return () => {
          calls.unlistenData += 1;
        };
      },
    },
    ui: {
      router: {
        current: () => ({ type: "session" as const, sessionID: currentSid }),
      },
      toast: {
        show: (toast: { variant: string; title: string; message: string }) => {
          toasts.push(toast);
        },
      },
      dialog: {
        alert: async (alert: { title: string; message: string }) => {
          alerts.push(alert);
        },
        select: async () => (opts?.onSelect ? opts.onSelect() : undefined),
        prompt: async (input: { title: string; value?: string }) =>
          opts?.onPrompt ? opts.onPrompt(input) : undefined,
      },
      slot: (spec: { append: string; render: (input: { sessionID: string }) => unknown }) => {
        slots.push(spec);
        return () => {
          calls.unregSlots += 1;
        };
      },
    },
    keymap: {
      layer: (factory: () => { commands: typeof commands }) => {
        commands.push(...factory().commands);
      },
    },
  };

  return {
    ctx,
    toasts,
    alerts,
    calls,
    commands,
    slots,
    setSessionID: (sid: string) => {
      currentSid = sid;
    },
    emitData: (details: unknown) => {
      for (const listener of dataListeners) listener({ details });
    },
    emitRpcChanged: (event: unknown) => {
      for (const listener of rpcListeners) listener(event);
    },
  };
}

describe("imperative shell TUI plugin", () => {
  test("ORCHESTRATOR_DISABLE=1 is a no-op", () => {
    const mock = makeMockTuiCtx();
    const plugin = createTuiPlugin({ env: { ORCHESTRATOR_DISABLE: "1" }, pollBaseMs: 15 });
    const cleanup = plugin.setup(mock.ctx as never);
    expect(mock.calls.status).toBe(0);
    expect(mock.slots.length).toBe(0);
    expect(mock.commands.length).toBe(0);
    if (typeof cleanup === "function") cleanup();
  });

  test("recovers from initial boot-time RPC failure via polling", async () => {
    let fail = true;
    const mock = makeMockTuiCtx({
      onStatus: async ({ sessionID }) => {
        if (fail) throw new Error("server booting");
        return makeStatus({ sessionID });
      },
    });
    const plugin = createTuiPlugin({ env: {}, pollBaseMs: 15 });
    const cleanup = plugin.setup(mock.ctx as never);
    try {
      await Bun.sleep(10);
      expect(mock.calls.status).toBe(1);
      fail = false;
      await Bun.sleep(70);
      expect(mock.calls.status).toBeGreaterThanOrEqual(2);
    } finally {
      if (typeof cleanup === "function") cleanup();
    }
  });

  test("handles rpc.changed events, escalation toast, picker flows, and cleans up resources", async () => {
    const selectQueue: unknown[] = [
      { kind: "preset", name: "budget" },
      { kind: "session_preset" },
      "frontier",
      { kind: "cost" },
      { kind: "custom" },
      { kind: "manual" },
      { kind: "ref", ref: "openai/gpt-6.3-astra#max" },
      { kind: "reset" },
    ];
    let promptCount = 0;
    const mock = makeMockTuiCtx({
      onSelect: async () => selectQueue.shift(),
      onPrompt: async () => {
        promptCount += 1;
        return promptCount % 2 === 1 ? "openai/gpt-6.3-astra#max" : "openai/gpt-6.2-sol#high";
      },
    });
    const plugin = createTuiPlugin({ env: {}, pollBaseMs: 100 });
    const cleanup = plugin.setup(mock.ctx as never);
    try {
      await Bun.sleep(10);
      mock.emitRpcChanged({
        type: "rpc.orchestrator.changed",
        data: makeStatus({ sessionID: "ses_1", phase: "executor", executorSteps: 2 }),
      });
      mock.emitRpcChanged({
        type: "rpc.orchestrator.changed",
        data: makeStatus({
          sessionID: "ses_1",
          phase: "planner_review",
          lastReviewReason: "2 failures",
        }),
      });
      expect(mock.toasts.some((t) => t.variant === "warning" && t.message === "2 failures")).toBe(
        true,
      );

      const picker = mock.commands.find((c) => c.id === "orchestrator.picker");
      expect(picker).toBeDefined();

      await picker?.run("");
      expect(mock.calls.setPreset[0]).toEqual({ preset: "budget", sessionID: "ses_1" });

      await picker?.run("");
      expect(mock.calls.setPreset[1]).toEqual({
        preset: "frontier",
        sessionID: "ses_1",
        scope: "session",
      });

      await picker?.run("");
      expect(mock.alerts.at(-1)?.title).toBe("Orchestrator Cost");
      expect(mock.alerts.at(-1)?.message).toContain("subagent:");

      await picker?.run("");
      expect(mock.calls.setRoles.at(-1)).toEqual({
        planner: "openai/gpt-6.3-astra#max",
        executor: "openai/gpt-6.3-astra#max",
        sessionID: "ses_1",
      });

      selectQueue.length = 0;
      selectQueue.push({ kind: "reset" });
      await picker?.run("");
      expect(mock.calls.setRoles.at(-1)).toEqual({ clear: true, sessionID: "ses_1" });

      expect(mock.slots.length).toBe(2);
      const beforeCleanup = mock.calls.status;
      if (typeof cleanup === "function") cleanup();
      expect(mock.calls.unlistenRpc).toBe(1);
      expect(mock.calls.unlistenData).toBe(1);
      expect(mock.calls.unregSlots).toBe(2);
      await Bun.sleep(140);
      expect(mock.calls.status).toBe(beforeCleanup);
    } finally {
      if (typeof cleanup === "function") cleanup();
    }
  });
});
