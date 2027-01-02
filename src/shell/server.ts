import { Plugin } from "@opencode/plugin";
import {
  appendNoticeToContent,
  classifyServerEvent,
  decideContextHook,
  decideExitPlanMode,
  decidePromptHook,
  decideRequestPlanReview,
  decideToolAfterHook,
  decodeRpcSetPresetInput,
  decodeRpcSetRolesInput,
  decodeRpcStatusInput,
  extractExitCode,
  extractResultText,
} from "../core/commands.ts";
import { isRecord, resolveEffectiveConfig, resolveRoles } from "../core/config.ts";
import { buildCompactionPlanPrompt, shouldDenyPermission } from "../core/prompts.ts";
import { createOrchestratorCommandHandler } from "./command-handler.ts";
import { loadConfigFromDisk } from "./config-store.ts";
import { ORCHESTRATOR_RPC } from "./rpc.ts";
import { createSessionRuntime } from "./session-runtime.ts";

export type SetupDeps = {
  now?: () => number;
  env?: Record<string, string | undefined>;
};

function appendResultNotice(event: unknown, notice: string): void {
  if (!isRecord(event) || event.status !== "completed" || !isRecord(event.result)) return;
  event.result.content = appendNoticeToContent(event.result.content, notice);
}

export function createPlugin(deps?: SetupDeps) {
  const now = deps?.now ?? (() => Date.now());
  const env = deps?.env ?? process.env;

  return Plugin.define({
    id: "orchestrator",
    setup: async (ctx) => {
      if (env.ORCHESTRATOR_DISABLE === "1") return;

      const loaded = await loadConfigFromDisk(ctx.options, env);
      if (loaded.config.disabled) return;

      const runtime = createSessionRuntime(ctx, {
        config: loaded.config,
        configFingerprint: loaded.fingerprint,
        configPath: loaded.configPath,
        now,
      });
      await runtime.refreshToolMetaCache();

      const disposers: Array<() => Promise<void> | void> = [];
      const track = (reg: unknown): void => {
        if (isRecord(reg) && typeof reg.dispose === "function") {
          const dispose = reg.dispose as () => Promise<void> | void;
          disposers.push(() => dispose.call(reg));
        }
      };

      track(
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "exit_plan_mode",
            description:
              "Complete the read-only Planner phase and hand off inline to the Executor model in the same session. Provide a concrete plan with files, exact edits, verification commands, and `Re-plan if:` triggers.",
            options: { codemode: false },
            input: {
              type: "object",
              properties: {
                plan: {
                  type: "string",
                  description:
                    "Concrete implementation plan and verification steps for the Executor.",
                },
              },
              required: ["plan"],
              additionalProperties: false,
            },
            execute: async (input, context) => {
              const sessionID = context.sessionID;
              return runtime.withSessionLock(sessionID, async () => {
                await runtime.refreshConfig();
                const state = await runtime.getState(sessionID);
                const decision = decideExitPlanMode({
                  rawInput: input,
                  isOrchestrator: await runtime.isOrchestratorSession(sessionID),
                  config: runtime.getConfig(),
                  state,
                  now: now(),
                });
                if (decision.switchTo) {
                  await runtime.switchForRoles(sessionID, decision.switchTo, state);
                }
                if (decision.nextState) await runtime.setState(sessionID, decision.nextState);
                return { content: decision.reply };
              });
            },
          });

          editor.add({
            name: "request_plan_review",
            description:
              "Return control inline to the read-only Planner model when verification fails repeatedly, an assumption breaks, an unsettled design decision arises, or a `Re-plan if:` trigger appears.",
            options: { codemode: false },
            input: {
              type: "object",
              properties: {
                reason: {
                  type: "string",
                  description: "Short reason control is returning to the Planner.",
                },
                report: {
                  type: "string",
                  description:
                    "Concise status report: what is done, what was verified, what blocked or diverged.",
                },
              },
              required: ["reason", "report"],
              additionalProperties: false,
            },
            execute: async (input, context) => {
              const sessionID = context.sessionID;
              return runtime.withSessionLock(sessionID, async () => {
                await runtime.refreshConfig();
                const state = await runtime.getState(sessionID);
                const decision = decideRequestPlanReview({
                  rawInput: input,
                  isOrchestrator: await runtime.isOrchestratorSession(sessionID),
                  config: runtime.getConfig(),
                  state,
                  now: now(),
                });
                if (decision.switchTo) {
                  await runtime.switchForRoles(sessionID, decision.switchTo, state);
                }
                if (decision.nextState) await runtime.setState(sessionID, decision.nextState);
                return { content: decision.reply };
              });
            },
          });
        }),
      );

      track(
        await ctx.session.hook("prompt", async (event) => {
          const sessionID = event.sessionID;
          await runtime.withSessionLock(sessionID, async () => {
            await runtime.refreshConfig();
            const state = await runtime.getState(sessionID);
            const decision = decidePromptHook({
              isOrchestrator: await runtime.isOrchestratorSession(sessionID),
              config: runtime.getConfig(),
              state,
              now: now(),
            });
            if (decision.switchTo) {
              await runtime.switchForRoles(sessionID, decision.switchTo, state);
            }
            if (decision.nextState) await runtime.setState(sessionID, decision.nextState);
          });
        }),
      );

      track(
        await ctx.session.hook("context", async (event) => {
          await runtime.withSessionLock(event.sessionID, async () => {
            await runtime.refreshConfig();
            runtime.setSessionAgent(event.sessionID, event.agent);
            const mergedMeta = await runtime.resolveContextToolMeta(event.tools);
            const decision = decideContextHook({
              agent: event.agent,
              config: runtime.getConfig(),
              state: await runtime.getState(event.sessionID),
              toolNames: Object.keys(event.tools),
              toolMeta: mergedMeta,
              now: now(),
            });
            for (const name of decision.hideTools) {
              delete event.tools[name];
            }
            if (!decision.active) return;
            if (decision.nextState) await runtime.setState(event.sessionID, decision.nextState);
            if (decision.systemBlock) {
              event.system.push({ type: "text", text: decision.systemBlock });
            }
          });
        }),
      );

      track(
        await ctx.session.hook("compaction", async (event) => {
          await runtime.refreshConfig();
          const config = runtime.getConfig();
          if (event.agent !== config.agent) return;
          const state = await runtime.getState(event.sessionID);
          const roles = resolveRoles(resolveEffectiveConfig(config, state));
          const prompt = buildCompactionPlanPrompt(state, roles);
          if (prompt) {
            event.system.push({ type: "text", text: prompt });
          }
        }),
      );

      track(
        await ctx.permission.hook("evaluate", async (event) => {
          await runtime.refreshConfig();
          const config = runtime.getConfig();
          if (event.agent !== config.agent) return;
          const toolMeta = await runtime.resolvePermissionToolMeta(event.action);
          const state = await runtime.getState(event.sessionID);
          const roles = resolveRoles(resolveEffectiveConfig(config, state));
          const denial = shouldDenyPermission(
            state.phase,
            event.action,
            event.resources,
            roles.sameModel,
            toolMeta,
          );
          if (denial) {
            event.effect = "deny";
            event.message = denial;
          }
        }),
      );

      track(
        await ctx.tool.hook("execute.after", async (event) => {
          await runtime.withSessionLock(event.sessionID, async () => {
            await runtime.refreshConfig();
            const result = event.status === "completed" ? event.result : undefined;
            const state = await runtime.getState(event.sessionID);
            const decision = decideToolAfterHook({
              agent: event.agent,
              tool: event.tool,
              status: event.status,
              resultText: extractResultText(event.status, result),
              exitCode: extractExitCode(event.status, result),
              config: runtime.getConfig(),
              state,
              now: now(),
            });
            if (decision.switchTo) {
              await runtime.switchForRoles(event.sessionID, decision.switchTo, state);
            }
            if (decision.nextState) await runtime.setState(event.sessionID, decision.nextState);
            if (decision.notice) appendResultNotice(event, decision.notice);
          });
        }),
      );

      if (typeof ctx.command?.transform === "function") {
        const handleCommand = createOrchestratorCommandHandler(ctx, runtime);
        track(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "orchestrator",
              description:
                "Inspect or configure the orchestrator: status | cost | preset <name> [--session] | planner <provider/model[#variant]> [--session] | executor <provider/model[#variant]> [--session] | reset [--session]",
              execute: handleCommand,
            });
          }),
        );
      }

      if (typeof ctx.rpc?.register === "function") {
        try {
          const registration = await ctx.rpc.register(ORCHESTRATOR_RPC, {
            status: async (raw) => {
              await runtime.refreshConfig();
              const { sessionID } = decodeRpcStatusInput(raw);
              return runtime.statusFor(sessionID, await runtime.getState(sessionID));
            },
            setPreset: async (raw) => {
              const { preset, sessionID, scope } = decodeRpcSetPresetInput(raw);
              return runtime.applyPreset(preset, sessionID, scope);
            },
            setRoles: async (raw) => runtime.applyRoles(decodeRpcSetRolesInput(raw)),
          });
          track(registration);
          runtime.setEmitChanged(async (payload) => {
            await registration.events.emit("changed", payload);
          });
        } catch {
          // RPC registration is optional in test or headless hosts.
        }
      }

      const eventAbort = new AbortController();
      if (typeof ctx.event?.subscribe === "function") {
        void (async () => {
          try {
            const stream = await ctx.event.subscribe({ signal: eventAbort.signal });
            for await (const raw of stream) {
              if (eventAbort.signal.aborted) break;
              const action = classifyServerEvent(raw);
              if (action.kind === "agent_selected") {
                runtime.setSessionAgent(action.sessionID, action.agent);
              } else if (action.kind === "execution_started") {
                runtime.markSessionBusy(action.sessionID);
              } else if (action.kind === "execution_failed" || action.kind === "execution_idle") {
                await runtime.handleSessionIdleOrFailed(action.sessionID);
              } else if (action.kind === "turn_completed") {
                await runtime.handleTurnCompleted(action.sessionID);
              }
            }
          } catch {
            // Event stream closed or aborted during reload/shutdown.
          }
        })();
      }

      return async () => {
        eventAbort.abort();
        runtime.setEmitChanged(null);
        await Promise.allSettled(disposers.map((dispose) => dispose()));
      };
    },
  });
}

export default createPlugin();
