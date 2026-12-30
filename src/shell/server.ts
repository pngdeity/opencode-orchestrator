import { Plugin } from "@opencode/plugin";
import {
  buildStatusPayload,
  classifyServerEvent,
  decideContextHook,
  decideExitPlanMode,
  decidePromptHook,
  decideRequestPlanReview,
  decideToolAfterHook,
  decideTurnCompleted,
  decodeRpcSetPresetInput,
  decodeRpcSetRolesInput,
  decodeRpcStatusInput,
  extractExitCode,
  extractPromptText,
  extractResultText,
  formatStatusText,
  parseCommandArgs,
  toModelPayload,
} from "../core/commands.ts";
import {
  DEFAULT_PRESET,
  isRecord,
  resolveRoles,
  validatePresetPatch,
  validateRoleOverridesPatch,
} from "../core/config.ts";
import { shouldDenyPermission } from "../core/prompts.ts";
import { initialState, parseStoredState, serializeState, stateStorageKey } from "../core/state.ts";
import type { ModelRef, OrchestratorStatusPayload, SessionState } from "../core/types.ts";
import {
  loadConfigFromDisk,
  readConfigFingerprint,
  reloadConfigIfChanged,
  saveConfigPatchToDisk,
} from "./config-store.ts";
import { ORCHESTRATOR_RPC } from "./rpc.ts";

const MAX_CACHED_SESSIONS = 256;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize = MAX_CACHED_SESSIONS): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export type SetupDeps = {
  now?: () => number;
  env?: Record<string, string | undefined>;
};

function appendResultNotice(event: unknown, notice: string): void {
  if (!isRecord(event) || event.status !== "completed" || !isRecord(event.result)) return;
  const content = event.result.content;
  if (typeof content === "string") {
    event.result.content = content.length > 0 ? `${content}\n\n${notice}` : notice;
    return;
  }
  if (Array.isArray(content)) {
    content.push({ type: "text", text: notice });
    return;
  }
  event.result.content = notice;
}

