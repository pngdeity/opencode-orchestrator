import { formatUsd } from "./billing.ts";
import { formatModelRef, isRecord, parseModelRef } from "./config.ts";
import {
  asNonNegNumber,
  CACHE_BUST_HIT_PCT,
  CACHE_WRITE_BUST_TOKENS,
  computeCacheHitPct,
  matchRoleModel,
  parseModelObj,
} from "./telemetry.ts";

export type ScorecardSessionRow = {
  id: string;
  parentID: string | null;
  title?: string;
  agent?: string;
  model?: string;
  cost: number;
  timeCreated: number;
  timeUpdated: number;
  timeIdle?: number;
};

export type ScorecardMessageRow = {
  id: string;
  seq: number;
  type: string;
  timeCreated: number;
  timeUpdated: number;
  data: unknown;
};

export type ScorecardPartRow = {
  messageID: string;
  ordinal: number;
  type: string;
  timeCreated: number;
  timeUpdated: number;
  data: unknown;
};

export type ScorecardSubagentRow = {
  id: string;
  parentID: string;
  agent?: string;
  cost: number;
};

export type ScorecardCacheBust = {
  seq: number;
  model: string;
  hitPct: number;
  cacheWrite: number;
  cost: number;
  precedingTools: string[];
};

export type RoleScorecard = {
  steps: number;
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cacheHitPct: number | null;
  warmSteps: number;
  warmCacheHitPct: number | null;
};

export type SessionScorecard = {
  sessionID: string;
  title: string;
  label?: string;
  pass?: boolean;
  plannerRef?: string;
  executorRef?: string;
  totalSteps: number;
  cost: number;
  subagentCount: number;
  subagentCost: number;
  combinedCost: number;
  wallMs: number;
  activeMs: number;
  waitMs: number;
  overallCacheHitPct: number | null;
  warmCacheHitPct: number | null;
  roles: {
    planner: RoleScorecard;
    executor: RoleScorecard;
    other: RoleScorecard;
  };
  models: Record<string, RoleScorecard>;
  exitPlanModeCount: number;
  requestPlanReviewCount: number;
  modelSwitchCount: number;
  autoEscalationCount: number;
  cacheBusts: ScorecardCacheBust[];
};

type RoleAccumulator = {
  steps: number;
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  warmSteps: number;
  warmInput: number;
  warmCacheRead: number;
  warmCacheWrite: number;
};

function newAcc(): RoleAccumulator {
  return {
    steps: 0,
    cost: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    warmSteps: 0,
    warmInput: 0,
    warmCacheRead: 0,
    warmCacheWrite: 0,
  };
}

function finalizeAcc(acc: RoleAccumulator): RoleScorecard {
  return {
    steps: acc.steps,
    cost: acc.cost,
    input: acc.input,
    output: acc.output,
    reasoning: acc.reasoning,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    cacheHitPct: computeCacheHitPct(acc.cacheRead, acc.input, acc.cacheWrite, 1),
    warmSteps: acc.warmSteps,
    warmCacheHitPct: computeCacheHitPct(acc.warmCacheRead, acc.warmInput, acc.warmCacheWrite, 1),
  };
}

function addToAcc(
  acc: RoleAccumulator,
  cost: number,
  input: number,
  output: number,
  reasoning: number,
  cacheRead: number,
  cacheWrite: number,
  isWarm: boolean,
): void {
  acc.steps += 1;
  acc.cost += cost;
  acc.input += input;
  acc.output += output;
  acc.reasoning += reasoning;
  acc.cacheRead += cacheRead;
  acc.cacheWrite += cacheWrite;
  if (isWarm) {
    acc.warmSteps += 1;
    acc.warmInput += input;
    acc.warmCacheRead += cacheRead;
    acc.warmCacheWrite += cacheWrite;
  }
}

function extractPartText(partData: Record<string, unknown>): string {
  const state = isRecord(partData.state) ? partData.state : undefined;
  const content = state?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (isRecord(item) && typeof item.text === "string") texts.push(item.text);
    }
    return texts.join("\n");
  }
  return "";
}

export type BuildScorecardInput = {
  session: ScorecardSessionRow;
  messages: readonly ScorecardMessageRow[];
  parts: readonly ScorecardPartRow[];
  subagents: readonly ScorecardSubagentRow[];
  plannerRef?: string;
  executorRef?: string;
  label?: string;
  pass?: boolean;
};

