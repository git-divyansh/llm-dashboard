import { useState } from "react";
import type { LimitsConfig, UsageStatus } from "../types.ts";
import { putLimits } from "../api.ts";
import { fmtDateTime, fmtNum, fmtPct, fmtRelative } from "../format.ts";
import { useTick } from "../hooks.ts";
import type { Term } from "../glossary.ts";
import { Tip } from "./Tip.tsx";

interface Props {
  usage: UsageStatus | null;
  error: string | null;
  onUsage: (u: UsageStatus) => void;
}

export function UsageMeter({ usage, error, onUsage }: Props) {
  useTick(30_000);
  const [open, setOpen] = useState(false);
  if (!usage) {
    return <div className="usage usage-empty">{error ? <span className="err-text">Usage unavailable: {error}</span> : "Loading usage…"}</div>;
  }
  const c = usage.config;
  const plan = usage.plan && !usage.plan.stale && (usage.plan.fiveHour || usage.plan.sevenDay) ? usage.plan : null;
  const staleNote = usage.plan?.stale ? <> Plan data last captured {fmtRelative(usage.plan.capturedAt)}, so it is out of date; showing the estimate instead.</> : null;
  return (
    <div className="usage">
      {plan ? (
        <>
          {plan.fiveHour && <PlanMeter label="5h window" term="window5h" pct={plan.fiveHour.usedPercentage} reset={plan.fiveHour.resetsAt} />}
          {plan.sevenDay && <PlanMeter label="Week" term="weekly" pct={plan.sevenDay.usedPercentage} reset={plan.sevenDay.resetsAt} />}
          <span className="usage-src">
            <span className="usage-src-tag">plan</span>
            <span className="dim">from Claude Code</span>
            <Tip term="planVsEstimate" text={<>Captured {fmtRelative(plan.capturedAt)} from Claude Code&apos;s status line. Token estimate for comparison: {fmtNum(usage.windowUsed)} in the window, {fmtNum(usage.weekUsed)} this week ({usage.countingRule}).</>} />
          </span>
        </>
      ) : (
        <>
          <Meter
            label={`${c.sessionWindowHours}h window`}
            term="window5h"
            used={usage.windowUsed}
            limit={c.sessionWindowTokens}
            reset={usage.windowResetsAt}
            resetHint={usage.windowStartedAt ? `started ${fmtDateTime(usage.windowStartedAt)}` : "no activity in window"}
          />
          <Meter label="Week" term="weekly" used={usage.weekUsed} limit={c.weeklyTokens} reset={usage.weekResetsAt} resetHint={null} />
          <span className="usage-src">
            <span className="usage-src-tag is-est">estimate</span>
            <Tip term={["planVsEstimate", "weighted"]} title="Get exact plan %"
              text={<>Run <code>llm-dashboard setup-statusline</code> once. Claude Code then hands its exact plan usage to llm-dashboard on every status line refresh. Counting rule here: {usage.countingRule}.{staleNote}</>} />
          </span>
        </>
      )}
      <div className="usage-actions">
        <button className="btn btn-small" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {c.sessionWindowTokens == null && c.weeklyTokens == null ? "Set limits" : "Limits"}
        </button>
        {open && <LimitsForm config={c} onClose={() => setOpen(false)} onSaved={(u) => { onUsage(u); setOpen(false); }} />}
      </div>
    </div>
  );
}

function PlanMeter({ label, term, pct, reset }: { label: string; term: Term; pct: number; reset: string }) {
  const frac = Math.max(0, pct) / 100;
  const level = frac >= 0.9 ? "high" : frac >= 0.7 ? "warn" : "ok";
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">{label}<Tip term={term} /></span>
        <span className={`meter-val num meter-pct lvl-${level}`}>{pct.toFixed(pct < 10 ? 1 : 0)}%</span>
      </div>
      <div className="meter-track" role="meter" aria-label={`${label}, plan usage`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <div className={`meter-fill lvl-${level}`} style={{ width: `${Math.min(100, frac * 100)}%` }} />
      </div>
      <div className="meter-foot"><span title={new Date(reset).toLocaleString()}>resets {fmtRelative(reset)}</span></div>
    </div>
  );
}

function Meter(props: { label: string; term?: Term; used: number; limit: number | null; reset: string | null; resetHint: string | null }) {
  const { label, term, used, limit, reset, resetHint } = props;
  const frac = limit ? used / limit : 0;
  const level = frac >= 0.9 ? "high" : frac >= 0.7 ? "warn" : "ok";
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">{label}{term && <Tip term={term} />}</span>
        <span className="meter-val num">
          {fmtNum(used)}
          {limit ? <> / {fmtNum(limit)} <span className={`meter-pct lvl-${level}`}>{fmtPct(frac)}</span></> : " used"}
        </span>
      </div>
      {limit ? (
        <div className="meter-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used}>
          <div className={`meter-fill lvl-${level}`} style={{ width: `${Math.min(100, frac * 100)}%` }} />
        </div>
      ) : (
        <div className="meter-track meter-track-none" />
      )}
      <div className="meter-foot">
        {reset ? <span title={new Date(reset).toLocaleString()}>resets {fmtRelative(reset)}</span> : <span>{resetHint ?? ""}</span>}
      </div>
    </div>
  );
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function LimitsForm({ config, onClose, onSaved }: { config: LimitsConfig; onClose: () => void; onSaved: (u: UsageStatus) => void }) {
  const [win, setWin] = useState(config.sessionWindowTokens?.toString() ?? "");
  const [hours, setHours] = useState(String(config.sessionWindowHours));
  const [week, setWeek] = useState(config.weeklyTokens?.toString() ?? "");
  const [day, setDay] = useState(config.weekStartsOn);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const parse = (s: string): number | null => {
    const t = s.trim().toLowerCase().replace(/[, _]/g, "");
    if (!t) return null;
    const m = /^(\d+(?:\.\d+)?)([kmb]?)$/.exec(t);
    if (!m) return NaN;
    const mult = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9 : 1;
    return Math.round(parseFloat(m[1]) * mult);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const w = parse(win);
    const wk = parse(week);
    const h = Number(hours);
    if (Number.isNaN(w) || Number.isNaN(wk)) return setErr("Use a number like 2500000 or 2.5M.");
    if (!(h > 0 && h <= 168)) return setErr("Window hours must be between 1 and 168.");
    setBusy(true);
    setErr(null);
    try {
      onSaved(await putLimits({ sessionWindowTokens: w, sessionWindowHours: h, weeklyTokens: wk, weekStartsOn: day }));
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="popover" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="popover-title">Token limits</div>
      <p className="popover-note">Claude plan limits aren't in local logs. Enter your own (blank = none). Accepts 2.5M / 800k.</p>
      <label className="field"><span className="field-label">Tokens per window</span>
        <input autoFocus value={win} onChange={(e) => setWin(e.target.value)} placeholder="e.g. 2.5M" /></label>
      <label className="field"><span className="field-label">Window length (hours)</span>
        <input type="number" min={1} max={168} value={hours} onChange={(e) => setHours(e.target.value)} /></label>
      <label className="field"><span className="field-label">Tokens per week</span>
        <input value={week} onChange={(e) => setWeek(e.target.value)} placeholder="e.g. 40M" /></label>
      <label className="field"><span className="field-label">Week starts on</span>
        <select value={day} onChange={(e) => setDay(Number(e.target.value))}>
          {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
        </select></label>
      {err && <div className="err-text">{err}</div>}
      <div className="popover-actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}
