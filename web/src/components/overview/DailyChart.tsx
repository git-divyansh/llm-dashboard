import { useState } from "react";
import type { Insights } from "../../types.ts";
import { fmtDay, fmtNum, fmtPct, fmtWeekday } from "../../format.ts";
import { useWidth } from "../../hooks.ts";
import { DataTable, LegendItem, Panel, ChartTip, TipRow, colPath, ticks } from "../../charts/kit.tsx";

const M = { l: 44, r: 12, t: 10 };
const H1 = 150;
const GAP = 38; // x labels between plots
const H2 = 54;

export function DailyChart({ daily }: { daily: Insights["daily"] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const active = daily.filter((d) => d.weightedTokens > 0);
  const total = daily.reduce((s, d) => s + d.weightedTokens, 0);
  const avg = active.length ? total / active.length : 0;
  const busiest = active.reduce<Insights["daily"][number] | null>((b, d) => (!b || d.weightedTokens > b.weightedTokens ? d : b), null);
  const worstCache = active.filter((d) => d.weightedTokens > avg * 0.25).reduce<Insights["daily"][number] | null>((b, d) => (!b || d.cacheHitRatio < b.cacheHitRatio ? d : b), null);
  const cacheAvg = active.length ? active.reduce((s, d) => s + d.cacheHitRatio * d.weightedTokens, 0) / Math.max(1, total) : 0;

  const takeaway = !busiest ? "No activity in this range." : (
    <>
      {active.length} active day{active.length === 1 ? "" : "s"}, averaging <b className="num">{fmtNum(avg)}</b> weighted tokens.
      Busiest: <b>{fmtWeekday(busiest.date)} {fmtDay(busiest.date)}</b> at <b className="num">{fmtNum(busiest.weightedTokens)}</b> ({(busiest.weightedTokens / Math.max(1, avg)).toFixed(1)}× average).
      {worstCache && worstCache.cacheHitRatio < cacheAvg - 0.08 && <> Lowest cache hit: {fmtDay(worstCache.date)} ({fmtPct(worstCache.cacheHitRatio)}).</>}
    </>
  );

  const w = Math.max(width, 300);
  const iw = w - M.l - M.r;
  const n = daily.length || 1;
  const step = iw / n;
  const bw = Math.max(1, Math.min(18, step - 2));
  const [yt, yTop] = ticks(Math.max(...daily.map((d) => d.weightedTokens), 1), 3);
  const sy = (v: number) => M.t + H1 - (v / yTop) * H1;
  const y2top = M.t + H1 + GAP;
  const sy2 = (f: number) => y2top + H2 - f * H2;
  const cx = (i: number) => M.l + step * i + step / 2;
  const H = y2top + H2 + 18;
  const labelEvery = Math.ceil(n / Math.max(2, Math.floor(iw / 64)));

  // cache line segments broken at inactive days
  const segs: string[] = [];
  let cur = "";
  daily.forEach((d, i) => {
    if (d.weightedTokens > 0) cur += `${cur ? "L" : "M"}${cx(i).toFixed(1)},${sy2(d.cacheHitRatio).toFixed(1)}`;
    else if (cur) { segs.push(cur); cur = ""; }
  });
  if (cur) segs.push(cur);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const i = Math.floor((x - M.l) / step);
    setHi(i >= 0 && i < n ? i : null);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") { setHi((h) => Math.min(n - 1, (h ?? -1) + 1)); e.preventDefault(); }
    if (e.key === "ArrowLeft") { setHi((h) => Math.max(0, (h ?? n) - 1)); e.preventDefault(); }
    if (e.key === "Escape") setHi(null);
  };
  const d = hi != null ? daily[hi] : null;

  return (
    <Panel
      question="How much do I spend per day, and is the cache keeping up?"
      tip={["weighted", "cacheHit"]}
      takeaway={takeaway}
      legend={<>
        <LegendItem color="var(--series-1)" label="Weighted tokens / day" />
        <LegendItem color="var(--text-2)" kind="dash" label="Active-day average" />
        <LegendItem color="var(--series-3)" kind="line" label="Cache hit ratio" />
      </>}
      table={() => (
        <DataTable caption="Daily usage" rowKey={(r) => r.date} rows={[...daily].reverse().filter((r) => r.weightedTokens > 0)} columns={[
          { key: "d", label: "Date", render: (r) => `${fmtWeekday(r.date)} ${fmtDay(r.date)}` },
          { key: "w", label: "Weighted", align: "right", render: (r) => fmtNum(r.weightedTokens) },
          { key: "t", label: "Total", align: "right", render: (r) => fmtNum(r.totalTokens) },
          { key: "s", label: "Sessions", align: "right", render: (r) => r.sessions },
          { key: "p", label: "Prompts", align: "right", render: (r) => r.prompts },
          { key: "c", label: "Cache hit", align: "right", render: (r) => fmtPct(r.cacheHitRatio) },
        ]} />
      )}
    >
      <div className="chart-wrap" ref={ref}>
        {width > 0 && (
          <svg width={w} height={H} className="chart" onPointerMove={onMove} onPointerLeave={() => setHi(null)}
            tabIndex={0} onKeyDown={onKey} onBlur={() => setHi(null)} role="img"
            aria-label={`Daily weighted tokens and cache hit ratio over ${n} days. Use arrow keys to read days.`}>
            {yt.map((v) => (
              <g key={v}>
                <line className="grid" x1={M.l} x2={w - M.r} y1={sy(v)} y2={sy(v)} />
                <text className="axis" x={M.l - 6} y={sy(v)} dy="0.32em" textAnchor="end">{fmtNum(v)}</text>
              </g>
            ))}
            {hi != null && <rect className="hover-band" x={M.l + step * hi} y={M.t} width={step} height={H - M.t - 18} />}
            {daily.map((dd, i) => dd.weightedTokens > 0 && (
              <path key={dd.date} className={`col s1${hi === i ? " is-hi" : ""}`} d={colPath(cx(i) - bw / 2, sy(dd.weightedTokens), bw, M.t + H1 - sy(dd.weightedTokens))} />
            ))}
            <line className="baseline" x1={M.l} x2={w - M.r} y1={M.t + H1} y2={M.t + H1} />
            {avg > 0 && (
              <g>
                <line className="ref-line" x1={M.l} x2={w - M.r} y1={sy(avg)} y2={sy(avg)} />
                <text className="ref-label" x={w - M.r} y={sy(avg) - 4} textAnchor="end">avg {fmtNum(avg)}</text>
              </g>
            )}
            {daily.map((dd, i) => i % labelEvery === 0 && (
              <text key={dd.date} className="axis" x={cx(i)} y={M.t + H1 + 14} textAnchor="middle">{fmtDay(dd.date)}</text>
            ))}
            {/* cache strip */}
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line className="grid" x1={M.l} x2={w - M.r} y1={sy2(f)} y2={sy2(f)} />
                <text className="axis" x={M.l - 6} y={sy2(f)} dy="0.32em" textAnchor="end">{f * 100}%</text>
              </g>
            ))}
            <text className="axis axis-title" x={M.l} y={y2top - 3}>cache hit</text>
            {segs.map((p, i) => <path key={i} className="line s3" d={p} />)}
            {daily.map((dd, i) => dd.weightedTokens > 0 && (n <= 45 || hi === i) && (
              <circle key={dd.date} className="dot s3" cx={cx(i)} cy={sy2(dd.cacheHitRatio)} r={hi === i ? 4.5 : 2.5} />
            ))}
          </svg>
        )}
        <ChartTip width={w} tip={d && hi != null ? {
          x: cx(hi), y: sy(d.weightedTokens), content: (
            <>
              <div className="tip-head">{fmtWeekday(d.date)} {fmtDay(d.date)}</div>
              <TipRow label="Weighted" value={fmtNum(d.weightedTokens)} swatch="var(--series-1)" strong />
              <TipRow label="Total incl. cache reads" value={fmtNum(d.totalTokens)} />
              <TipRow label="Cache hit" value={d.weightedTokens ? fmtPct(d.cacheHitRatio) : "–"} swatch="var(--series-3)" />
              <TipRow label="Sessions · prompts" value={`${d.sessions} · ${d.prompts}`} />
            </>
          ),
        } : null} />
      </div>
    </Panel>
  );
}
