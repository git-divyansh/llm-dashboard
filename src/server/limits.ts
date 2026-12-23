import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LimitsConfig, PlanLimits, TokenUsage, UsageStatus } from "../shared/types.ts";

export const DEFAULT_LIMITS: LimitsConfig = {
  sessionWindowTokens: null,
  sessionWindowHours: 5,
  weeklyTokens: null,
  weekStartsOn: 1,
};

export const COUNTING_RULE =
  "weighted tokens = input + cacheCreation + output (cache reads excluded); all projects and subagents. " +
  "Window = fixed block starting at the first message (floored to the hour), lasting sessionWindowHours; " +
  "a new block starts at the first message after the previous one ended. Week starts weekStartsOn 00:00 local time.";

export function weighted(u: TokenUsage): number {
  return u.input + u.cacheCreation + u.output;
}

/** Validate and merge a partial config. Throws Error with a user-facing message on bad input. */
export function mergeLimits(base: LimitsConfig, patch: unknown): LimitsConfig {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("body must be a JSON object");
  const p = patch as Record<string, unknown>;
  const out: LimitsConfig = { ...base };
  const nullablePositive = (k: "sessionWindowTokens" | "weeklyTokens") => {
    if (!(k in p)) return;
    const v = p[k];
    if (v === null) out[k] = null;
    else if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.round(v);
    else throw new Error(`${k} must be a positive number or null`);
  };
  nullablePositive("sessionWindowTokens");
  nullablePositive("weeklyTokens");
  if ("sessionWindowHours" in p) {
    const v = p.sessionWindowHours;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 24 * 7) throw new Error("sessionWindowHours must be a number in (0, 168]");
    out.sessionWindowHours = v;
  }
  if ("weekStartsOn" in p) {
    const v = p.weekStartsOn;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 6) throw new Error("weekStartsOn must be an integer 0..6");
    out.weekStartsOn = v;
  }
  return out;
}

export async function loadLimits(file: string): Promise<LimitsConfig> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    try { return mergeLimits(DEFAULT_LIMITS, raw); } catch { return { ...DEFAULT_LIMITS }; }
  } catch {
    return { ...DEFAULT_LIMITS };
  }
}

export async function saveLimits(file: string, cfg: LimitsConfig): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

const HOUR = 3_600_000;

/** Most recent `weekStartsOn` 00:00 local time at or before `now`. */
export function weekStart(now: Date, weekStartsOn: number): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const back = (d.getDay() - weekStartsOn + 7) % 7;
  d.setDate(d.getDate() - back);
  return d;
}

export interface UsagePoint { t: number; tokens: number }

// ---- Exact plan usage, captured from Claude Code's status line (`llm-dashboard statusline`) ----

/** File in the config dir (next to config.json) that `llm-dashboard statusline` writes. */
export const STATUSLINE_FILE = "statusline.json";
/** A capture older than this is flagged stale (Claude Code only re-runs the status line on activity). */
export const PLAN_STALE_MS = 10 * 60_000;

type Window = { usedPercentage: number; resetsAt: string };

function windowOf(v: unknown): Window | null {
  if (!v || typeof v !== "object") return null;
  const w = v as Record<string, unknown>;
  const pct = w.usedPercentage;
  const at = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : NaN;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || !Number.isFinite(at)) return null;
  return { usedPercentage: pct, resetsAt: new Date(at).toISOString() };
}

/** Validate a statusline.json snapshot into PlanLimits; null if it holds no plan data. Never throws. */
export function planFromSnapshot(raw: unknown, now: Date = new Date()): PlanLimits | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const captured = typeof o.planCapturedAt === "string" ? Date.parse(o.planCapturedAt) : NaN;
  if (!Number.isFinite(captured)) return null;
  const fiveHour = windowOf(o.fiveHour);
  const sevenDay = windowOf(o.sevenDay);
  if (!fiveHour && !sevenDay) return null;
  const t = now.getTime();
  const passed = (w: Window | null) => !!w && Date.parse(w.resetsAt) <= t;
  return {
    capturedAt: new Date(captured).toISOString(),
    fiveHour,
    sevenDay,
    stale: t - captured > PLAN_STALE_MS || passed(fiveHour) || passed(sevenDay),
  };
}

/** Read <configDir>/statusline.json. Missing or broken file -> null. */
export async function loadPlanLimits(file: string, now: Date = new Date()): Promise<PlanLimits | null> {
  try {
    return planFromSnapshot(JSON.parse(await readFile(file, "utf8")), now);
  } catch {
    return null;
  }
}

/** `plan`: exact plan usage from loadPlanLimits (null if never captured). */
export function computeUsage(points: UsagePoint[], config: LimitsConfig, now: Date = new Date(), plan: PlanLimits | null = null): UsageStatus {
  const sorted = points.filter((p) => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
  const len = config.sessionWindowHours * HOUR;
  const nowMs = now.getTime();

  // Fixed blocks: start = first message floored to the (UTC) hour, end = start + window.
  let blockStart = -Infinity, blockEnd = -Infinity, blockUsed = 0;
  for (const p of sorted) {
    if (p.t > nowMs) break;
    if (p.t >= blockEnd) {
      blockStart = Math.floor(p.t / HOUR) * HOUR;
      blockEnd = blockStart + len;
      blockUsed = 0;
    }
    blockUsed += p.tokens;
  }
  const active = blockEnd > nowMs;

  const ws = weekStart(now, config.weekStartsOn);
  const we = new Date(ws);
  we.setDate(we.getDate() + 7);
  let weekUsed = 0;
  for (const p of sorted) if (p.t >= ws.getTime() && p.t <= nowMs) weekUsed += p.tokens;

  return {
    config,
    windowUsed: active ? blockUsed : 0,
    windowStartedAt: active ? new Date(blockStart).toISOString() : null,
    windowResetsAt: active ? new Date(blockEnd).toISOString() : null,
    weekUsed,
    weekResetsAt: we.toISOString(),
    countingRule: COUNTING_RULE,
    plan,
  };
}
