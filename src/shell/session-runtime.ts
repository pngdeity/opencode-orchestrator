import type { Plugin } from "@opencode/plugin";
import {
  buildStatusPayload,
  type CommandScope,
  checkRolesAvailability,
  decideTurnCompleted,
  extractAvailableModels,
  formatStatusText,
  resolveAvailableModel,
  selectModelForPhase,
  toModelPayload,
} from "../core/commands.ts";
import {
  formatModelRef,
  isRecord,
  resolveEffectiveConfig,
  resolveRoles,
  sameModelRef,
  validatePresetPatch,
  validateRoleOverridesPatch,
} from "../core/config.ts";
import { extractToolReadOnlyMeta, type ToolReadOnlyMeta } from "../core/prompts.ts";
import {
  clearSessionScope,
  initialState,
  keysToEvict,
  parseStoredState,
  serializeState,
  stateStorageKey,
  withSessionScope,
} from "../core/state.ts";
import type {
  ConfigPatch,
  ModelRef,
  OrchestratorConfig,
  OrchestratorStatusPayload,
  ResolvedRoles,
  SessionState,
} from "../core/types.ts";
import {
  readConfigFingerprint,
  reloadConfigIfChanged,
  saveConfigPatchToDisk,
} from "./config-store.ts";

const MAX_CACHED_SESSIONS = 256;

function setBounded<K extends string, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize = MAX_CACHED_SESSIONS,
): void {
  for (const oldKey of keysToEvict([...map.keys()], key, maxSize)) {
    map.delete(oldKey as K);
  }
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
}

function addBounded(set: Set<string>, key: string, maxSize = MAX_CACHED_SESSIONS): void {
  for (const oldKey of keysToEvict([...set], key, maxSize)) {
    set.delete(oldKey);
  }
  set.add(key);
}

function oppositeRoleFor(target: ModelRef, roles: ResolvedRoles): ModelRef {
  return sameModelRef(target, roles.executor) ? roles.planner : roles.executor;
}

function isNamespacedToolName(name: string): boolean {
  return /[.:/]|__/.test(name);
}

