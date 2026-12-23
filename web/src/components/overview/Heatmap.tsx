import { useState } from "react";
import type { Insights } from "../../types.ts";
import { fmtNum, fmtPct } from "../../format.ts";
import { useWidth } from "../../hooks.ts";
import { DataTable, Panel, ChartTip, TipRow } from "../../charts/kit.tsx";

const DOW = [1, 2, 3, 4, 5, 6, 0];
const NAME = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LX = 32;
const TY = 14;

export function Heatmap({ cells }: { cells: Insights["hourOfWeek"] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<{ dow: number; hour: number } | null>(null);
  const grid = new Map(cells.map((c) => [`${c.dow}:${c.hour}`, c.weightedTokens]));
  const max = Math.max(1, ...cells.map((c) => c.weightedTokens));
  const total = cells.reduce((s, c) => s + c.weightedTokens, 0);
  const peak = cells.reduce<Insights["hourOfWeek"][number] | null>((b, c) => (!b || c.weightedTokens > b.weightedTokens ? c : b), null);
  const work = cells.filter((c) => c.hour >= 9 && c.hour < 18 && c.dow >= 1 && c.dow <= 5).reduce((s, c) => s + c.weightedTokens, 0);
  const take = !peak ? "No activity in range." : (
    <>Busiest hour: <b>{NAME[peak.dow]} {String(peak.hour).padStart(2, "0")}:00</b>. <b className="num">{fmtPct(work / Math.max(1, total))}</b> of tokens fall on weekdays 09–18.</>
  );

  const w = Math.max(width, 260);
  const cell = Math.max(6, Math.min(20, Math.floor((w - LX) / 24)));
  const H = TY + cell * 7 + 4;
  const level = (v: number) => (v <= 0 ? 0 : Math.min(5, 1 + Math.floor((v / max) * 5 - 1e-9)));
  const v = hi ? grid.get(`${hi.dow}:${hi.hour}`) ?? 0 : 0;

  return (
    <Panel question="When do I spend the most?" takeaway={take} tip="weighted" collapse="ov.heatmap"
      legend={<span className="legend-item heat-scale" aria-hidden>
        less {[1, 2, 3, 4, 5].map((l) => <i key={l} className={`heat-key h${l}`} />)} more
      </span>}
      table={() => (
        <DataTable caption="Weighted tokens by weekday and hour" rowKey={(r) => String(r.dow)} rows={DOW.map((d) => ({ dow: d }))} columns={[
          { key: "d", label: "Day", render: (r) => NAME[r.dow] },
          ...[0, 6, 9, 12, 15, 18, 21].map((h0, i, arr) => ({
            key: `h${h0}`, label: `${String(h0).padStart(2, "0")}–${String(arr[i + 1] ?? 24).padStart(2, "0")}`, align: "right" as const,
            render: (r: { dow: number }) => {
              let s = 0;
              for (let h = h0; h < (arr[i + 1] ?? 24); h++) s += grid.get(`${r.dow}:${h}`) ?? 0;
              return s ? fmtNum(s) : "–";
            },
          })),
        ]} />
      )}>
      <div className="chart-wrap" ref={ref}>
        {width > 0 && (
          <svg width={w} height={H} className="chart" role="img" aria-label="Weighted tokens by weekday and hour of day" onPointerLeave={() => setHi(null)}>
            {[0, 6, 12, 18].map((h) => <text key={h} className="axis" x={LX + h * cell} y={10}>{String(h).padStart(2, "0")}</text>)}
            {DOW.map((d, r) => (
              <g key={d}>
                <text className="axis" x={LX - 6} y={TY + r * cell + cell / 2} dy="0.32em" textAnchor="end">{NAME[d]}</text>
                {Array.from({ length: 24 }, (_, h) => {
                  const val = grid.get(`${d}:${h}`) ?? 0;
                  return (
                    <rect key={h} className={`heat h${level(val)}${hi?.dow === d && hi.hour === h ? " is-hi" : ""}`}
                      x={LX + h * cell + 1} y={TY + r * cell + 1} width={cell - 2} height={cell - 2} rx={2}
                      onPointerEnter={() => setHi({ dow: d, hour: h })} />
                  );
                })}
              </g>
            ))}
          </svg>
        )}
        <ChartTip width={w} tip={hi ? {
          x: LX + hi.hour * cell + cell, y: TY + DOW.indexOf(hi.dow) * cell, content: (
            <>
              <div className="tip-head">{NAME[hi.dow]} {String(hi.hour).padStart(2, "0")}:00–{String(hi.hour + 1).padStart(2, "0")}:00</div>
              <TipRow label="Weighted" value={v ? fmtNum(v) : "none"} strong />
              <TipRow label="Share of range" value={fmtPct(v / Math.max(1, total))} />
            </>
          ),
        } : null} />
      </div>
    </Panel>
  );
}
