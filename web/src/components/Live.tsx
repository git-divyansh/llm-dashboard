// Live session UI: "Live now" strip, one-line activity, ticking elapsed timer.
import type { LiveActivity, Project, SessionSummary } from "../types.ts";
import { fmtClock, fmtNum } from "../format.ts";
import { useCountUp, useTick } from "../hooks.ts";
import { Tip } from "./Tip.tsx";

export interface ActivityView {
  state: string;          // "Thinking", "Running Bash", "Subagent: Explore", "Waiting for you"
  detail: string | null;  // command / path / description
  tone: "busy" | "wait" | "idle";
}

export function describeActivity(a: LiveActivity | null | undefined): ActivityView {
  if (!a) return { state: "Active", detail: null, tone: "busy" };
  switch (a.state) {
    case "thinking":
      return { state: "Thinking", detail: null, tone: "busy" };
    case "tool":
      return { state: `Running ${a.label ?? "tool"}`, detail: a.detail, tone: "busy" };
    case "subagent":
      return { state: `Subagent: ${a.label ?? "agent"}`, detail: a.detail, tone: "busy" };
    case "waiting-user":
      return { state: "Waiting for you", detail: null, tone: "wait" };
    default:
      return { state: "Idle", detail: null, tone: "idle" };
  }
}

/** Time since `since`, re-rendered every second. */
export function Elapsed({ since, className }: { since: string | null | undefined; className?: string }) {
  useTick(1000);
  const t = since ? Date.parse(since) : NaN;
  if (Number.isNaN(t)) return null;
  return <span className={`num elapsed${className ? ` ${className}` : ""}`} title={`since ${new Date(t).toLocaleTimeString()}`}>{fmtClock(Date.now() - t)}</span>;
}

/** "Running Bash: `npm test` · 0:42" */
export function ActivityLine({ a, withTimer = true }: { a: LiveActivity | null | undefined; withTimer?: boolean }) {
  const v = describeActivity(a);
  return (
    <span className={`act act-${v.tone}`}>
      <span className="act-state">{v.state}</span>
      {v.detail && <>: <code className="act-detail">{v.detail}</code></>}
      {withTimer && a?.since && <> <Elapsed since={a.since} className="act-time" /></>}
    </span>
  );
}

export function LiveDot({ tone = "busy" }: { tone?: ActivityView["tone"] }) {
  return <span className={`live-dot live-dot-${tone}`} aria-hidden />;
}

function Counter({ value, fmt = fmtNum }: { value: number; fmt?: (n: number) => string }) {
  const v = useCountUp(value);
  return <>{fmt(Math.round(v))}</>;
}

interface StripProps {
  sessions: SessionSummary[];
  projects: Project[] | null;
  currentId: string | null;
  onOpen: (id: string) => void;
}

/** Shown at the top of Overview and Session when any session is live. */
export function LiveStrip({ sessions, projects, currentId, onOpen }: StripProps) {
  if (!sessions.length) return null;
  const nameOf = (dir: string) => projects?.find((p) => p.projectDirs.includes(dir) || p.projectDir === dir)?.name ?? dir;
  return (
    <section className="live-strip" aria-label="Live sessions">
      <header className="live-strip-head">
        <LiveDot />
        <span className="live-strip-label">Live now</span>
        <span className="dim">{sessions.length === 1 ? "1 session" : `${sessions.length} sessions`}</span>
        <Tip term="live" />
      </header>
      <ul className="live-list">
        {sessions.map((s) => {
          const a = s.activity;
          const v = describeActivity(a);
          const viewing = s.sessionId === currentId;
          return (
            <li key={s.sessionId}>
              <button type="button" className={`live-row tone-${v.tone}${viewing ? " is-viewing" : ""}`} onClick={() => onOpen(s.sessionId)}
                aria-current={viewing ? "page" : undefined} title={viewing ? "You are viewing this session" : "Open this session"}>
                <span className="live-who">
                  <span className="live-proj">{nameOf(s.projectDir)}</span>
                  <span className="live-title">{s.title || "(untitled)"}</span>
                </span>
                <span className="live-what">
                  <LiveDot tone={v.tone} />
                  <ActivityLine a={a} withTimer={false} />
                </span>
                <span className="live-stat">
                  <span className="live-stat-label">in state</span>
                  <Elapsed since={a?.since ?? s.endedAt} className="live-stat-val" />
                </span>
                <span className="live-stat">
                  <span className="live-stat-label">this prompt</span>
                  <span className="live-stat-val num">{a ? <Counter value={a.turnTokens} /> : "–"}</span>
                </span>
                <span className="live-stat">
                  <span className="live-stat-label">tool calls</span>
                  <span className="live-stat-val num">{a ? <Counter value={a.turnToolCalls} fmt={(n) => String(n)} /> : "–"}</span>
                </span>
                {a && a.runningTools.length > 0 && (
                  <span className="live-tools">
                    <span className="live-stat-label">running</span>
                    {a.runningTools.slice(0, 4).map((t) => (
                      <span key={t.id} className="live-tool">
                        <span className="tool-name">{t.name}</span>
                        {t.inputSummary && <span className="live-tool-in">{t.inputSummary}</span>}
                        <Elapsed since={t.since} className="dim" />
                      </span>
                    ))}
                    {a.runningTools.length > 4 && <span className="dim">+{a.runningTools.length - 4} more</span>}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
