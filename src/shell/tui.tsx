/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import type { RGBA } from "@opentui/core";
import { createSignal } from "solid-js";
import { type Role, roleColor } from "../core/tui-theme.ts";
import {
  buildPresetDialogOptions,
  classifyTuiEvent,
  formatFooterBadge,
  formatSidebarModel,
  isStatusPayload,
  type PresetDialogChoice,
  sameStatus,
} from "../core/tui-view.ts";
import type { OrchestratorStatusPayload } from "../core/types.ts";
import { ORCHESTRATOR_RPC } from "./rpc.ts";

const STATUS_POLL_MS = 3_000;

export default Plugin.define({
  id: "orchestrator",
  setup(ctx) {
    if (process.env.ORCHESTRATOR_DISABLE === "1") return () => {};

    const rpc = ctx.client.rpc(ORCHESTRATOR_RPC);
    const rpcOptions = () => ({
      location: ctx.location ?? ctx.data.location.default(),
    });

    const [status, setStatus] = createSignal<OrchestratorStatusPayload | null>(null);
    let activeSessionID: string | undefined;

    function publish(next: OrchestratorStatusPayload | null): void {
      if (!sameStatus(status(), next)) {
        setStatus(next);
      }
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
          publish(raw);
          return raw;
        }
      } catch {
        // Server plugin may be disabled or reloading.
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

        const planner = await ctx.ui.dialog.prompt({
          title: "Orchestrator Planner",
          description: "Enter provider/model[#variant]",
          placeholder: current.planner,
          value: current.planner,
        });
        if (!planner?.trim()) return;

        const executor = await ctx.ui.dialog.prompt({
          title: "Orchestrator Executor",
          description: "Enter provider/model[#variant]",
          placeholder: current.executor,
          value: current.executor,
        });
        if (!executor?.trim()) return;

        const updated = await rpc.setRoles(
          { planner: planner.trim(), executor: executor.trim(), sessionID: sid },
          rpcOptions(),
        );
        if (isStatusPayload(updated)) publish(updated);
        ctx.ui.toast.show({
          variant: "success",
          title: "Orchestrator",
          message: `Updated roles: ${planner.trim()} -> ${executor.trim()}`,
        });
      } catch (cause) {
        showError(cause);
      }
    }

    const unlisten = ctx.data.listen((event) => {
      const action = classifyTuiEvent(event.details, currentSessionID());
      if (action.kind === "publish") {
        publish(action.status);
        return;
      }
      if (action.kind === "refresh") {
        void refresh();
      }
    });

    const unlistenRpc = rpc.events.on("changed", (event) => {
      const action = classifyTuiEvent(event, currentSessionID());
      if (action.kind === "publish") {
        publish(action.status);
      }
    });

    void refresh();
    const pollTimer = setInterval(() => {
      const sid = currentSessionID();
      if (sid !== activeSessionID || (sid && activeAgentFor(sid) === status()?.agent)) {
        void refresh(sid);
      }
    }, STATUS_POLL_MS);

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
        const badge = () => formatFooterBadge(status(), activeAgentFor(input.sessionID));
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
        const model = () => formatSidebarModel(status(), activeAgentFor(input.sessionID));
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
                  <text {...fgProps("subtle")} wrapMode="none" truncate>
                    {`  ${view.executorLine}`}
                  </text>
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
      clearInterval(pollTimer);
      unlistenRpc();
      unlisten();
      unregisterFooter();
      unregisterSidebar();
    };
  },
});
