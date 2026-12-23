import type { TokenUsage } from "./types.ts";

export function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "–";
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${trim(n / 1e3)}k`;
  if (a < 1e9) return `${trim(n / 1e6)}M`;
  return `${trim(n / 1e9)}B`;
}

function trim(v: number): string {
  const a = Math.abs(v);
  const s = a >= 100 ? v.toFixed(0) : v.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

export function fmtPct(frac: number): string {
  if (!Number.isFinite(frac)) return "–";
  const p = frac * 100;
  return p < 1 && p > 0 ? "<1%" : `${Math.round(p)}%`;
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "–";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "–";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "–";
  const d = (now - t) / 1000;
  const fut = d < 0;
  const a = Math.abs(d);
  let s: string;
  if (a < 45) s = "just now";
  else if (a < 3600) s = `${Math.round(a / 60)}m`;
  else if (a < 86400) s = `${Math.round(a / 3600)}h`;
  else if (a < 86400 * 30) s = `${Math.round(a / 86400)}d`;
  else return new Date(t).toLocaleDateString();
  if (s === "just now") return s;
  return fut ? `in ${s}` : `${s} ago`;
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function usageTotal(u: TokenUsage): number {
  return u.input + u.cacheCreation + u.cacheRead + u.output;
}

/** "claude-opus-5-5-20260101" -> "opus" */
export function modelFamily(m: string): string {
  const x = /(opus|sonnet|haiku|fable)/i.exec(m);
  return x ? x[1].toLowerCase() : shortModel(m);
}

export function shortModel(m: string): string {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/** Make a readable label for a ~/.claude/projects folder name. */
export function projectLabel(projectDir: string, cwd: string | null): string {
  if (cwd) {
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    return parts.slice(-2).join("/") || cwd;
  }
  const parts = projectDir.split("-").filter(Boolean);
  return parts.slice(-2).join("-") || projectDir;
}

export function fmtDay(dateOrIso: string): string {
  // "2026-12-14" (local date) or full ISO
  const d = /^\d{4}-\d{2}-\d{2}$/.test(dateOrIso) ? new Date(`${dateOrIso}T00:00:00`) : new Date(dateOrIso);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function fmtWeekday(dateOrIso: string): string {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(dateOrIso) ? new Date(`${dateOrIso}T00:00:00`) : new Date(dateOrIso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString([], { weekday: "short" });
}

/** Percentage with one decimal under 10%. */
export function fmtPct1(frac: number): string {
  if (!Number.isFinite(frac)) return "–";
  const p = frac * 100;
  if (p > 0 && p < 10) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

export function shortId(id: string): string {
  return id.length > 10 ? id.slice(0, 8) : id;
}

export function weighted(u: TokenUsage): number {
  return u.input + u.cacheCreation + u.output;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** Stopwatch format: 0:42, 12:05, 1:02:03. */
export function fmtClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
