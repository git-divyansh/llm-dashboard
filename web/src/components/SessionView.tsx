import { useEffect, useMemo, useState } from "react";
import type { SessionDetail } from "../types.ts";
import { fmtDateTime, fmtDuration, fmtNum, fmtPct, shortModel, weighted } from "../format.ts";
import { Findings } from "./Findings.tsx";
import { TokenBars } from "./TokenBars.tsx";
import { ContextChart } from "./ContextChart.tsx";
import { Timeline, type TimeRange } from "./Timeline.tsx";
import { TurnChart } from "./TurnChart.tsx";
import { Panel } from "../charts/kit.tsx";
import { copyText } from "../text.tsx";
import type { Term } from "../glossary.ts";
import { Termed, Tip } from "./Tip.tsx";
import { ActivityLine, LiveDot, describeActivity } from "./Live.tsx";

export function SessionView({ detail, stale }: { detail: SessionDetail; stale: boolean }) {
  const [highlight, setHighlight] = useState<{ key: string; refs: Set<string> } | null>(null);
  const [turn, setTurn] = useState<number | null>(null);
  useEffect(() => { setHighlight(null); setTurn(null); }, [detail.sessionId]);

  const select = (key: string, refs: string[]) => {
    setHighlight((h) => (h?.key === key ? null : { key, refs: new Set(refs.filter(Boolean)) }));
  };
  const turns = detail.turns ?? [];
  const range: TimeRange | null = useMemo(() => {
    if (turn == null || !turns[turn]) return null;
    const t = turns[turn];
    const next = turns[turn + 1];
    return { from: Date.parse(t.timestamp), to: next ? Date.parse(next.timestamp) : Infinity, label: `Prompt #${t.index + 1}` };
  }, [turn, turns]);

  return (
    <div className={`session${stale ? " is-stale" : ""}`}>
      <SessionHeader d={detail} />
      <section className="panel">
        <header className="panel-head">
          <div className="panel-titles">
            <h3 className="panel-q">What went wrong in this session?</h3>
            <p className="panel-take">{detail.findings.length ? `${detail.findings.length} finding${detail.findings.length > 1 ? "s" : ""}, highest impact first. Click one to highlight the events behind it.` : "No issues detected."}</p>
          </div>
        </header>
        {detail.findings.length > 0 && <Findings findings={detail.findings} activeKey={highlight?.key ?? null} onSelect={select} />}
      </section>
      <TurnChart turns={turns} selected={turn} onSelect={(i) => { setTurn(i); }} />
      <div className="panel-grid">
        <div className="span-2">
          <Panel question="Which subagents and tools used the tokens?" tip={["subagent", "attributed"]} takeaway={<TokenTake d={detail} />}>
            <TokenBars d={detail} activeKey={highlight?.key ?? null} onSelect={select} />
          </Panel>
        </div>
      </div>
      <Panel question="How fast did the context grow?" tip={["context", "compaction"]} collapse="s.context" takeaway={<ContextTake d={detail} />}>
        <ContextChart d={detail} />
      </Panel>
      <section className="panel">
        <header className="panel-head">
          <div className="panel-titles">
            <h3 className="panel-q">Timeline</h3>
            <p className="panel-take">Every LLM call and tool call, with subagents nested under the call that spawned them.{detail.isLive && " New events appear as they happen."}</p>
          </div>
          <div className="panel-tools">
            {range && <button className="chip" onClick={() => setTurn(null)} title="Clear prompt filter">{range.label} <span aria-hidden>×</span></button>}
            {highlight && <button className="chip" onClick={() => setHighlight(null)} title="Clear highlight">{highlight.refs.size} highlighted <span aria-hidden>×</span></button>}
          </div>
        </header>
        <Timeline d={detail} highlight={highlight?.refs ?? null} highlightKey={highlight?.key ?? null} range={range} live={detail.isLive} />
      </section>
    </div>
  );
}

