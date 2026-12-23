import type { Insights, Recommendation } from "../../types.ts";
import { fmtNum, fmtPct, shortId } from "../../format.ts";
import { code, plain } from "../../text.tsx";
import { CopyButton } from "../CopyButton.tsx";
import { Tip } from "../Tip.tsx";

const CAT: Record<Recommendation["category"], string> = {
  prompting: "Prompting",
  subagents: "Subagents",
  tools: "Tools",
  context: "Context",
  cache: "Cache",
  models: "Models",
};

export function Recommendations({ ins, onOpenSession }: { ins: Insights; onOpenSession: (id: string) => void }) {
  const recs = ins.recommendations;
  const titleOf = new Map(ins.sessions.map((s) => [s.sessionId, s.title]));
  const weeks = Math.max(1, ins.scope.days / 7);
  const weekly = ins.totals.weightedTokens / weeks;
  const totalSave = recs.reduce((s, r) => s + (r.estSavingsTokens ?? 0), 0);
  const maxSave = Math.max(1, ...recs.map((r) => r.estSavingsTokens ?? 0));

  return (
    <section className="recs" aria-labelledby="recs-h">
      <header className="section-head">
        <h2 id="recs-h" className="section-title">What to change</h2>
        <p className="section-sub">
          {recs.length === 0
            ? "Nothing stands out in this range. Your sessions look efficient."
            : <>
                {recs.length} change{recs.length === 1 ? "" : "s"}, ranked by impact.
                {totalSave > 0 && <> Together about <b className="num">{fmtNum(totalSave)}</b> weighted tokens a week
                  {weekly > 0 && <> ({fmtPct(Math.min(1, totalSave / weekly))} of your average week)</>}. <Tip term={["savings", "weighted"]} /></>}
              </>}
        </p>
      </header>
      {recs.length > 0 && (
        <ol className="rec-list">
          {recs.map((r, i) => (
            <li key={r.id} className={`rec imp-${r.impact}`}>
              <div className="rec-rank num">{i + 1}</div>
              <div className="rec-body">
                <div className="rec-head">
                  <span className={`impact impact-${r.impact}`}><i aria-hidden />{r.impact}</span>
                  <span className="rec-cat">{CAT[r.category] ?? r.category}</span>
                </div>
                <h3 className="rec-title">{r.title}</h3>
                <p className="rec-evidence">{code(r.evidence)}</p>
                <div className="rec-action">
                  <span className="rec-do">Do</span>
                  <span className="rec-action-text">{code(r.action)}</span>
                  <CopyButton text={plain(r.action)} what="this action" />
                </div>
                {r.sessionIds.length > 0 && (
                  <div className="rec-examples">
                    <span className="dim">Examples</span>
                    {r.sessionIds.slice(0, 3).map((id) => (
                      <a key={id} href={`#session/${encodeURIComponent(id)}`} className="ex-link" title={titleOf.get(id) ?? id}
                        onClick={(e) => { e.preventDefault(); onOpenSession(id); }}>
                        <span className="mono">{shortId(id)}</span>
                        {titleOf.get(id) && <span className="ex-title">{titleOf.get(id)}</span>}
                      </a>
                    ))}
                  </div>
                )}
              </div>
              <div className="rec-save">
                {r.estSavingsTokens != null && r.estSavingsTokens > 0 ? (
                  <>
                    <div className="rec-save-val num">≈{fmtNum(r.estSavingsTokens)}<span className="dim">/wk</span>{i === 0 && <Tip term="savings" />}</div>
                    <div className="rec-save-bar"><span style={{ width: `${(r.estSavingsTokens / maxSave) * 100}%` }} /></div>
                  </>
                ) : <div className="dim">–</div>}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export { code } from "../../text.tsx";
