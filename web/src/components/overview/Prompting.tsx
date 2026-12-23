import type { Insights } from "../../types.ts";
import { fmtNum, fmtPct } from "../../format.ts";
import { DataTable, Panel } from "../../charts/kit.tsx";
import type { Term } from "../../glossary.ts";
import { Termed } from "../Tip.tsx";
import { InlineBar } from "./WhereTokens.tsx";

export function PromptingPanel({ p }: { p: Insights["prompts"] }) {
  const minN = Math.max(5, Math.round(p.count * 0.05));
  const eligible = p.buckets.filter((b) => b.prompts >= minN);
  const best = eligible.reduce<typeof eligible[number] | null>((a, b) => (!a || b.correctionFollowRate < a.correctionFollowRate ? b : a), null);
  const worst = eligible.reduce<typeof eligible[number] | null>((a, b) => (!a || b.correctionFollowRate > a.correctionFollowRate ? b : a), null);
  const maxTok = Math.max(1, ...p.buckets.map((b) => b.avgWeightedTokens));
  const maxCorr = Math.max(0.01, ...p.buckets.map((b) => b.correctionFollowRate));

  const take = p.count === 0 ? "No prompts in range." : best && worst && best !== worst && worst.correctionFollowRate > best.correctionFollowRate ? (
    <>
      Prompts of <b>{best.label}</b> chars were followed by a correction <b className="num">{fmtPct(best.correctionFollowRate)}</b> of the time,
      vs <b className="num">{fmtPct(worst.correctionFollowRate)}</b> for <b>{worst.label}</b>. Specific prompts get it right the first time more often.
    </>
  ) : <>Correction rates are similar across prompt lengths.</>;

  return (
    <Panel
      question="Which prompts get it right the first time?"
      tip={["turn", "correction"]}
      collapse="ov.prompting"
      takeaway={take}
      className="span-2"
      table={() => (
        <DataTable caption="Prompt length buckets" rowKey={(r) => r.label} rows={p.buckets} columns={[
          { key: "l", label: "Length (chars)", render: (r) => r.label },
          { key: "n", label: "Prompts", align: "right", render: (r) => r.prompts },
          { key: "w", label: "Avg weighted tokens", align: "right", tip: "weighted", render: (r) => fmtNum(r.avgWeightedTokens) },
          { key: "t", label: "Avg tool calls", align: "right", render: (r) => r.avgToolCalls.toFixed(1) },
          { key: "c", label: "Next prompt is a correction", align: "right", tip: "correction", render: (r) => fmtPct(r.correctionFollowRate) },
        ]} />
      )}
    >
      <div className="prompting">
        <div className="tiles">
          <Tile tip="turn" label="Prompts" value={fmtNum(p.count)} sub={`median ${fmtNum(p.medianChars)} chars`} />
          <Tile tip="correction" label="Corrections" value={fmtPct(p.correctionRate)} sub="of prompts push back or redirect" tone={p.correctionRate > 0.15 ? "warn" : undefined} />
          <Tile tip="fileRefs" label="Name a file" value={fmtPct(p.fileRefRate)} sub="of prompts reference a path or @file" />
        </div>
        <div className="bucket-chart" role="table" aria-label="Prompt length vs cost and corrections">
          <div className="bk-row bk-head" role="row">
            <span role="columnheader">Prompt length</span>
            <span role="columnheader" className="r">Prompts</span>
            <span role="columnheader"><Termed term="weighted">Avg weighted tokens per prompt</Termed></span>
            <span role="columnheader"><Termed term="correction">Followed by a correction</Termed></span>
          </div>
          {p.buckets.map((b) => {
            const isBest = b === best;
            const thin = b.prompts < minN;
            return (
              <div key={b.label} className={`bk-row${isBest ? " is-best" : ""}${thin ? " is-thin" : ""}`} role="row"
                title={`${b.label} chars · ${b.prompts} prompts · ${fmtNum(b.avgWeightedTokens)} avg weighted tokens · ${b.avgToolCalls.toFixed(1)} tool calls · ${fmtPct(b.correctionFollowRate)} followed by a correction${thin ? " · few samples" : ""}`}>
                <span role="cell" className="mono">{b.label}</span>
                <span role="cell" className="r num dim">{b.prompts}</span>
                <span role="cell" className="bar-cell"><InlineBar frac={b.avgWeightedTokens / maxTok} /><span className="num">{fmtNum(b.avgWeightedTokens)}</span></span>
                <span role="cell" className="bar-cell">
                  <InlineBar frac={b.correctionFollowRate / maxCorr} tone="s2" />
                  <span className="num">{fmtPct(b.correctionFollowRate)}</span>
                  {isBest && <span className="anno">fewest corrections</span>}
                  {thin && <span className="anno dim">few samples</span>}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </Panel>
  );
}

export function Tile({ label, value, sub, tone, tip }: { label: string; value: string; sub?: string; tone?: "warn" | "good"; tip?: Term | Term[] }) {
  return (
    <div className={`tile${tone ? ` tone-${tone}` : ""}`}>
      <div className="tile-label">{tip ? <Termed term={tip}>{label}</Termed> : label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}