/** Cross-check our token count against Claude Code's own cost-state record. */
function Reported({ d }: { d: SessionDetail }) {
  const r = d.reported!;
  const theirs = r.byModel.reduce((s, m) => s + m.input + m.output + m.cacheCreation, 0); // weighted; see ReportedCost.parsedInWindow
  // cost-state covers only the latest Claude Code process (a resume starts a new one), so compare within its window.
  const ours = r.parsedInWindow;
  const diff = theirs > 0 ? Math.abs(theirs - ours) / Math.max(theirs, ours) : null;
  // Claude Code also counts background requests (titles etc.) it never writes to the log: 0–13% under is normal on real data.
  const verdict = diff == null ? null : diff < 0.02 ? "tokens match" : ours < theirs && diff < 0.15 ? `log has ${fmtPct(diff)} fewer (unlogged background calls)` : `tokens differ ${fmtPct(diff)}`;
  return (
    <span className={`reported${diff != null && (ours > theirs ? diff >= 0.02 : diff >= 0.15) ? " is-off" : ""}`}>
      Claude Code: <b className="num">${r.totalCostUSD.toFixed(2)}</b>
      {verdict && <span className="dim"> · {verdict}</span>}
      <Tip term="reported" text={theirs > 0 ? <>Claude Code counted <b>{theirs.toLocaleString()}</b> weighted tokens (input + cache write + output) in its latest run; llm-dashboard counted <b>{ours.toLocaleString()}</b> from the log in the same window. Small gaps are background requests Claude Code doesn't log.</> : undefined} />
    </span>
  );
}

function TokenTake({ d }: { d: SessionDetail }) {
  const top = [...d.agents].sort((a, b) => b.totalTokens - a.totalTokens)[0];
  const tool = d.toolStats[0];
  const subTotal = d.agents.reduce((s, a) => s + a.totalTokens, 0);
  return (
    <>
      {d.agents.length > 0
        ? <>Subagents used <b className="num">{fmtPct(subTotal / Math.max(1, d.totalTokens))}</b> of tokens; the largest was <b>{top.agentType}</b> at <b className="num">{fmtNum(top.totalTokens)}</b>. </>
        : <>No subagents; everything ran in the main thread. </>}
      {tool && <><b className="mono">{tool.name}</b> added the most context ({fmtNum(tool.attributedTokens)} attributed over {tool.calls} calls).</>}
    </>
  );
}

function ContextTake({ d }: { d: SessionDetail }) {
  const main = d.llm.filter((c) => !c.agentId);
  if (main.length < 2) return <>Too few calls to show growth.</>;
  const first = main[0].contextTokens;
  const mins = (Date.parse(main[main.length - 1].timestamp) - Date.parse(main[0].timestamp)) / 60000;
  return (
    <>
      Context went from <b className="num">{fmtNum(first)}</b> to a peak of <b className="num">{fmtNum(d.peakContextTokens)}</b>
      {mins > 1 && <> over {fmtDuration(mins * 60000)}</>}.
      {d.compactions.length > 0 ? <> {d.compactions.length} compaction{d.compactions.length > 1 ? "s" : ""}.</> : d.peakContextTokens > 150_000 ? <> Close to the 200k limit; consider /compact or a fresh session.</> : null}
    </>
  );
}

function SessionHeader({ d }: { d: SessionDetail }) {
  const dur = d.startedAt && d.endedAt ? Date.parse(d.endedAt) - Date.parse(d.startedAt) : null;
  const total = d.totalTokens || 1;
  const parts = [
    { key: "s1", label: "Input", v: d.usage.input },
    { key: "s2", label: "Cache write", v: d.usage.cacheCreation },
    { key: "s3", label: "Output", v: d.usage.output },
    { key: "neutral", label: "Cache read", v: d.usage.cacheRead },
  ];
  const errors = useMemo(() => d.tools.filter((t) => t.isError).length, [d.tools]);
  const turns = d.turns ?? [];
  const corrections = turns.filter((t) => t.isCorrection).length;
  const hit = d.usage.cacheRead / Math.max(1, d.usage.cacheRead + d.usage.cacheCreation + d.usage.input);
  const w = weighted(d.usage);
  const [copied, setCopied] = useState(false);
  const copyId = () => {
    void copyText(d.sessionId).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1500); } });
  };
  const kpi = (label: string, tip?: Term | Term[]) => (tip ? <Termed term={tip}>{label}</Termed> : label);
  const live = d.isLive ? describeActivity(d.activity) : null;
  return (
    <section className="s-head">
      <div className="s-title-row">
        {live && (
          <span className={`live-badge tone-${live.tone}`} role="status">
            <LiveDot tone={live.tone} />LIVE
          </span>
        )}
        <h1 className="s-title" title={d.title}>{d.title || "(untitled session)"}</h1>
      </div>
      {live && (
        <div className="s-live">
          <ActivityLine a={d.activity} />
          {d.activity && <span className="dim num">this prompt {fmtNum(d.activity.turnTokens)} weighted · {d.activity.turnToolCalls} tool calls</span>}
        </div>
      )}
      <div className="s-meta">
        <span>{fmtDateTime(d.startedAt)}</span>
        <span className="mono">{d.cwd ?? d.projectDir}</span>
        {d.models.length > 0 && <span className="mono">{d.models.map(shortModel).join(", ")}</span>}
        {d.version && <span>v{d.version}</span>}
        <button className="mono id-btn" onClick={copyId} title="Copy session id (resume with claude --resume <id>)">{copied ? "Copied" : d.sessionId}</button>
        {d.reported && <Reported d={d} />}
      </div>
      <dl className="kpis kpis-session">
        <div className="kpi"><dt>{kpi("Weighted", "weighted")}</dt><dd>{fmtNum(w)}</dd></div>
        <div className="kpi"><dt>{kpi("Incl. cache reads", "total")}</dt><dd>{fmtNum(d.totalTokens)}</dd></div>
        <div className="kpi"><dt>{kpi("Prompts", ["turn", "correction"])}</dt><dd>{turns.length || "–"}{corrections > 0 && <small>{corrections} corr.</small>}</dd></div>
        <div className="kpi"><dt>{kpi("Per prompt", "perPrompt")}</dt><dd>{turns.length ? fmtNum(w / turns.length) : "–"}</dd></div>
        <div className="kpi"><dt>{kpi("LLM calls", "llmCall")}</dt><dd>{fmtNum(d.llmCalls)}</dd></div>
        <div className="kpi"><dt>{kpi("Tool calls", "toolCall")}</dt><dd>{fmtNum(d.toolCalls)}{errors > 0 && <small className="crit">{errors} err</small>}</dd></div>
        <div className="kpi"><dt>{kpi("Subagents", "subagent")}</dt><dd>{fmtNum(d.subagents)}</dd></div>
        <div className="kpi"><dt>{kpi("Peak context", ["peakContext", "compaction"])}</dt><dd>{fmtNum(d.peakContextTokens)}{d.compactions.length > 0 && <small>{d.compactions.length} compact.</small>}</dd></div>
        <div className="kpi"><dt>{kpi("Cache hit", "cacheHit")}</dt><dd>{fmtPct(hit)}</dd></div>
        <div className="kpi"><dt>Duration</dt><dd>{fmtDuration(dur)}</dd></div>
      </dl>
      <div className="compo">
        <div className="segbar thin" role="img" aria-label={parts.map((p) => `${p.label} ${fmtNum(p.v)}`).join(", ")}>
          {parts.map((p) => p.v > 0 && <span key={p.key} className={`seg ${p.key}`} style={{ flexGrow: p.v }} title={`${p.label}: ${p.v.toLocaleString()} (${fmtPct(p.v / total)})`} />)}
        </div>
        <div className="legend-row">
          {parts.map((p) => (
            <span key={p.key} className="legend-item">
              <i className={`key key-rect ${p.key}`} />{p.label} <b className="num">{fmtNum(p.v)}</b> <span className="dim num">{fmtPct(p.v / total)}</span>
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}
