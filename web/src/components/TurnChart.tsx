import { useState } from "react";
import type { Turn } from "../types.ts";
import { fmtDuration, fmtNum, fmtPct, fmtTime } from "../format.ts";
import { useWidth } from "../hooks.ts";
import { DataTable, LegendItem, Panel, ChartTip, TipRow, colPath, ticks } from "../charts/kit.tsx";

const M = { l: 44, r: 12, t: 10 };
const H1 = 140;
const GAP = 40;
const H2 = 56;
const LIMIT = 200_000;

export function TurnChart({ turns, selected, onSelect }: { turns: Turn[]; selected: number | null; onSelect: (i: number | null) => void }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const n = turns.length;
  const total = turns.reduce((s, t) => s + t.weightedTokens, 0);
  const top = turns.reduce<Turn | null>((b, t) => (!b || t.weightedTokens > b.weightedTokens ? t : b), null);
  const corr = turns.filter((t) => t.isCorrection);
  const corrTok = corr.reduce((s, t) => s + t.weightedTokens, 0);

  const take = !top ? "No prompts recorded." : (
    <>
      Prompt <b className="num">#{top.index + 1}</b> cost <b className="num">{fmtNum(top.weightedTokens)}</b> ({fmtPct(top.weightedTokens / Math.max(1, total))} of this session).
      {corr.length > 0
        ? <> {corr.length} of {n} prompts were corrections; they cost <b className="num">{fmtNum(corrTok)}</b> together.</>
        : <> No corrections in this session.</>}
      {" "}Click a bar to filter the timeline.
    </>
  );

  const w = Math.max(width, 300);
  const iw = w - M.l - M.r;
  const step = iw / Math.max(1, n);
  const bw = Math.max(2, Math.min(24, step - 2));
  const [yt, yTop] = ticks(Math.max(1, ...turns.map((t) => t.weightedTokens)), 3);
  const sy = (v: number) => M.t + H1 - (v / yTop) * H1;
  const y2 = M.t + H1 + GAP;
  const cMax = Math.max(LIMIT, ...turns.map((t) => Math.max(t.contextEnd, t.contextStart))) * 1.05;
  const sy2 = (v: number) => y2 + H2 - (v / cMax) * H2;
  const cx = (i: number) => M.l + step * i + step / 2;
  const H = y2 + H2 + 6;
  const labelEvery = Math.ceil(n / Math.max(2, Math.floor(iw / 36)));
  const ctxPath = turns.map((t, i) => `${i ? "L" : "M"}${cx(i).toFixed(1)},${sy2(t.contextEnd).toFixed(1)}`).join("");

  const idxAt = (e: React.MouseEvent<SVGSVGElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const i = Math.floor((x - M.l) / step);
    return i >= 0 && i < n ? i : null;
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") { setHi((h) => Math.min(n - 1, (h ?? selected ?? -1) + 1)); e.preventDefault(); }
    if (e.key === "ArrowLeft") { setHi((h) => Math.max(0, (h ?? selected ?? n) - 1)); e.preventDefault(); }
    if ((e.key === "Enter" || e.key === " ") && hi != null) { onSelect(selected === hi ? null : hi); e.preventDefault(); }
    if (e.key === "Escape") { setHi(null); onSelect(null); }
  };
  const t = hi != null ? turns[hi] : null;

  if (!n) {
    return (
      <Panel question="Which prompts cost the most?">
        <div className="muted-box">No per-prompt data for this session.</div>
      </Panel>
    );
  }

  return (
    <Panel
      question="Which prompts cost the most?"
      tip={["turn", "weighted", "correction"]}
      takeaway={take}
      legend={<>
        <LegendItem color="var(--series-1)" label="Prompt" />
        <LegendItem color="var(--series-2)" label="Correction prompt" />
        <LegendItem color="var(--series-3)" kind="line" label="Context at end of prompt" />
        <LegendItem color="var(--text-2)" kind="dash" label="200k limit" />
      </>}
      table={() => (
        <DataTable caption="Prompts" rowKey={(r) => String(r.index)} rows={turns} columns={[
          { key: "i", label: "#", align: "right", render: (r) => r.index + 1 },
          { key: "p", label: "Prompt", render: (r) => <span className="trunc-cell" title={r.promptPreview}>{r.isCorrection && <span className="tag tag-corr">correction</span>}{r.promptPreview}</span> },
          { key: "c", label: "Chars", align: "right", render: (r) => fmtNum(r.promptChars) },
          { key: "w", label: "Weighted", align: "right", render: (r) => fmtNum(r.weightedTokens) },
          { key: "l", label: "LLM", align: "right", render: (r) => r.llmCalls },
          { key: "t", label: "Tools", align: "right", render: (r) => r.toolCalls },
          { key: "x", label: "Context", align: "right", render: (r) => fmtNum(r.contextEnd) },
          { key: "d", label: "Time", align: "right", render: (r) => fmtDuration(r.durationMs) },
        ]} />
      )}
    >
      <div className="chart-wrap" ref={ref}>
        {width > 0 && (
          <svg width={w} height={H} className="chart is-pointer" tabIndex={0} role="img"
            aria-label="Weighted tokens per prompt, with context size below. Arrow keys move, Enter filters the timeline."
            onPointerMove={(e) => setHi(idxAt(e))} onPointerLeave={() => setHi(null)} onBlur={() => setHi(null)} onKeyDown={onKey}
            onClick={(e) => { const i = idxAt(e); if (i != null) onSelect(selected === i ? null : i); }}>
            {yt.map((v) => (
              <g key={v}>
                <line className="grid" x1={M.l} x2={w - M.r} y1={sy(v)} y2={sy(v)} />
                <text className="axis" x={M.l - 6} y={sy(v)} dy="0.32em" textAnchor="end">{fmtNum(v)}</text>
              </g>
            ))}
            {hi != null && <rect className="hover-band" x={M.l + step * hi} y={M.t} width={step} height={H - M.t} />}
            {turns.map((tt, i) => (
              <path key={tt.index}
                className={`col ${tt.isCorrection ? "s2" : "s1"}${selected != null && selected !== i ? " is-dim" : ""}${selected === i ? " is-sel" : ""}`}
                d={colPath(cx(i) - bw / 2, sy(tt.weightedTokens), bw, M.t + H1 - sy(tt.weightedTokens))} />
            ))}
            <line className="baseline" x1={M.l} x2={w - M.r} y1={M.t + H1} y2={M.t + H1} />
            {turns.map((tt, i) => i % labelEvery === 0 && (
              <text key={tt.index} className="axis" x={cx(i)} y={M.t + H1 + 14} textAnchor="middle">#{tt.index + 1}</text>
            ))}
            {/* context strip */}
            <line className="grid" x1={M.l} x2={w - M.r} y1={sy2(0)} y2={sy2(0)} />
            <text className="axis" x={M.l - 6} y={sy2(0)} dy="0.32em" textAnchor="end">0</text>
            <line className="ref-line" x1={M.l} x2={w - M.r} y1={sy2(LIMIT)} y2={sy2(LIMIT)} />
            <text className="axis" x={M.l - 6} y={sy2(LIMIT)} dy="0.32em" textAnchor="end">200k</text>
            <text className="axis axis-title" x={M.l} y={y2 - 4}>context</text>
            <path className="line s3" d={ctxPath} />
            {turns.map((tt, i) => (n <= 60 || hi === i) && <circle key={tt.index} className="dot s3" cx={cx(i)} cy={sy2(tt.contextEnd)} r={hi === i ? 4.5 : 2.5} />)}
          </svg>
        )}
        <ChartTip width={w} tip={t && hi != null ? {
          x: cx(hi), y: sy(t.weightedTokens), content: (
            <>
              <div className="tip-head">Prompt #{t.index + 1} · {fmtTime(t.timestamp)}{t.isCorrection && <span className="tag tag-corr">correction</span>}</div>
              <div className="tip-quote">{t.promptPreview}</div>
              <TipRow label="Weighted" value={fmtNum(t.weightedTokens)} swatch={t.isCorrection ? "var(--series-2)" : "var(--series-1)"} strong />
              <TipRow label="LLM · tools · subagents" value={`${t.llmCalls} · ${t.toolCalls} · ${t.subagents}`} />
              <TipRow label="Context" value={`${fmtNum(t.contextStart)} → ${fmtNum(t.contextEnd)}`} swatch="var(--series-3)" />
              <TipRow label="Prompt length" value={`${fmtNum(t.promptChars)} chars${t.hasFileRefs ? " · names files" : ""}`} />
              <TipRow label="Duration" value={fmtDuration(t.durationMs)} />
              {t.errors > 0 && <TipRow label="Tool errors" value={t.errors} />}
            </>
          ),
        } : null} />
      </div>
    </Panel>
  );
}
