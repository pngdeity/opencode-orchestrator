/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import type { RGBA } from "@opentui/core";
import { createSignal } from "solid-js";
import {
  computeSessionBilling,
  extractBillingMessages,
  extractModelPricing,
  formatCostReport,
} from "../core/billing.ts";
import { type Role, roleColor } from "../core/tui-theme.ts";
import {
  buildCatalogModelOptions,
  buildPresetDialogOptions,
  classifyTuiEvent,
  DEFAULT_POLL_MS,
  detectEscalationToast,
  extractCatalogModels,
  formatFooterBadge,
  formatSidebarModel,
  isStatusPayload,
  type ModelPickerChoice,
  nextPollDelayMs,
  type PresetDialogChoice,
  sameStatus,
  shouldPollRefresh,
} from "../core/tui-view.ts";
import type { OrchestratorStatusPayload } from "../core/types.ts";
import { ORCHESTRATOR_RPC } from "./rpc.ts";

export type TuiDeps = {
  env?: Record<string, string | undefined>;
  pollBaseMs?: number;
};

export function createTuiPlugin(deps?: TuiDeps) {
  const env = deps?.env ?? process.env;
  const pollBaseMs = deps?.pollBaseMs ?? DEFAULT_POLL_MS;

  return Plugin.define({
    id: "orchestrator",
    setup(ctx) {
      if (env.ORCHESTRATOR_DISABLE === "1") return () => {};

      const rpc = ctx.client.rpc(ORCHESTRATOR_RPC);
      const rpcOptions = () => ({
        location: ctx.location ?? ctx.data.location.default(),
      });

      const [status, setStatus] = createSignal<OrchestratorStatusPayload | null>(null);
      let activeSessionID: string | undefined;
      let consecutiveErrors = 0;
      let disposed = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;

      function publish(next: OrchestratorStatusPayload | null): void {
        const prev = status();
        const escalation = detectEscalationToast(prev, next);
        if (escalation) {
          ctx.ui.toast.show({
            variant: "warning",
            title: escalation.title,
            message: escalation.message,
          });
        }
        if (!sameStatus(prev, next)) {
          setStatus(next);
        }
      }

      function computeLiveBilling(sessionID: string, current: OrchestratorStatusPayload | null) {
        if (!current) return null;
        const msgList =
          typeof ctx.data.session.message?.list === "function"
            ? ctx.data.session.message.list(sessionID)
            : [];
        const familyIds =
          typeof ctx.data.session.family === "function" ? ctx.data.session.family(sessionID) : [];
        let subagentCost = 0;
        let subagentCount = 0;
        for (const id of familyIds) {
          if (id === sessionID) continue;
          subagentCount += 1;
          if (typeof ctx.data.session.cost === "function") {
            const c = ctx.data.session.cost(id);
            if (typeof c === "number" && Number.isFinite(c) && c > 0) subagentCost += c;
          }
        }
        const modelsRaw =
          typeof ctx.data.location.model?.list === "function"
            ? ctx.data.location.model.list(rpcOptions().location)
            : [];
        return computeSessionBilling({
          messages: extractBillingMessages(msgList),
          plannerRef: current.planner,
          executorRef: current.executor,
          sameModel: current.sameModel,
          subagentCost,
          subagentCount,
          pricing: extractModelPricing(modelsRaw),
          sessionCostWarnUsd: current.sessionCostWarnUsd,
        });
      }

      async function pickModelRef(title: string, currentRef: string): Promise<string | undefined> {
        const modelsRaw =
          typeof ctx.data.location.model?.list === "function"
            ? ctx.data.location.model.list(rpcOptions().location)
            : [];
        const catalog = extractCatalogModels(modelsRaw);
        if (catalog.length > 0) {
          const options = buildCatalogModelOptions(catalog, currentRef);
          const currentValue = options.find(
            (opt) => opt.value.kind === "ref" && opt.value.ref === currentRef,
          )?.value;
          const choice = await ctx.ui.dialog.select<ModelPickerChoice>({
            title,
            placeholder: "Select a model or type custom ref",
            options,
            ...(currentValue ? { current: currentValue } : {}),
          });
          if (!choice) return undefined;
          if (choice.kind === "ref") return choice.ref;
        }
        const typed = await ctx.ui.dialog.prompt({
          title,
          description: "Enter provider/model[#variant]",
          placeholder: currentRef,
          value: currentRef,
        });
        return typed?.trim() || undefined;
      }

      function schedulePoll(): void {
        if (disposed) return;
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
        }
        pollTimer = setTimeout(
          () => {
            pollTimer = undefined;
            const sid = currentSessionID();
            const shouldRefresh = shouldPollRefresh({
              currentSessionID: sid,
              activeSessionID,
              activeAgent: activeAgentFor(sid),
              status: status(),
              consecutiveErrors,
            });
            if (shouldRefresh) {
              void refresh(sid).finally(() => schedulePoll());
              return;
            }
            schedulePoll();
          },
          nextPollDelayMs(consecutiveErrors, pollBaseMs),
        );
      }

      function currentSessionID(): string | undefined {
        const route = ctx.ui.router.current();
        return route.type === "session" ? route.sessionID : undefined;
      }

      function activeAgentFor(sessionID: string | undefined): string | undefined {
        if (!sessionID) return undefined;
        const info = ctx.data.session.get(sessionID);
        if (info && typeof info === "object" && "agent" in info && typeof info.agent === "string") {
          return info.agent;
        }
        return undefined;
      }

      async function refresh(sessionID?: string): Promise<OrchestratorStatusPayload | null> {
        const sid = sessionID ?? currentSessionID();
        activeSessionID = sid;
        if (!sid) {
          publish(null);
          return null;
        }
        try {
          const raw = await rpc.status({ sessionID: sid }, rpcOptions());
          if (isStatusPayload(raw)) {
            consecutiveErrors = 0;
            publish(raw);
            return raw;
          }
          consecutiveErrors += 1;
        } catch {
          consecutiveErrors += 1;
        }
        return status();
      }

      function showError(cause: unknown): void {
        ctx.ui.toast.show({
          variant: "error",
          title: "Orchestrator",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }

      async function openPicker(): Promise<void> {
        const sid = currentSessionID();
        if (!sid) {
          await ctx.ui.dialog.alert({
            title: "Orchestrator",
            message: "Open a session before configuring the orchestrator.",
          });
          return;
        }

        const current = await refresh(sid);
        if (!current) {
          await ctx.ui.dialog.alert({
            title: "Orchestrator",
            message: "Orchestrator server plugin is unavailable.",
          });
          return;
        }

        const options = buildPresetDialogOptions(current);
        const currentValue = options.find(
          (opt) => opt.value.kind === "preset" && opt.value.name === current.preset,
        )?.value;
        const choice = await ctx.ui.dialog.select<PresetDialogChoice>({
          title: "Orchestrator",
          placeholder: "Select a preset or action",
          options,
          ...(currentValue ? { current: currentValue } : {}),
        });
        if (!choice) return;

        try {
          if (choice.kind === "preset") {
            const updated = await rpc.setPreset(
              { preset: choice.name, sessionID: sid },
              rpcOptions(),
            );
            if (isStatusPayload(updated)) publish(updated);
            ctx.ui.toast.show({
              variant: "success",
              title: "Orchestrator",
              message: `Preset set to "${choice.name}"`,
            });
            return;
          }

          if (choice.kind === "cost") {
            const billing = computeLiveBilling(sid, current);
            if (!billing) return;
            await ctx.ui.dialog.alert({
              title: "Orchestrator Cost",
              message: formatCostReport(current, billing),
            });
            return;
          }

          if (choice.kind === "session_preset") {
            const presetOptions = current.presets.map((p) => ({
              title: p.name === current.preset ? `${p.name} (active)` : p.name,
              value: p.name,
              description: p.description || `${p.planner} -> ${p.executor}`,
              category: "Presets",
            }));
            const picked = await ctx.ui.dialog.select<string>({
              title: "Session Preset",
              placeholder: "Choose a preset for this session only",
              options: presetOptions,
              current: current.preset,
            });
            if (!picked) return;
            const updated = await rpc.setPreset(
              { preset: picked, sessionID: sid, scope: "session" },
              rpcOptions(),
            );
            if (isStatusPayload(updated)) publish(updated);
            ctx.ui.toast.show({
              variant: "success",
              title: "Orchestrator",
              message: `Session preset set to "${picked}"`,
            });
            return;
          }

          if (choice.kind === "reset") {
            const updated = await rpc.setRoles({ clear: true, sessionID: sid }, rpcOptions());
            if (isStatusPayload(updated)) publish(updated);
            ctx.ui.toast.show({
              variant: "success",
              title: "Orchestrator",
              message: "Cleared custom role overrides",
            });
            return;
          }

          const planner = await pickModelRef("Orchestrator Planner", current.planner);
          if (!planner) return;

          const executor = await pickModelRef("Orchestrator Executor", current.executor);
          if (!executor) return;

          const updated = await rpc.setRoles({ planner, executor, sessionID: sid }, rpcOptions());
          if (isStatusPayload(updated)) publish(updated);
          ctx.ui.toast.show({
            variant: "success",
            title: "Orchestrator",
            message: `Updated roles: ${planner} -> ${executor}`,
          });
        } catch (cause) {
          showError(cause);
        }
      }

      const unlisten = ctx.data.listen((event) => {
        const action = classifyTuiEvent(event.details, currentSessionID());
        if (action.kind === "publish") {
          consecutiveErrors = 0;
          publish(action.status);
          schedulePoll();
          return;
        }
        if (action.kind === "refresh") {
          void refresh();
        }
      });

      const unlistenRpc = rpc.events.on("changed", (event) => {
        const action = classifyTuiEvent(event, currentSessionID());
        if (action.kind === "publish") {
          consecutiveErrors = 0;
          publish(action.status);
          schedulePoll();
        }
      });

      void refresh().finally(() => schedulePoll());

      ctx.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "orchestrator.picker",
            title: "Orchestrator",
            description: "Switch orchestrator preset or planner/executor models",
            group: "Orchestrator",
            palette: true,
            slash: { name: "orchestrator", arguments: true },
            run: async (input) => {
              const args = input?.trim();
              const sid = currentSessionID();
              if (!args || !sid) {
                await openPicker();
                return;
              }
              try {
                await ctx.client.session.command({
                  sessionID: sid,
                  name: "orchestrator",
                  text: args,
                });
                await refresh(sid);
              } catch (cause) {
                showError(cause);
              }
            },
          },
        ],
      }));

      function fgProps(role: Role): { fg: string | RGBA } | Record<never, never> {
        const token = roleColor(ctx.theme, role);
        return token !== undefined ? { fg: token as string | RGBA } : {};
      }

      const unregisterFooter = ctx.ui.slot({
        append: "prompt.footer.status",
        render(input) {
          const badge = () =>
            formatFooterBadge(status(), activeAgentFor(input.sessionID), input.sessionID);
          return (
            <>
              {(() => {
                const current = badge();
                if (!current) return null;
                return <text {...fgProps(current.role)}>{current.text}</text>;
              })()}
            </>
          );
        },
      });

      const unregisterSidebar = ctx.ui.slot({
        append: "sidebar.content",
        render(input) {
          const model = () => {
            const current = status();
            return formatSidebarModel(
              current,
              activeAgentFor(input.sessionID),
              input.sessionID,
              computeLiveBilling(input.sessionID, current),
            );
          };
          return (
            <box flexDirection="column">
              {(() => {
                const view = model();
                if (!view.active) {
                  return (
                    <box flexDirection="row" gap={1} minWidth={0}>
                      <text {...fgProps("text")} flexShrink={0} wrapMode="none">
                        <b>{view.heading}</b>
                      </text>
                      <text {...fgProps("muted")} flexShrink={0} wrapMode="none">
                        {view.caption}
                      </text>
                    </box>
                  );
                }
                return (
                  <>
                    <box flexDirection="row" gap={1} minWidth={0}>
                      <text {...fgProps("text")} flexShrink={0} wrapMode="none">
                        <b>{view.heading}</b>
                      </text>
                      <text {...fgProps("muted")} flexShrink={0} wrapMode="none">
                        {view.caption}
                      </text>
                    </box>
                    <box flexDirection="row" gap={1} minWidth={0}>
                      <text {...fgProps(view.role)} flexShrink={0} wrapMode="none">
                        {view.glyph}
                      </text>
                      <text {...fgProps(view.role)} flexShrink={0} wrapMode="none">
                        {view.phaseLine}
                      </text>
                    </box>
                    <text {...fgProps("subtle")} wrapMode="none" truncate>
                      {`  ${view.plannerLine}`}
                    </text>
                    {view.executorLine ? (
                      <text {...fgProps("subtle")} wrapMode="none" truncate>
                        {`  ${view.executorLine}`}
                      </text>
                    ) : null}
                    {view.billingLine ? (
                      <text {...fgProps("subtle")} wrapMode="none" truncate>
                        {`  ${view.billingLine}`}
                      </text>
                    ) : null}
                    {view.anomaly ? (
                      <text {...fgProps(view.anomaly.role)} wrapMode="word">
                        {`  ${view.anomaly.text}`}
                      </text>
                    ) : null}
                    {view.detailLine ? (
                      <text {...fgProps("muted")} wrapMode="word">
                        {`  ${view.detailLine}`}
                      </text>
                    ) : null}
                  </>
                );
              })()}
            </box>
          );
        },
      });

      return () => {
        disposed = true;
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
        }
        unlistenRpc();
        unlisten();
        unregisterFooter();
        unregisterSidebar();
      };
    },
  });
}

export default createTuiPlugin();
