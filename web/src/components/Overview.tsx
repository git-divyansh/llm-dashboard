import type { Insights } from "../types.ts";
import { fmtDay, fmtNum, fmtPct } from "../format.ts";
import { Recommendations } from "./overview/Recommendations.tsx";
import { DailyChart } from "./overview/DailyChart.tsx";
import { ModelsPanel, SubagentsPanel, ToolsPanel } from "./overview/WhereTokens.tsx";
import { PromptingPanel } from "./overview/Prompting.tsx";
import { CachePanel } from "./overview/CachePanel.tsx";
import { Heatmap } from "./overview/Heatmap.tsx";
import { SessionsScatter } from "./overview/SessionsScatter.tsx";
import type { Term } from "../glossary.ts";
import { Termed } from "./Tip.tsx";

export const RANGES = [7, 30, 90] as const;

interface Props {
  ins: Insights | null;
  loading: boolean;
  error: string | null;
  days: number;
  onDays: (d: number) => void;
  scopeLabel: string;
  onOpenSession: (id: string) => void;
  onRetry: () => void;
}

export function Overview({ ins, loading, error, days, onDays, scopeLabel, onOpenSession, onRetry }: Props) {
  return (
    <div className={`overview${loading && ins ? " is-stale" : ""}`}>
      <div className="filter-row">
        <div className="seg-ctl" role="radiogroup" aria-label="Date range">
          {RANGES.map((d) => (
            <button key={d} role="radio" aria-checked={days === d} className={days === d ? "on" : ""} onClick={() => onDays(d)}>
              {d}d
            </button>
          ))}
        </div>
        <span className="scope">
          <b>{scopeLabel}</b>
          {ins && ins.scope.sessions > 0 && <span className="dim"> · {ins.scope.sessions} sessions · {fmtDay(ins.scope.from ?? "")} – {fmtDay(ins.scope.to ?? "")}</span>}
        </span>
        {loading && <span className="spinner sm" aria-label="Loading" />}
      </div>

      {error && !ins ? (
        <div className="state state-error">
          <strong>Could not load insights.</strong>
          <span>{error}</span>
          <button className="btn" onClick={onRetry}>Retry</button>
        </div>
      ) : !ins ? (
        <div className="state"><span className="spinner" aria-hidden /> Reading sessions…</div>
      ) : ins.scope.sessions === 0 ? (
        <div className="state">
          <strong>No sessions in the last {days} days.</strong>
          <span>Pick a longer range or switch to All projects in the sidebar.</span>
        </div>
      ) : (
        <>
          <Recommendations ins={ins} onOpenSession={onOpenSession} />
          <Kpis ins={ins} />

          <h2 className="section-title">Spend</h2>
          <div className="panel-grid">
            <div className="span-2"><DailyChart daily={ins.daily} /></div>
          </div>

          <h2 className="section-title">Where tokens go</h2>
          <div className="panel-grid">
            <ModelsPanel ins={ins} />
            <SubagentsPanel ins={ins} />
            <div className="span-2"><ToolsPanel ins={ins} /></div>
          </div>

          <h2 className="section-title">Prompting</h2>
          <div className="panel-grid">
            <PromptingPanel p={ins.prompts} />
          </div>

          <h2 className="section-title">Cache and timing</h2>
          <div className="panel-grid">
            <CachePanel ins={ins} />
            <Heatmap cells={ins.hourOfWeek} />
          </div>

          <h2 className="section-title">Sessions</h2>
          <div className="panel-grid">
            <SessionsScatter sessions={ins.sessions} onOpen={onOpenSession} />
          </div>
        </>
      )}
    </div>
  );
}

function Kpis({ ins }: { ins: Insights }) {
  const t = ins.totals;
  const items: { label: string; value: string; tip?: Term | Term[] }[] = [
    { label: "Weighted tokens", value: fmtNum(t.weightedTokens), tip: "weighted" },
    { label: "Incl. cache reads", value: fmtNum(t.totalTokens), tip: "total" },
    { label: "Per prompt", value: fmtNum(t.weightedTokens / Math.max(1, t.prompts)), tip: "perPrompt" },
    { label: "Prompts", value: fmtNum(t.prompts), tip: "turn" },
    { label: "Subagent runs", value: fmtNum(t.subagentRuns), tip: "subagent" },
    { label: "Tool calls", value: fmtNum(t.toolCalls), tip: "toolCall" },
    { label: "Cache hit", value: fmtPct(ins.cache.hitRatio), tip: "cacheHit" },
    { label: "Active time", value: `${t.activeHours.toFixed(t.activeHours < 10 ? 1 : 0)}h` },
  ];
  return (
    <dl className="kpis">
      {items.map((k) => (
        <div key={k.label} className="kpi">
          <dt>{k.tip ? <Termed term={k.tip}>{k.label}</Termed> : k.label}</dt>
          <dd>{k.value}</dd>
        </div>
      ))}
    </dl>
  );
}
