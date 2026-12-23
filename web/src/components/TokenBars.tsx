import type { SessionDetail } from "../types.ts";
import { fmtNum, fmtPct } from "../format.ts";

interface Row { key: string; label: string; sub?: string; value: number; refs: string[]; title?: string }

export function TokenBars({ d, activeKey, onSelect }: {
  d: SessionDetail;
  activeKey: string | null;
  onSelect: (key: string, refs: string[]) => void;
}) {
  const total = d.totalTokens || 1;
  const agentRows: Row[] = [...d.agents]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 8)
    .map((a) => ({
      key: `agent:${a.agentId}`,
      label: a.agentType,
      sub: a.description,
      value: a.totalTokens,
      refs: [a.agentId, a.parentToolUseId ?? ""],
      title: `${a.description}\n${a.llmCalls} LLM calls, ${a.toolCalls} tool calls${a.model ? `\n${a.model}` : ""}`,
    }));
  const mainTotal = d.llm.filter((c) => c.agentId === null).reduce((s, c) => s + c.usage.input + c.usage.cacheCreation + c.usage.cacheRead + c.usage.output, 0);
  const toolRows: Row[] = d.toolStats.slice(0, 8).map((t) => ({
    key: `tool:${t.name}`,
    label: t.name,
    sub: `${t.calls} call${t.calls === 1 ? "" : "s"}${t.errors ? `, ${t.errors} err` : ""}`,
    value: t.attributedTokens,
    refs: d.tools.filter((x) => x.name === t.name).map((x) => x.id),
    title: `${t.calls} calls, ${t.errors} errors, ${fmtNum(t.resultChars)} result chars`,
  }));
  return (
    <div className="bars-grid">
      <BarList title="Subagents" note={`main thread: ${fmtNum(mainTotal)} (${fmtPct(mainTotal / total)})`} rows={agentRows} total={total} activeKey={activeKey} onSelect={onSelect} empty="No subagents in this session." cls="bar-agent" />
      <BarList title="Tools" note="attributed tokens" rows={toolRows} total={total} activeKey={activeKey} onSelect={onSelect} empty="No tool calls." cls="bar-tool" />
    </div>
  );
}

function BarList({ title, note, rows, total, activeKey, onSelect, empty, cls }: {
  title: string; note: string; rows: Row[]; total: number; activeKey: string | null;
  onSelect: (key: string, refs: string[]) => void; empty: string; cls: string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="bar-list">
      <div className="bar-list-head"><span>{title}</span><span className="dim">{note}</span></div>
      {rows.length === 0 && <div className="muted-box">{empty}</div>}
      {rows.map((r) => (
        <button key={r.key} className={`bar-row${activeKey === r.key ? " active" : ""}`} onClick={() => onSelect(r.key, r.refs)} title={r.title}>
          <span className="bar-label">
            <span className="bar-name">{r.label}</span>
            {r.sub && <span className="bar-sub">{r.sub}</span>}
          </span>
          <span className="bar-track">
            <span className={`bar-fill ${cls}`} style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="bar-val num">{fmtNum(r.value)}</span>
          <span className="bar-pct num">{fmtPct(r.value / total)}</span>
        </button>
      ))}
    </div>
  );
}
