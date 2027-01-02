import { isRecord, sameModelRef } from "./config.ts";
import type { ModelRef } from "./types.ts";

export const CACHE_BUST_HIT_PCT = 60;
export const CACHE_WRITE_SPIKE_USD = 0.1;
export const CACHE_WRITE_SPIKE_RATIO = 0.5;
export const CACHE_WRITE_BUST_TOKENS = 5000;

export type RoleMatch = "planner" | "executor" | "other";

export function asNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function parseModelObj(raw: unknown): ModelRef | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.providerID !== "string" || typeof raw.id !== "string") return undefined;
  if (!raw.providerID || !raw.id) return undefined;
  const out: ModelRef = { providerID: raw.providerID, id: raw.id };
  if (typeof raw.variant === "string" && raw.variant.length > 0) {
    out.variant = raw.variant;
  }
  return out;
}

export function computeCacheHitPct(
  cacheRead: number,
  input: number,
  cacheWrite: number,
  decimals = 0,
): number | null {
  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return null;
  const factor = 10 ** Math.max(0, Math.floor(decimals));
  return Math.round((cacheRead / denom) * 100 * factor) / factor;
}

export function matchRoleModel(
  model: ModelRef | null | undefined,
  planner: ModelRef | null,
  executor: ModelRef | null,
): RoleMatch {
  if (!model) return "other";
  if (planner && sameModelRef(model, planner)) return "planner";
  if (executor && sameModelRef(model, executor)) return "executor";
  const sameBase = (a: ModelRef, b: ModelRef) => a.providerID === b.providerID && a.id === b.id;
  const sharesBase = planner !== null && executor !== null && sameBase(planner, executor);
  if (!sharesBase) {
    if (planner && sameBase(model, planner)) return "planner";
    if (executor && sameBase(model, executor)) return "executor";
  }
  return "other";
}
