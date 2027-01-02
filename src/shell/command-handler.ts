import type { Plugin } from "@opencode/plugin";
import {
  computeSessionBilling,
  extractBillingMessages,
  extractModelPricing,
  formatCostReport,
  sumDescendantSessionCosts,
} from "../core/billing.ts";
import { extractPromptText, parseCommandArgs } from "../core/commands.ts";
import { DEFAULT_PRESET, isRecord } from "../core/config.ts";
import type { SessionRuntime } from "./session-runtime.ts";

export function createOrchestratorCommandHandler(ctx: Plugin.Context, runtime: SessionRuntime) {
  return async (input: { sessionID: string; prompt?: unknown }): Promise<void> => {
    await runtime.refreshConfig();
    const sid = input.sessionID;
    const parsed = parseCommandArgs(extractPromptText(input.prompt));
    const config = runtime.getConfig();
    try {
      switch (parsed.kind) {
        case "status": {
          const state = await runtime.getState(sid);
          await runtime.sendNotice(
            sid,
            await runtime.formatStatusWithWarnings(runtime.statusFor(sid, state)),
          );
          return;
        }
        case "cost": {
          const state = await runtime.getState(sid);
          const status = runtime.statusFor(sid, state);
          const messagesRaw =
            typeof ctx.session.context === "function"
              ? await ctx.session.context({ sessionID: sid as never }).catch(() => [])
              : [];
          const listRaw =
            typeof ctx.session.list === "function" ? await ctx.session.list().catch(() => []) : [];
          const sessionsArr = Array.isArray(listRaw)
            ? listRaw
            : isRecord(listRaw) && Array.isArray(listRaw.data)
              ? listRaw.data
              : [];
          const modelsRaw =
            typeof ctx.model?.list === "function" ? await ctx.model.list().catch(() => []) : [];
          const sub = sumDescendantSessionCosts(sessionsArr, sid);
          const billing = computeSessionBilling({
            messages: extractBillingMessages(messagesRaw),
            plannerRef: status.planner,
            executorRef: status.executor,
            sameModel: status.sameModel,
            subagentCost: sub.cost,
            subagentCount: sub.count,
            pricing: extractModelPricing(modelsRaw),
            sessionCostWarnUsd: config.sessionCostWarnUsd,
          });
          await runtime.sendNotice(sid, formatCostReport(status, billing));
          return;
        }
        case "preset": {
          if (!parsed.name) {
            await runtime.sendNotice(
              sid,
              `Usage: /orchestrator preset <${Object.keys(config.presets).join("|")}> [--session]`,
            );
            return;
          }
          await runtime.sendNotice(
            sid,
            await runtime.formatStatusWithWarnings(
              await runtime.applyPreset(parsed.name, sid, parsed.scope),
            ),
          );
          return;
        }
        case "planner": {
          const ref = parsed.ref;
          if (!ref) return;
          await runtime.sendNotice(
            sid,
            await runtime.formatStatusWithWarnings(
              await runtime.applyRoles({
                planner: ref,
                sessionID: sid,
                ...(parsed.scope ? { scope: parsed.scope } : {}),
              }),
            ),
          );
          return;
        }
        case "executor": {
          const ref = parsed.ref;
          if (!ref) return;
          await runtime.sendNotice(
            sid,
            await runtime.formatStatusWithWarnings(
              await runtime.applyRoles({
                executor: ref,
                sessionID: sid,
                ...(parsed.scope ? { scope: parsed.scope } : {}),
              }),
            ),
          );
          return;
        }
        case "reset": {
          const status = await runtime.resetSession(sid, parsed.scope);
          const msg =
            parsed.scope === "session"
              ? `Cleared session overrides; using global preset "${status.preset || DEFAULT_PRESET}".`
              : `Reset orchestrator overrides to preset "${status.preset || DEFAULT_PRESET}".`;
          await runtime.sendNotice(sid, msg);
          return;
        }
        case "usage":
          await runtime.sendNotice(
            sid,
            "Usage: /orchestrator [status | cost | preset <name> [--session] | planner <ref> [--session] | executor <ref> [--session] | reset [--session]]",
          );
          return;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await runtime.sendNotice(sid, `orchestrator error: ${msg}`);
    }
  };
}
