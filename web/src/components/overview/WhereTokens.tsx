import type { Insights } from "../../types.ts";
import { fmtDuration, fmtNum, fmtPct, modelFamily, shortModel } from "../../format.ts";
import { Panel } from "../../charts/kit.tsx";
import { Tip } from "../Tip.tsx";

export function InlineBar({ frac, tone = "s1", label }: { frac: number; tone?: string; label?: string }) {
  return (
    <span className="ibar" aria-hidden={label ? undefined : true} aria-label={label}>
      <span className={`ibar-fill ${tone}`} style={{ width: `${Math.max(0, Math.min(1, frac)) * 100}%` }} />
    </span>
  );
}

export function ModelsPanel({ ins }: { ins: Insights }) {
  const rows = ins.models;
  const top = rows[0];
  const max = Math.max(1e-9, ...rows.map((r) => r.share));
  const heavySub = rows.filter((r) => !/haiku/i.test(r.model) && r.calls > 0 && r.subagentCalls / r.calls > 0.25).sort((a, b) => b.subagentCalls - a.subagentCalls)[0];
  const take = !top ? "No model calls in range." : (
    <>
      <b>{shortModel(top.model)}</b> accounts for <b className="num">{fmtPct(top.share)}</b> of weighted tokens.
      {heavySub && <> {fmtPct(heavySub.subagentCalls / heavySub.calls)} of {shortModel(heavySub.model)} calls come from subagents. Cheaper models often do that work fine.</>}
    </>
  );
  return (
    <Panel question="Which models am I paying for?" takeaway={take} tip="weighted">
      <table className="grid-table">
        <thead><tr><th>Model</th><th className="w-bar">Share of weighted<Tip term="weighted" /></th><th className="r">Weighted</th><th className="r">Calls<Tip term="llmCall" /></th><th className="r">From subagents<Tip term="subagent" /></th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.model}>
              <td className="mono">{shortModel(r.model)}</td>
              <td className="w-bar"><span className="bar-cell"><InlineBar frac={r.share / max} /><span className="num dim">{fmtPct(r.share)}</span></span></td>
              <td className="r num">{fmtNum(r.weightedTokens)}</td>
              <td className="r num">{fmtNum(r.calls)}</td>
              <td className="r num">{r.calls ? fmtPct(r.subagentCalls / r.calls) : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

export function ToolsPanel({ ins }: { ins: Insights }) {
  const rows = ins.tools.slice(0, 10);
  const rest = ins.tools.slice(10);
  const top = rows[0];
  const max = Math.max(1e-9, ...rows.map((r) => r.share));
  const errTool = [...ins.tools].filter((t) => t.calls >= 5).sort((a, b) => b.errorRate - a.errorRate)[0];
  const take = !top ? "No tool calls in range." : (
    <>
      <b className="mono">{top.name}</b> adds <b className="num">{fmtPct(top.share)}</b> of tool-attributed tokens; its p90 result is <b className="num">{fmtNum(top.p90ResultChars)}</b> chars.
      {errTool && errTool.errorRate >= 0.1 && <> <b className="mono">{errTool.name}</b> fails {fmtPct(errTool.errorRate)} of the time.</>}
    </>
  );
  return (
    <Panel question="Which tools fill my context?" takeaway={take} tip={["attributed", "context"]} collapse="ov.tools">
      <table className="grid-table">
        <thead><tr>
          <th>Tool</th><th className="w-bar">Share of attributed tokens<Tip term="attributed" /></th><th className="r">Calls</th>
          <th className="r">Errors</th><th className="r" title="Average size of the tool result, in characters">Avg result</th><th className="r">p90 result<Tip term="p90" /></th>
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.name}>
              <td className="mono trunc" title={r.name}>{r.name}</td>
              <td className="w-bar"><span className="bar-cell"><InlineBar frac={r.share / max} /><span className="num dim">{fmtPct(r.share)}</span></span></td>
              <td className="r num">{fmtNum(r.calls)}</td>
              <td className={`r num${r.errorRate >= 0.1 ? " flag" : ""}`}>{r.errorRate >= 0.1 && <span className="flag-mark" aria-label="high">!</span>}{fmtPct(r.errorRate)}</td>
              <td className="r num">{fmtNum(r.avgResultChars)}</td>
              <td className={`r num${r.p90ResultChars > 15000 ? " flag" : ""}`}>{fmtNum(r.p90ResultChars)}</td>
            </tr>
          ))}
          {rest.length > 0 && (
            <tr className="dim"><td colSpan={6}>+ {rest.length} more tools, {fmtPct(rest.reduce((s, r) => s + r.share, 0))} combined</td></tr>
          )}
        </tbody>
      </table>
    </Panel>
  );
}

export function SubagentsPanel({ ins }: { ins: Insights }) {
  const rows = ins.subagents;
  const max = Math.max(1, ...rows.map((r) => r.avgTokens));
  const subTotal = rows.reduce((s, r) => s + r.totalTokens, 0);
  const top = rows[0];
  const take = !top ? "No subagent runs in range. Subagents keep exploration out of your main context; consider them for broad searches." : (
    <>
      Subagents used <b className="num">{fmtPct(subTotal / Math.max(1, ins.totals.totalTokens))}</b> of all tokens across {ins.totals.subagentRuns} runs.{" "}
      <b>{top.agentType}</b> costs <b className="num">{fmtNum(top.avgTokens)}</b> per run and returns ~<b className="num">{fmtNum(top.returnedChars)}</b> chars
      {top.returnedChars > 0 && <> ({fmtNum(top.avgTokens / top.returnedChars)} tokens per char returned)</>}.
    </>
  );
  return (
    <Panel question="Are my subagents worth it?" takeaway={take} tip="subagent" collapse="ov.subagents">
      {rows.length > 0 && (
        <table className="grid-table">
          <thead><tr>
            <th>Type</th><th className="r">Runs</th><th className="w-bar">Avg tokens / run</th><th className="r">Avg tools</th>
            <th className="r">Avg time</th><th className="r">Returned<Tip term="returned" /></th><th>Models</th>
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.agentType}>
                <td className="trunc" title={r.agentType}>{r.agentType}</td>
                <td className="r num">{r.runs}</td>
                <td className="w-bar"><span className="bar-cell"><InlineBar frac={r.avgTokens / max} tone="s2" /><span className="num dim">{fmtNum(r.avgTokens)}</span></span></td>
                <td className="r num">{r.avgToolCalls.toFixed(1)}</td>
                <td className="r num">{fmtDuration(r.avgDurationMs)}</td>
                <td className="r num">{fmtNum(r.returnedChars)}</td>
                <td className="mono small" title={r.models.join(", ")}>{[...new Set(r.models.map(modelFamily))].join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