export function buildSessionScorecard(input: BuildScorecardInput): SessionScorecard {
  const planner = input.plannerRef ? parseModelRef(input.plannerRef) : null;
  const executor = input.executorRef ? parseModelRef(input.executorRef) : null;

  const toolsByMessage = new Map<string, string[]>();
  let exitPlanModeCount = 0;
  let requestPlanReviewCount = 0;
  let autoEscalationCount = 0;

  const sortedParts = [...input.parts].sort((a, b) => a.ordinal - b.ordinal);
  for (const part of sortedParts) {
    if (part.type !== "tool" || !isRecord(part.data)) continue;
    const name = typeof part.data.name === "string" ? part.data.name : "";
    if (!name) continue;
    const list = toolsByMessage.get(part.messageID) ?? [];
    list.push(name);
    toolsByMessage.set(part.messageID, list);
    if (name === "exit_plan_mode") exitPlanModeCount += 1;
    if (name === "request_plan_review") requestPlanReviewCount += 1;
    if (extractPartText(part.data).includes("[plan review] Automatic escalation")) {
      autoEscalationCount += 1;
    }
  }

  const plannerAcc = newAcc();
  const executorAcc = newAcc();
  const otherAcc = newAcc();
  const allAcc = newAcc();
  const modelAccs = new Map<string, RoleAccumulator>();
  const cacheBusts: ScorecardCacheBust[] = [];

  const sortedMsgs = [...input.messages].sort((a, b) => a.seq - b.seq);
  let prevModelKey: string | null = null;
  let prevMessageID: string | null = null;
  let modelSwitchCount = 0;
  let activeMs = 0;
  let stepCostSum = 0;

  for (const msg of sortedMsgs) {
    if (msg.type === "model-switched") {
      modelSwitchCount += 1;
      continue;
    }
    if (msg.type !== "assistant" || !isRecord(msg.data)) continue;

    const modelRef = parseModelObj(msg.data.model) ?? null;
    const modelKey = modelRef ? formatModelRef(modelRef) : "unknown";
    const isWarm = prevModelKey !== null && prevModelKey === modelKey;

    const cost = asNonNegNumber(msg.data.cost);
    stepCostSum += cost;
    const tokens = isRecord(msg.data.tokens) ? msg.data.tokens : {};
    const cache = isRecord(tokens.cache) ? tokens.cache : {};
    const inputTokens = asNonNegNumber(tokens.input);
    const outputTokens = asNonNegNumber(tokens.output);
    const reasoningTokens = asNonNegNumber(tokens.reasoning);
    const cacheRead = asNonNegNumber(cache.read);
    const cacheWrite = asNonNegNumber(cache.write);

    const time = isRecord(msg.data.time) ? msg.data.time : {};
    const tStart =
      typeof time.created === "number" && Number.isFinite(time.created)
        ? time.created
        : msg.timeCreated;
    const tEnd =
      typeof time.completed === "number" && Number.isFinite(time.completed)
        ? time.completed
        : msg.timeUpdated;
    if (tEnd >= tStart) activeMs += tEnd - tStart;

    addToAcc(
      allAcc,
      cost,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheRead,
      cacheWrite,
      isWarm,
    );

    const role = matchRoleModel(modelRef, planner, executor);
    const roleAcc = role === "planner" ? plannerAcc : role === "executor" ? executorAcc : otherAcc;
    addToAcc(
      roleAcc,
      cost,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheRead,
      cacheWrite,
      isWarm,
    );

    const mAcc = modelAccs.get(modelKey) ?? newAcc();
    addToAcc(mAcc, cost, inputTokens, outputTokens, reasoningTokens, cacheRead, cacheWrite, isWarm);
    modelAccs.set(modelKey, mAcc);

    if (isWarm) {
      const hitPct = computeCacheHitPct(cacheRead, inputTokens, cacheWrite, 1);
      if (
        hitPct !== null &&
        (hitPct < CACHE_BUST_HIT_PCT || cacheWrite >= CACHE_WRITE_BUST_TOKENS)
      ) {
        cacheBusts.push({
          seq: msg.seq,
          model: modelKey,
          hitPct,
          cacheWrite,
          cost,
          precedingTools: prevMessageID ? [...(toolsByMessage.get(prevMessageID) ?? [])] : [],
        });
      }
    }

    prevModelKey = modelKey;
    prevMessageID = msg.id;
  }

  const endTime =
    input.session.timeIdle !== undefined && input.session.timeIdle >= input.session.timeCreated
      ? input.session.timeIdle
      : input.session.timeUpdated;
  const wallMs = Math.max(0, endTime - input.session.timeCreated);
  const waitMs = Math.max(0, wallMs - activeMs);
  const subagentCost = input.subagents.reduce((sum, s) => sum + asNonNegNumber(s.cost), 0);
  const cost = input.session.cost > 0 ? input.session.cost : stepCostSum;

  const models: Record<string, RoleScorecard> = {};
  for (const [k, v] of modelAccs.entries()) {
    models[k] = finalizeAcc(v);
  }

  const card: SessionScorecard = {
    sessionID: input.session.id,
    title: input.session.title ?? "",
    totalSteps: allAcc.steps,
    cost,
    subagentCount: input.subagents.length,
    subagentCost,
    combinedCost: cost + subagentCost,
    wallMs,
    activeMs,
    waitMs,
    overallCacheHitPct: computeCacheHitPct(allAcc.cacheRead, allAcc.input, allAcc.cacheWrite, 1),
    warmCacheHitPct: computeCacheHitPct(
      allAcc.warmCacheRead,
      allAcc.warmInput,
      allAcc.warmCacheWrite,
      1,
    ),
    roles: {
      planner: finalizeAcc(plannerAcc),
      executor: finalizeAcc(executorAcc),
      other: finalizeAcc(otherAcc),
    },
    models,
    exitPlanModeCount,
    requestPlanReviewCount,
    modelSwitchCount,
    autoEscalationCount,
    cacheBusts,
  };
  if (input.label !== undefined) card.label = input.label;
  if (input.pass !== undefined) card.pass = input.pass;
  if (input.plannerRef !== undefined) card.plannerRef = input.plannerRef;
  if (input.executorRef !== undefined) card.executorRef = input.executorRef;
  return card;
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(1)}%`;
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatScorecardMarkdown(card: SessionScorecard): string {
  const lines = [
    `### Scorecard: ${card.label ? `${card.label} (${card.sessionID})` : card.sessionID}`,
    `- Cost: ${formatUsd(card.cost)} (subagents: ${card.subagentCount} / ${formatUsd(card.subagentCost)}, combined: ${formatUsd(card.combinedCost)})`,
    `- Steps: ${card.totalSteps} (planner: ${card.roles.planner.steps} / ${formatUsd(card.roles.planner.cost)}, executor: ${card.roles.executor.steps} / ${formatUsd(card.roles.executor.cost)}, other: ${card.roles.other.steps} / ${formatUsd(card.roles.other.cost)})`,
    `- Cache hit: ${fmtPct(card.overallCacheHitPct)} overall, ${fmtPct(card.warmCacheHitPct)} warm`,
    `- Timing: wall ${fmtSec(card.wallMs)}, active LLM ${fmtSec(card.activeMs)}, wait ${fmtSec(card.waitMs)}`,
    `- Transitions: exit_plan_mode=${card.exitPlanModeCount}, request_plan_review=${card.requestPlanReviewCount}, model-switched=${card.modelSwitchCount}, auto-escalations=${card.autoEscalationCount}`,
  ];
  if (card.cacheBusts.length > 0) {
    lines.push(`- Cache busts (${card.cacheBusts.length}):`);
    for (const bust of card.cacheBusts) {
      const tools = bust.precedingTools.length > 0 ? bust.precedingTools.join(", ") : "none";
      lines.push(
        `  - seq ${bust.seq} (${bust.model}): hit=${bust.hitPct.toFixed(1)}%, cw=${bust.cacheWrite}, cost=${formatUsd(bust.cost)}, prev=[${tools}]`,
      );
    }
  } else {
    lines.push("- Cache busts: 0");
  }
  return lines.join("\n");
}

export function formatComparisonTable(cards: readonly SessionScorecard[]): string {
  const header = [
    "| Run | Steps (P/E) | Cost | Total w/ Sub | Cache % | Warm % | Busts | Handoffs | Wall | Pass |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const rows = cards.map((card) => {
    const run = card.label ?? card.sessionID;
    const steps = `${card.roles.planner.steps}/${card.roles.executor.steps}`;
    const pass = card.pass === undefined ? "-" : card.pass ? "PASS" : "FAIL";
    return `| ${run} | ${steps} | ${formatUsd(card.cost)} | ${formatUsd(card.combinedCost)} | ${fmtPct(card.overallCacheHitPct)} | ${fmtPct(card.warmCacheHitPct)} | ${card.cacheBusts.length} | ${card.exitPlanModeCount} | ${fmtSec(card.wallMs)} | ${pass} |`;
  });
  return [...header, ...rows].join("\n");
}
