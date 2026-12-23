import { useMemo, useState } from "react";
import type { LlmCall, SessionDetail } from "../types.ts";
import { fmtNum, fmtTime, shortModel } from "../format.ts";
import { useWidth } from "../hooks.ts";

const LIMIT = 200_000;
const H = 240;
const M = { l: 48, r: 14, t: 12, b: 26 };

interface Pt { x: number; y: number; c: LlmCall; t: number }

export function ContextChart({ d }: { d: SessionDetail }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [showSubs, setShowSubs] = useState(false);
  const [hover, setHover] = useState<Pt | null>(null);

  const main = useMemo(() => d.llm.filter((c) => c.agentId === null), [d.llm]);
  const subs = useMemo(() => {
    const m = new Map<string, LlmCall[]>();
    for (const c of d.llm) if (c.agentId !== null) {
      const arr = m.get(c.agentId) ?? [];
      arr.push(c);
      m.set(c.agentId, arr);
    }
    return m;
  }, [d.llm]);
  const agentType = useMemo(() => new Map(d.agents.map((a) => [a.agentId, a.agentType])), [d.agents]);

  const calls = showSubs ? d.llm : main;
  if (main.length === 0 && (!showSubs || calls.length === 0)) {
    return (
      <div>
        <Controls showSubs={showSubs} setShowSubs={setShowSubs} hasSubs={subs.size > 0} />
        <div className="muted-box">No main-thread LLM calls recorded.</div>
      </div>
    );
  }

  const ts = (c: LlmCall) => Date.parse(c.timestamp);
  const times = [...calls.map(ts), ...d.compactions.map((c) => Date.parse(c.timestamp))].filter((t) => !Number.isNaN(t));
  let t0 = Math.min(...times);
  let t1 = Math.max(...times);
  if (t1 - t0 < 1000) { t0 -= 30_000; t1 += 30_000; }
  const peak = Math.max(...calls.map((c) => c.contextTokens), ...d.compactions.map((c) => c.preTokens ?? 0));
  const yMax = niceMax(Math.max(peak, LIMIT) * 1.05);
  const w = Math.max(width, 320);
  const iw = w - M.l - M.r;
  const ih = H - M.t - M.b;
  const sx = (t: number) => M.l + ((t - t0) / (t1 - t0)) * iw;
  const sy = (v: number) => M.t + ih - (v / yMax) * ih;
  const toPts = (arr: LlmCall[]): Pt[] => arr.map((c) => ({ x: sx(ts(c)), y: sy(c.contextTokens), c, t: ts(c) })).filter((p) => !Number.isNaN(p.t));

  const mainPts = toPts(main);
  const subPts = showSubs ? [...subs.entries()].map(([id, arr]) => ({ id, pts: toPts(arr) })) : [];
  const allPts = [...mainPts, ...subPts.flatMap((s) => s.pts)];
  const step = niceStep(yMax / 4);
  const yTicks: number[] = [];
  for (let v = 0; v <= yMax + 1; v += step) yTicks.push(v);
  const xTicks = Array.from({ length: 5 }, (_, i) => t0 + ((t1 - t0) * i) / 4);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best: Pt | null = null;
    let bd = Infinity;
    for (const p of allPts) {
      const dd = (p.x - mx) ** 2 + ((p.y - my) * 0.25) ** 2;
      if (dd < bd) { bd = dd; best = p; }
    }
    setHover(best && bd < 60 ** 2 ? best : null);
  };

  const path = (pts: Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");

  return (
    <div>
      <Controls showSubs={showSubs} setShowSubs={setShowSubs} hasSubs={subs.size > 0} />
      <div className="chart-wrap" ref={ref}>
        {width > 0 && (
          <svg width={w} height={H} className="chart" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Context tokens per LLM call over time">
            {yTicks.map((v) => (
              <g key={v}>
                <line className="grid" x1={M.l} x2={w - M.r} y1={sy(v)} y2={sy(v)} />
                <text className="axis" x={M.l - 6} y={sy(v)} dy="0.32em" textAnchor="end">{fmtNum(v)}</text>
              </g>
            ))}
            {xTicks.map((t, i) => (
              <text key={i} className="axis" x={sx(t)} y={H - 8} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"}>{fmtTime(new Date(t).toISOString())}</text>
            ))}
            <line className="limit-line" x1={M.l} x2={w - M.r} y1={sy(LIMIT)} y2={sy(LIMIT)} />
            <text className="limit-label" x={w - M.r - 4} y={sy(LIMIT) - 4} textAnchor="end">200k context limit</text>
            {d.compactions.map((c, i) => {
              const x = sx(Date.parse(c.timestamp));
              return (
                <g key={i} className="compaction">
                  <line x1={x} x2={x} y1={M.t} y2={M.t + ih} />
                  <path d={`M${x - 4},${M.t} L${x + 4},${M.t} L${x},${M.t + 6} Z`} />
                  <title>{`Compaction at ${fmtTime(c.timestamp)}${c.preTokens != null ? ` (pre ${fmtNum(c.preTokens)})` : ""}`}</title>
                </g>
              );
            })}
            {subPts.map((s) => <path key={s.id} className="line-sub" d={path(s.pts)} />)}
            <path className="line-main" d={path(mainPts)} />
            {mainPts.length <= 400 && mainPts.map((p) => <circle key={p.c.id} className="dot-main" cx={p.x} cy={p.y} r={2} />)}
            {hover && (
              <g pointerEvents="none">
                <line className="hover-line" x1={hover.x} x2={hover.x} y1={M.t} y2={M.t + ih} />
                <circle className={hover.c.agentId ? "hover-dot sub" : "hover-dot"} cx={hover.x} cy={hover.y} r={4.5} />
              </g>
            )}
          </svg>
        )}
        {hover && (
          <div className="chart-tip" style={{ left: Math.min(hover.x + 12, w - 230), top: Math.max(0, hover.y - 20) }}>
            <div className="tip-head">{fmtTime(hover.c.timestamp)} · {hover.c.agentId ? agentType.get(hover.c.agentId) ?? "subagent" : "main"}</div>
            <div className="tip-row"><span>Context</span><b className="num">{fmtNum(hover.c.contextTokens)}</b></div>
            <div className="tip-row"><span>Input / cache w / cache r</span><span className="num">{fmtNum(hover.c.usage.input)} / {fmtNum(hover.c.usage.cacheCreation)} / {fmtNum(hover.c.usage.cacheRead)}</span></div>
            <div className="tip-row"><span>Output</span><span className="num">{fmtNum(hover.c.usage.output)}</span></div>
            <div className="tip-row"><span>Model</span><span>{shortModel(hover.c.model)}</span></div>
            {hover.c.toolUseIds.length > 0 && <div className="tip-row"><span>Tools</span><span>{toolNames(d, hover.c.toolUseIds)}</span></div>}
          </div>
        )}
      </div>
    </div>
  );
}

function Controls({ showSubs, setShowSubs, hasSubs }: { showSubs: boolean; setShowSubs: (b: boolean) => void; hasSubs: boolean }) {
  return (
    <div className="chart-controls">
      <span className="legend"><i className="sw line-main-sw" /> main thread</span>
      {showSubs && <span className="legend"><i className="sw line-sub-sw" /> subagents</span>}
      <span className="legend"><i className="sw compaction-sw" /> compaction</span>
      <span className="legend"><i className="sw limit-sw" /> 200k</span>
      {hasSubs && (
        <label className="toggle">
          <input type="checkbox" checked={showSubs} onChange={(e) => setShowSubs(e.target.checked)} /> Show subagents
        </label>
      )}
    </div>
  );
}

function toolNames(d: SessionDetail, ids: string[]): string {
  const byId = new Map(d.tools.map((t) => [t.id, t.name]));
  return ids.map((i) => byId.get(i) ?? "?").join(", ");
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}
function niceMax(v: number): number {
  const s = niceStep(v / 4);
  return Math.ceil(v / s) * s;
}
