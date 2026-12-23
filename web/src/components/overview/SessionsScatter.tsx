import { useMemo, useState } from "react";
import type { Insights } from "../../types.ts";
import { fmtDateTime, fmtDuration, fmtNum, shortId } from "../../format.ts";
import { useWidth } from "../../hooks.ts";
import { DataTable, Panel, ChartTip, TipRow, ticks } from "../../charts/kit.tsx";

const M = { l: 48, r: 16, t: 14, b: 34 };
const H = 260;
type S = Insights["sessions"][number];

export function SessionsScatter({ sessions, onOpen }: { sessions: S[]; onOpen: (id: string) => void }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const pts = useMemo(() => sessions.filter((s) => s.prompts > 0).sort((a, b) => a.prompts - b.prompts || a.tokensPerPrompt - b.tokensPerPrompt), [sessions]);
  const med = useMemo(() => {
    const xs = pts.map((s) => s.tokensPerPrompt).sort((a, b) => a - b);
    return xs.length ? xs[Math.floor(xs.length / 2)] : 0;
  }, [pts]);
  const top = pts.reduce<S | null>((b, s) => (!b || s.tokensPerPrompt > b.tokensPerPrompt ? s : b), null);

  const take = !top ? "No sessions with prompts in range." : (
    <>
      Median session: <b className="num">{fmtNum(med)}</b> weighted tokens per prompt.
      {top.tokensPerPrompt > med * 1.8 && <> Most expensive: “{top.title.slice(0, 60)}{top.title.length > 60 ? "…" : ""}” at <b className="num">{fmtNum(top.tokensPerPrompt)}</b> per prompt ({(top.tokensPerPrompt / Math.max(1, med)).toFixed(1)}× median). Click a dot to open it.</>}
    </>
  );

  const w = Math.max(width, 300);
  const iw = w - M.l - M.r;
  const ih = H - M.t - M.b;
  const [xt, xTop] = ticks(Math.max(1, ...pts.map((s) => s.prompts)), Math.min(6, Math.max(2, Math.floor(iw / 80))));
  const [yt, yTop] = ticks(Math.max(1, ...pts.map((s) => s.tokensPerPrompt)), 4);
  const maxPeak = Math.max(1, ...pts.map((s) => s.peakContext));
  const sx = (v: number) => M.l + (v / xTop) * iw;
  const sy = (v: number) => M.t + ih - (v / yTop) * ih;
  const rr = (p: number) => 3.5 + Math.sqrt(p / maxPeak) * 7;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    let best = -1;
    let bd = Infinity;
    pts.forEach((s, i) => {
      const d = (sx(s.prompts) - mx) ** 2 + (sy(s.tokensPerPrompt) - my) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    setHi(best >= 0 && bd < 32 ** 2 ? best : null);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!pts.length) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { setHi((h) => ((h ?? -1) + 1) % pts.length); e.preventDefault(); }
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { setHi((h) => ((h ?? 0) - 1 + pts.length) % pts.length); e.preventDefault(); }
    if (e.key === "Enter" && hi != null) onOpen(pts[hi].sessionId);
    if (e.key === "Escape") setHi(null);
  };
  const h = hi != null ? pts[hi] : null;

  return (
    <Panel
      question="Which sessions cost the most per prompt?"
      tip={["perPrompt", "peakContext"]}
      collapse="ov.sessions"
      takeaway={take}
      className="span-2"
      legend={<span className="legend-item dim">x: prompts in session · y: weighted tokens per prompt · dot size: peak context</span>}
      table={() => (
        <DataTable caption="Sessions" rowKey={(r) => r.sessionId} rows={[...pts].sort((a, b) => b.tokensPerPrompt - a.tokensPerPrompt)} columns={[
          { key: "t", label: "Session", render: (r) => <a href={`#session/${encodeURIComponent(r.sessionId)}`} onClick={(e) => { e.preventDefault(); onOpen(r.sessionId); }}>{r.title || shortId(r.sessionId)}</a> },
          { key: "s", label: "Started", render: (r) => fmtDateTime(r.startedAt) },
          { key: "p", label: "Prompts", align: "right", render: (r) => r.prompts },
          { key: "tp", label: "Tokens / prompt", align: "right", tip: "perPrompt", render: (r) => fmtNum(r.tokensPerPrompt) },
          { key: "w", label: "Weighted", align: "right", tip: "weighted", render: (r) => fmtNum(r.weightedTokens) },
          { key: "c", label: "Peak ctx", align: "right", tip: "peakContext", render: (r) => fmtNum(r.peakContext) },
          { key: "f", label: "Findings", align: "right", render: (r) => r.findings },
        ]} />
      )}
    >
      <div className="chart-wrap" ref={ref}>
        {width > 0 && (
          <svg width={w} height={H} className={`chart${h ? " is-pointer" : ""}`} onPointerMove={onMove} onPointerLeave={() => setHi(null)}
            onClick={() => h && onOpen(h.sessionId)} tabIndex={0} onKeyDown={onKey} onBlur={() => setHi(null)} role="img"
            aria-label="Sessions: prompts vs weighted tokens per prompt. Arrow keys move between sessions, Enter opens one.">
            {yt.map((v) => (
              <g key={v}>
                <line className="grid" x1={M.l} x2={w - M.r} y1={sy(v)} y2={sy(v)} />
                <text className="axis" x={M.l - 6} y={sy(v)} dy="0.32em" textAnchor="end">{fmtNum(v)}</text>
              </g>
            ))}
            {xt.map((v) => <text key={v} className="axis" x={sx(v)} y={M.t + ih + 14} textAnchor="middle">{v}</text>)}
            <line className="baseline" x1={M.l} x2={w - M.r} y1={M.t + ih} y2={M.t + ih} />
            <text className="axis axis-title" x={w - M.r} y={H - 4} textAnchor="end">prompts per session →</text>
            {med > 0 && (
              <g>
                <line className="ref-line" x1={M.l} x2={w - M.r} y1={sy(med)} y2={sy(med)} />
                <text className="ref-label" x={w - M.r} y={sy(med) - 4} textAnchor="end">median {fmtNum(med)}/prompt</text>
              </g>
            )}
            {pts.map((s, i) => (
              <circle key={s.sessionId} className={`dot-bubble${hi === i ? " is-hi" : ""}`} cx={sx(s.prompts)} cy={sy(s.tokensPerPrompt)} r={rr(s.peakContext)} />
            ))}
            {top && top.tokensPerPrompt > med * 1.8 && hi == null && (
              <text className="dir-label" x={Math.min(sx(top.prompts) + rr(top.peakContext) + 4, w - M.r - 120)} y={sy(top.tokensPerPrompt) + 4}>
                {top.title.slice(0, 22)}{top.title.length > 22 ? "…" : ""}
              </text>
            )}
          </svg>
        )}
        <ChartTip width={w} tip={h ? {
          x: sx(h.prompts), y: sy(h.tokensPerPrompt), content: (
            <>
              <div className="tip-head trunc2">{h.title || h.sessionId}</div>
              <TipRow label="Per prompt" value={fmtNum(h.tokensPerPrompt)} swatch="var(--series-1)" strong />
              <TipRow label="Prompts" value={h.prompts} />
              <TipRow label="Weighted total" value={fmtNum(h.weightedTokens)} />
              <TipRow label="Peak context" value={fmtNum(h.peakContext)} />
              <TipRow label="Duration" value={fmtDuration(h.durationMin * 60000)} />
              <div className="tip-foot">{fmtDateTime(h.startedAt)} · click to open</div>
            </>
          ),
        } : null} />
      </div>
    </Panel>
  );
}
