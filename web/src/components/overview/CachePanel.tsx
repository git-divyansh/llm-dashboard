import type { Insights } from "../../types.ts";
import { fmtNum, fmtPct } from "../../format.ts";
import { LegendItem, Panel } from "../../charts/kit.tsx";
import { Tile } from "./Prompting.tsx";

export function CachePanel({ ins }: { ins: Insights }) {
  const c = ins.cache;
  const input = c.cacheReadTokens + c.cacheWriteTokens + c.uncachedInputTokens;
  const parts = [
    { key: "cr", label: "Cache read", v: c.cacheReadTokens, tone: "neutral" },
    { key: "cw", label: "Cache write", v: c.cacheWriteTokens, tone: "s2" },
    { key: "in", label: "Uncached input", v: c.uncachedInputTokens, tone: "s1" },
  ];
  const coldShare = c.coldRestartTokens / Math.max(1, ins.totals.weightedTokens);
  const take = input === 0 ? "No input tokens in range." : (
    <>
      <b className="num">{fmtPct(c.hitRatio)}</b> of input came from cache.
      {c.coldRestarts > 0
        ? <> {c.coldRestarts} prompt{c.coldRestarts === 1 ? "" : "s"} after a 5+ min break re-wrote <b className="num">{fmtNum(c.coldRestartTokens)}</b> tokens to cache ({fmtPct(coldShare)} of weighted spend).</>
        : <> No cold restarts after idle gaps.</>}
    </>
  );
  return (
    <Panel question="Is the prompt cache working?" takeaway={take} tip={["cacheHit", "cacheRead", "cacheWrite", "uncached"]}
      legend={<>{parts.map((p) => <LegendItem key={p.key} color={`var(--${p.tone === "neutral" ? "neutral" : p.tone === "s1" ? "series-1" : "series-2"})`} label={p.label} />)}</>}>
      <div className="segbar" role="img" aria-label={parts.map((p) => `${p.label} ${fmtNum(p.v)} (${fmtPct(p.v / Math.max(1, input))})`).join(", ")}>
        {parts.map((p) => p.v > 0 && (
          <span key={p.key} className={`seg ${p.tone}`} style={{ flexGrow: p.v }} title={`${p.label}: ${p.v.toLocaleString()} tokens (${fmtPct(p.v / input)})`}>
            {p.v / input > 0.12 && <span className="seg-label">{fmtPct(p.v / input)}</span>}
          </span>
        ))}
      </div>
      <div className="tiles tiles-3">
        <Tile tip="cacheHit" label="Hit ratio" value={fmtPct(c.hitRatio)} sub="reads / all input" tone={c.hitRatio < 0.75 ? "warn" : undefined} />
        <Tile tip="coldRestart" label="Cold restarts" value={fmtNum(c.coldRestarts)} sub="calls after a >5 min idle gap" tone={c.coldRestarts > 5 ? "warn" : undefined} />
        <Tile tip="cacheWrite" label="Re-written on restart" value={fmtNum(c.coldRestartTokens)} sub="tokens written to cache again" />
      </div>
    </Panel>
  );
}