export function createSessionRuntime(
  ctx: Plugin.Context,
  init: {
    config: OrchestratorConfig;
    configFingerprint: string | null;
    configPath: string;
    now: () => number;
  },
) {
  let config = init.config;
  let configFingerprint = init.configFingerprint;
  const { configPath, now } = init;

  const states = new Map<string, SessionState>();
  const sessionAgents = new Map<string, string>();
  const sessionLocks = new Map<string, Promise<unknown>>();
  const busySessions = new Set<string>();
  const pendingSwitches = new Set<string>();
  const toolMetaCache = new Map<string, ToolReadOnlyMeta>();
  const lastModelWarnings = new Map<string, string>();
  let emitChanged: ((payload: OrchestratorStatusPayload) => Promise<void>) | null = null;

  function withSessionLock<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    if (!sessionID) return fn();
    const prev = sessionLocks.get(sessionID) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    sessionLocks.set(sessionID, tail);
    void tail.finally(() => {
      if (sessionLocks.get(sessionID) === tail) {
        sessionLocks.delete(sessionID);
      }
    });
    return run;
  }

  async function refreshConfig(): Promise<void> {
    const reloaded = await reloadConfigIfChanged(configPath, configFingerprint);
    if (!reloaded) return;
    config = reloaded.config;
    configFingerprint = reloaded.fingerprint;
  }

  async function refreshToolMetaCache(): Promise<void> {
    if (typeof ctx.tool?.list !== "function") return;
    try {
      const list = await ctx.tool.list();
      if (!Array.isArray(list)) return;
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const id =
          typeof entry.id === "string" && entry.id.length > 0
            ? entry.id
            : typeof entry.name === "string"
              ? entry.name
              : "";
        if (!id) continue;
        const meta = extractToolReadOnlyMeta(entry);
        if (
          meta.readOnlyHint !== undefined ||
          meta.destructiveHint !== undefined ||
          meta.permission !== undefined
        ) {
          setBounded(toolMetaCache, id, meta);
        }
      }
    } catch {
      // Tool metadata lookup is best-effort.
    }
  }

  async function resolveContextToolMeta(
    tools: Record<string, unknown>,
  ): Promise<Map<string, ToolReadOnlyMeta>> {
    const toolNames = Object.keys(tools);
    if (toolNames.some((n) => isNamespacedToolName(n) && !toolMetaCache.has(n))) {
      await refreshToolMetaCache();
    }
    const mergedMeta = new Map<string, ToolReadOnlyMeta>(toolMetaCache);
    for (const name of toolNames) {
      const inlineMeta = extractToolReadOnlyMeta(tools[name]);
      if (
        inlineMeta.readOnlyHint !== undefined ||
        inlineMeta.destructiveHint !== undefined ||
        inlineMeta.permission !== undefined
      ) {
        mergedMeta.set(name, { ...mergedMeta.get(name), ...inlineMeta });
      }
    }
    return mergedMeta;
  }

  async function resolvePermissionToolMeta(action: string): Promise<ToolReadOnlyMeta | undefined> {
    if (isNamespacedToolName(action) && !toolMetaCache.has(action)) {
      await refreshToolMetaCache();
    }
    return toolMetaCache.get(action);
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

  function statusFor(sessionID: string, state: SessionState): OrchestratorStatusPayload {
    const effective = resolveEffectiveConfig(config, state);
    return buildStatusPayload(
      sessionID,
      config,
      resolveRoles(effective),
      state,
      pendingSwitches.has(sessionID),
    );
  }

  async function setState(sessionID: string, next: SessionState): Promise<void> {
    setBounded(states, sessionID, next);
    try {
      await ctx.storage.set(stateStorageKey(sessionID), serializeState(next));
    } catch {
      // Storage write failure keeps in-memory state active.
    }
    if (emitChanged) {
      await emitChanged(statusFor(sessionID, next)).catch(() => {});
    }
  }

  function setSessionAgent(sessionID: string, agent: string): void {
    setBounded(sessionAgents, sessionID, agent);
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

  async function getModelCatalog() {
    if (typeof ctx.model?.list !== "function") return [];
    try {
      return extractAvailableModels(await ctx.model.list());
    } catch {
      return [];
    }
  }

  async function formatStatusWithWarnings(status: OrchestratorStatusPayload): Promise<string> {
    const state = status.sessionID ? await getState(status.sessionID) : initialState(now());
    const roles = resolveRoles(resolveEffectiveConfig(config, state));
    const warnings = checkRolesAvailability(roles, await getModelCatalog());
    const base = formatStatusText(status);
    return warnings.length > 0 ? `${base}\n${warnings.map((w) => `  ${w}`).join("\n")}` : base;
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

  async function sendDedupedWarning(sessionID: string, text: string): Promise<void> {
    if (lastModelWarnings.get(sessionID) === text) return;
    setBounded(lastModelWarnings, sessionID, text);
    await sendNotice(sessionID, text);
  }

  async function switchModel(sessionID: string, ref: ModelRef): Promise<void> {
    await ctx.session.switchModel({
      sessionID: sessionID as never,
      model: toModelPayload(ref),
    });
  }

  async function safeSwitchModel(
    sessionID: string,
    target: ModelRef,
    oppositeRole: ModelRef,
  ): Promise<void> {
    const catalog = await getModelCatalog();
    const resolved = resolveAvailableModel(target, oppositeRole, catalog);
    if (resolved.warning) {
      await sendDedupedWarning(sessionID, resolved.warning);
    }
    try {
      await switchModel(sessionID, resolved.target);
      if (!resolved.warning) {
        lastModelWarnings.delete(sessionID);
      }
      return;
    } catch (error) {
      if (!resolved.degraded && !sameModelRef(target, oppositeRole)) {
        const msg = error instanceof Error ? error.message : String(error);
        await sendDedupedWarning(
          sessionID,
          `[orchestrator] Failed switching to ${formatModelRef(target)} (${msg}). Falling back to ${formatModelRef(oppositeRole)}.`,
        );
        try {
          await switchModel(sessionID, oppositeRole);
          return;
        } catch (fallbackError) {
          const fbMsg =
            fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          await sendDedupedWarning(
            sessionID,
            `[orchestrator] Fallback switch to ${formatModelRef(oppositeRole)} also failed (${fbMsg}).`,
          );
          return;
        }
      }
      const msg = error instanceof Error ? error.message : String(error);
      await sendDedupedWarning(
        sessionID,
        `[orchestrator] Failed switching to ${formatModelRef(resolved.target)} (${msg}).`,
      );
    }
  }

  async function switchForRoles(
    sessionID: string,
    target: ModelRef,
    state: SessionState,
  ): Promise<void> {
    pendingSwitches.delete(sessionID);
    const roles = resolveRoles(resolveEffectiveConfig(config, state));
    await safeSwitchModel(sessionID, target, oppositeRoleFor(target, roles));
  }

  async function commitPatchUnlocked(
    patch: ConfigPatch,
    sessionID?: string,
    scope: CommandScope = "global",
  ): Promise<OrchestratorStatusPayload> {
    const sid = sessionID ?? "";
    if (scope === "session" && sid) {
      const current = await getState(sid);
      const next = withSessionScope(current, patch, now());
      const isOrch = await isOrchestratorSession(sid);
      const defer = isOrch && busySessions.has(sid);
      if (defer) {
        addBounded(pendingSwitches, sid);
      } else {
        pendingSwitches.delete(sid);
      }
      await setState(sid, next);
      if (isOrch && !defer) {
        const roles = resolveRoles(resolveEffectiveConfig(config, next));
        const target = selectModelForPhase(next.phase, roles);
        await safeSwitchModel(sid, target, oppositeRoleFor(target, roles));
      }
      return statusFor(sid, next);
    }
    config = await saveConfigPatchToDisk(configPath, patch);
    configFingerprint = await readConfigFingerprint(configPath);
    const state = sid ? await getState(sid) : initialState(now());
    const roles = resolveRoles(resolveEffectiveConfig(config, state));
    if (sid && (await isOrchestratorSession(sid))) {
      if (busySessions.has(sid)) {
        addBounded(pendingSwitches, sid);
      } else {
        pendingSwitches.delete(sid);
        const target = selectModelForPhase(state.phase, roles);
        await safeSwitchModel(sid, target, oppositeRoleFor(target, roles));
      }
    }
    const payload = statusFor(sid, state);
    if (emitChanged) await emitChanged(payload).catch(() => {});
    return payload;
  }

  async function applyRolesUnlocked(input: {
    planner?: string;
    executor?: string;
    clear?: boolean;
    sessionID?: string;
    scope?: CommandScope;
  }): Promise<OrchestratorStatusPayload> {
    await refreshConfig();
    const result = validateRoleOverridesPatch(input);
    if (!result.ok) throw new Error(result.error);
    return commitPatchUnlocked(result.value, input.sessionID, input.scope ?? "global");
  }

  async function applyPreset(
    presetName: string,
    sessionID?: string,
    scope: CommandScope = "global",
  ): Promise<OrchestratorStatusPayload> {
    return withSessionLock(sessionID ?? "", async () => {
      await refreshConfig();
      const result = validatePresetPatch(config, presetName);
      if (!result.ok) throw new Error(result.error);
      return commitPatchUnlocked(result.value, sessionID, scope);
    });
  }

  async function applyRoles(input: {
    planner?: string;
    executor?: string;
    clear?: boolean;
    sessionID?: string;
    scope?: CommandScope;
  }): Promise<OrchestratorStatusPayload> {
    return withSessionLock(input.sessionID ?? "", () => applyRolesUnlocked(input));
  }

  async function resetSession(
    sessionID: string,
    scope: CommandScope = "global",
  ): Promise<OrchestratorStatusPayload> {
    if (scope === "session") {
      return withSessionLock(sessionID, async () => {
        const cleared = clearSessionScope(initialState(now()), now());
        const isOrch = await isOrchestratorSession(sessionID);
        if (isOrch && busySessions.has(sessionID)) {
          addBounded(pendingSwitches, sessionID);
        } else {
          pendingSwitches.delete(sessionID);
        }
        await setState(sessionID, cleared);
        const roles = resolveRoles(resolveEffectiveConfig(config, cleared));
        if (isOrch && !busySessions.has(sessionID)) {
          await safeSwitchModel(sessionID, roles.planner, roles.executor);
        }
        return statusFor(sessionID, cleared);
      });
    }
    return withSessionLock(sessionID, async () => {
      const updated = await applyRolesUnlocked({ clear: true, sessionID });
      const resetState = clearSessionScope(initialState(now()), now());
      await setState(sessionID, resetState);
      if (!busySessions.has(sessionID) && (await isOrchestratorSession(sessionID))) {
        const roles = resolveRoles(resolveEffectiveConfig(config, resetState));
        await safeSwitchModel(sessionID, roles.planner, roles.executor);
      }
      return updated;
    });
  }

  function markSessionBusy(sessionID: string): void {
    addBounded(busySessions, sessionID);
  }

  async function handleSessionIdleOrFailed(sessionID: string): Promise<void> {
    busySessions.delete(sessionID);
    if (!pendingSwitches.has(sessionID)) return;
    await withSessionLock(sessionID, async () => {
      if (!pendingSwitches.delete(sessionID)) return;
      await refreshConfig();
      const state = await getState(sessionID);
      if (await isOrchestratorSession(sessionID)) {
        const roles = resolveRoles(resolveEffectiveConfig(config, state));
        const target = selectModelForPhase(state.phase, roles);
        await safeSwitchModel(sessionID, target, oppositeRoleFor(target, roles));
      }
      if (emitChanged) {
        await emitChanged(statusFor(sessionID, state)).catch(() => {});
      }
    });
  }

  async function handleTurnCompleted(sessionID: string): Promise<void> {
    busySessions.delete(sessionID);
    await withSessionLock(sessionID, async () => {
      await refreshConfig();
      const isOrch = await isOrchestratorSession(sessionID);
      const state = await getState(sessionID);
      const decision = decideTurnCompleted({
        isOrchestrator: isOrch,
        config,
        state,
        now: now(),
      });
      const hadPending = pendingSwitches.delete(sessionID);
      const effectiveState = decision.nextState ?? state;
      const roles = resolveRoles(resolveEffectiveConfig(config, effectiveState));
      if (decision.switchTo) {
        await safeSwitchModel(
          sessionID,
          decision.switchTo,
          oppositeRoleFor(decision.switchTo, roles),
        );
      } else if (hadPending && isOrch) {
        const target = selectModelForPhase(effectiveState.phase, roles);
        await safeSwitchModel(sessionID, target, oppositeRoleFor(target, roles));
      }
      if (decision.nextState) {
        await setState(sessionID, decision.nextState);
      } else if (hadPending && emitChanged) {
        await emitChanged(statusFor(sessionID, state)).catch(() => {});
      }
    });
  }

  return {
    getConfig: () => config,
    setEmitChanged: (fn: ((payload: OrchestratorStatusPayload) => Promise<void>) | null) => {
      emitChanged = fn;
    },
    withSessionLock,
    refreshConfig,
    refreshToolMetaCache,
    resolveContextToolMeta,
    resolvePermissionToolMeta,
    getState,
    setState,
    setSessionAgent,
    isOrchestratorSession,
    statusFor,
    formatStatusWithWarnings,
    sendNotice,
    safeSwitchModel,
    switchForRoles,
    applyPreset,
    applyRoles,
    resetSession,
    markSessionBusy,
    handleSessionIdleOrFailed,
    handleTurnCompleted,
  };
}

export type SessionRuntime = ReturnType<typeof createSessionRuntime>;
