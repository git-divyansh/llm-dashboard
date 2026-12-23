// Small numeric helpers shared by insights and recommendations.
import type { TokenUsage } from "../shared/types.ts";

/** input + cacheCreation + output (cache reads excluded: they're cheap). */
export const weightedOf = (u: TokenUsage) => u.input + u.cacheCreation + u.output;
export const totalOf = (u: TokenUsage) => u.input + u.cacheCreation + u.cacheRead + u.output;

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Nearest-rank quantile. */
export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}