export function createPlugin(deps?: SetupDeps) {
  const now = deps?.now ?? (() => Date.now());
  const env = deps?.env ?? process.env;

  return Plugin.define({
    id: "orchestrator",
    setup: async (ctx) => {
      if (env.ORCHESTRATOR_DISABLE === "1") return;

      const loaded = await loadConfigFromDisk(ctx.options, env);
      let config = loaded.config;
      let configFingerprint = loaded.fingerprint;
      const configPath = loaded.configPath;
      if (config.disabled) return;

      const states = new Map<string, SessionState>();
      const sessionAgents = new Map<string, string>();
      let emitChanged: ((payload: OrchestratorStatusPayload) => Promise<void>) | null = null;

      async function refreshConfig(): Promise<void> {
        const reloaded = await reloadConfigIfChanged(configPath, configFingerprint);
        if (!reloaded) return;
        config = reloaded.config;
        configFingerprint = reloaded.fingerprint;
      }

      async function getState(sessionID: string): Promise<SessionState> {
        const cached = states.get(sessionID);
        if (cached) return cached;
        try {
          const parsed = parseStoredState(await ctx.storage.get(stateStorageKey(sessionID)));
          if (parsed) {
            setBounded(states, sessionID, parsed);
            return parsed;
          }
        } catch {
          // Storage read failure falls back to initial in-memory state.
        }
        const fresh = initialState(now());
        setBounded(states, sessionID, fresh);
        return fresh;
      }

      async function setState(sessionID: string, next: SessionState): Promise<void> {
        setBounded(states, sessionID, next);
        try {
          await ctx.storage.set(stateStorageKey(sessionID), serializeState(next));
        } catch {
          // Storage write failure keeps in-memory state active.
        }
        if (emitChanged) {
          await emitChanged(
            buildStatusPayload(sessionID, config, resolveRoles(config), next),
          ).catch(() => {});
        }
      }

      async function isOrchestratorSession(sessionID: string): Promise<boolean> {
        try {
          const info = await ctx.session.get({ sessionID });
          if (isRecord(info) && typeof info.agent === "string") {
            setBounded(sessionAgents, sessionID, info.agent);
            return info.agent === config.agent;
          }
        } catch {
          // Fall back to last known agent when session lookup is unavailable.
        }
        const cached = sessionAgents.get(sessionID);
        return cached === config.agent;
      }

      async function switchModel(sessionID: string, ref: ModelRef): Promise<void> {
        await ctx.session.switchModel({
          sessionID: sessionID as never,
          model: toModelPayload(ref),
        });
      }

      async function sendNotice(sessionID: string, text: string): Promise<void> {
        try {
          await ctx.session.synthetic({
            sessionID: sessionID as never,
            text,
            delivery: "queue",
            resume: false,
          });
        } catch {
          // Synthetic delivery is informational.
        }
      }

      async function commitPatch(
        patch: Parameters<typeof saveConfigPatchToDisk>[1],
        sessionID?: string,
      ): Promise<OrchestratorStatusPayload> {
        config = await saveConfigPatchToDisk(configPath, patch);
        configFingerprint = await readConfigFingerprint(configPath);
        const roles = resolveRoles(config);
        const sid = sessionID ?? "";
        const state = sid ? await getState(sid) : initialState(now());
        if (sid && (await isOrchestratorSession(sid))) {
          const target = state.phase === "executor" ? roles.executor : roles.planner;
          await switchModel(sid, target).catch(() => {});
        }
        const payload = buildStatusPayload(sid, config, roles, state);
        if (emitChanged) await emitChanged(payload).catch(() => {});
        return payload;
      }

      async function applyPreset(
        presetName: string,
        sessionID?: string,
      ): Promise<OrchestratorStatusPayload> {
        const result = validatePresetPatch(config, presetName);
        if (!result.ok) throw new Error(result.error);
        return commitPatch(result.value, sessionID);
      }

      async function applyRoles(input: {
        planner?: string;
        executor?: string;
        clear?: boolean;
        sessionID?: string;
      }): Promise<OrchestratorStatusPayload> {
        const result = validateRoleOverridesPatch(input);
        if (!result.ok) throw new Error(result.error);
        return commitPatch(result.value, input.sessionID);
      }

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
              const decision = decideExitPlanMode({
                rawInput: input,
                isOrchestrator: await isOrchestratorSession(sessionID),
                config,
                state: await getState(sessionID),
                now: now(),
              });
              if (decision.switchTo) await switchModel(sessionID, decision.switchTo);
              if (decision.nextState) await setState(sessionID, decision.nextState);
              return { content: decision.reply };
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
              const decision = decideRequestPlanReview({
                rawInput: input,
                isOrchestrator: await isOrchestratorSession(sessionID),
                config,
                state: await getState(sessionID),
                now: now(),
              });
              if (decision.switchTo) await switchModel(sessionID, decision.switchTo);
              if (decision.nextState) await setState(sessionID, decision.nextState);
              return { content: decision.reply };
            },
          });
        }),
      );

      track(
        await ctx.session.hook("prompt", async (event) => {
          await refreshConfig();
          const sessionID = event.sessionID;
          const decision = decidePromptHook({
            isOrchestrator: await isOrchestratorSession(sessionID),
            config,
            state: await getState(sessionID),
            now: now(),
          });
          if (decision.switchTo) await switchModel(sessionID, decision.switchTo).catch(() => {});
          if (decision.nextState) await setState(sessionID, decision.nextState);
        }),
      );

      track(
        await ctx.session.hook("context", async (event) => {
          await refreshConfig();
          setBounded(sessionAgents, event.sessionID, event.agent);
          const decision = decideContextHook({
            agent: event.agent,
            config,
            state: await getState(event.sessionID),
            toolNames: Object.keys(event.tools),
            now: now(),
          });
          for (const name of decision.hideTools) {
            delete event.tools[name];
          }
          if (!decision.active) return;
          if (decision.nextState) await setState(event.sessionID, decision.nextState);
          if (decision.systemBlock) {
            event.system.push({ type: "text", text: decision.systemBlock });
          }
        }),
      );

      track(
        await ctx.permission.hook("evaluate", async (event) => {
          if (event.agent !== config.agent) return;
          const roles = resolveRoles(config);
          const state = await getState(event.sessionID);
          const denial = shouldDenyPermission(
            state.phase,
            event.action,
            event.resources,
            roles.sameModel,
          );
          if (denial) {
            event.effect = "deny";
            event.message = denial;
          }
        }),
      );

      track(
        await ctx.tool.hook("execute.after", async (event) => {
          const result = event.status === "completed" ? event.result : undefined;
          const decision = decideToolAfterHook({
            agent: event.agent,
            tool: event.tool,
            status: event.status,
            resultText: extractResultText(event.status, result),
            exitCode: extractExitCode(event.status, result),
            config,
            state: await getState(event.sessionID),
            now: now(),
          });
          if (decision.switchTo)
            await switchModel(event.sessionID, decision.switchTo).catch(() => {});
          if (decision.nextState) await setState(event.sessionID, decision.nextState);
          if (decision.notice) appendResultNotice(event, decision.notice);
        }),
      );

      if (typeof ctx.command?.transform === "function") {
        track(
          await ctx.command.transform((editor) => {
            editor.add({
              name: "orchestrator",
              description:
                "Inspect or configure the orchestrator: status | preset <name> | planner <provider/model[#variant]> | executor <provider/model[#variant]> | reset",
              execute: async (input) => {
                await refreshConfig();
                const sid = input.sessionID;
                const parsed = parseCommandArgs(extractPromptText(input.prompt));
                try {
                  switch (parsed.kind) {
                    case "status": {
                      const state = await getState(sid);
                      await sendNotice(
                        sid,
                        formatStatusText(
                          buildStatusPayload(sid, config, resolveRoles(config), state),
                        ),
                      );
                      return;
                    }
                    case "preset": {
                      if (!parsed.name) {
                        await sendNotice(
                          sid,
                          `Usage: /orchestrator preset <${Object.keys(config.presets).join("|")}>`,
                        );
                        return;
                      }
                      await sendNotice(sid, formatStatusText(await applyPreset(parsed.name, sid)));
                      return;
                    }
                    case "planner": {
                      const ref = parsed.ref;
                      if (!ref) return;
                      await sendNotice(
                        sid,
                        formatStatusText(await applyRoles({ planner: ref, sessionID: sid })),
                      );
                      return;
                    }
                    case "executor": {
                      const ref = parsed.ref;
                      if (!ref) return;
                      await sendNotice(
                        sid,
                        formatStatusText(await applyRoles({ executor: ref, sessionID: sid })),
                      );
                      return;
                    }
                    case "reset": {
                      const status = await applyRoles({ clear: true, sessionID: sid });
                      await setState(sid, initialState(now()));
                      if (await isOrchestratorSession(sid)) {
                        await switchModel(sid, resolveRoles(config).planner).catch(() => {});
                      }
                      await sendNotice(
                        sid,
                        `Reset orchestrator overrides to preset "${status.preset || DEFAULT_PRESET}".`,
                      );
                      return;
                    }
                    case "usage":
                      await sendNotice(
                        sid,
                        "Usage: /orchestrator [status | preset <name> | planner <ref> | executor <ref> | reset]",
                      );
                      return;
                  }
                } catch (error) {
                  const msg = error instanceof Error ? error.message : String(error);
                  await sendNotice(sid, `orchestrator error: ${msg}`);
                }
              },
            });
          }),
        );
      }

      if (typeof ctx.rpc?.register === "function") {
        try {
          const registration = await ctx.rpc.register(ORCHESTRATOR_RPC, {
            status: async (raw) => {
              await refreshConfig();
              const { sessionID } = decodeRpcStatusInput(raw);
              return buildStatusPayload(
                sessionID,
                config,
                resolveRoles(config),
                await getState(sessionID),
              );
            },
            setPreset: async (raw) => {
              const { preset, sessionID } = decodeRpcSetPresetInput(raw);
              return applyPreset(preset, sessionID);
            },
            setRoles: async (raw) => applyRoles(decodeRpcSetRolesInput(raw)),
          });
          track(registration);
          emitChanged = async (payload) => {
            await registration.events.emit("changed", payload);
          };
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
                setBounded(sessionAgents, action.sessionID, action.agent);
              } else if (action.kind === "turn_completed") {
                await refreshConfig();
                const decision = decideTurnCompleted({
                  isOrchestrator: await isOrchestratorSession(action.sessionID),
                  config,
                  state: await getState(action.sessionID),
                  now: now(),
                });
                if (decision.switchTo) {
                  await switchModel(action.sessionID, decision.switchTo).catch(() => {});
                }
                if (decision.nextState) {
                  await setState(action.sessionID, decision.nextState);
                }
              }
            }
          } catch {
            // Event stream closed or aborted during reload/shutdown.
          }
        })();
      }

      return async () => {
        eventAbort.abort();
        emitChanged = null;
        await Promise.allSettled(disposers.map((dispose) => dispose()));
      };
    },
  });
}

export default createPlugin();
