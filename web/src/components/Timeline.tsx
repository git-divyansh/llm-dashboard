import { useEffect, useMemo, useRef, useState } from "react";
import type { LlmCall, SessionDetail, Subagent, ToolCall } from "../types.ts";
import { fmtDuration, fmtNum, fmtTime, shortModel, usageTotal } from "../format.ts";
import { prefersReducedMotion } from "../hooks.ts";
import { Termed } from "./Tip.tsx";

const PAGE = 500;

type Item =
  | { kind: "llm"; c: LlmCall; t: number }
  | { kind: "tool"; tc: ToolCall; t: number; child: string | null }
  | { kind: "orphan"; a: Subagent; t: number };

export interface TimeRange { from: number; to: number; label: string }

type Row = { item: Item; depth: number; agentId: string | null; groupId: string | null; open: boolean; childCount: number };

export function Timeline({ d, highlight, highlightKey, range, live = false }: { d: SessionDetail; highlight: Set<string> | null; highlightKey: string | null; range?: TimeRange | null; live?: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [limit, setLimit] = useState(PAGE);
  const [showLlm, setShowLlm] = useState(true);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [follow, setFollow] = useState(true);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  const bodyRef = useRef<HTMLDivElement>(null);
  const seen = useRef<{ id: string; ids: Set<string> } | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const following = live && follow;

  useEffect(() => {
    setExpanded(new Set());
    setLimit(PAGE);
    setFresh(new Set());
  }, [d.sessionId]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const scrollToEnd = () => requestAnimationFrame(() => {
    const el = bodyRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });

  // Mark events that arrived since the last refresh; they get a brief highlight.
  useEffect(() => {
    const ids = [...d.llm.map((c) => c.id), ...d.tools.map((t) => t.id)];
    const prev = seen.current;
    if (!prev || prev.id !== d.sessionId) {
      seen.current = { id: d.sessionId, ids: new Set(ids) };
      if (following) scrollToEnd();
      return;
    }
    const added = ids.filter((x) => !prev.ids.has(x));
    if (!added.length) return;
    for (const x of added) prev.ids.add(x);
    if (!live) return;
    setFresh((f) => new Set([...f, ...added]));
    timers.current.push(setTimeout(() => setFresh((f) => {
      const n = new Set(f);
      for (const x of added) n.delete(x);
      return n;
    }), 2600));
    if (following && !highlight) scrollToEnd();
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps

  const model = useMemo(() => buildModel(d), [d]);

  // Expand groups that contain highlighted refs.
  useEffect(() => {
    if (!highlight || highlight.size === 0) return;
    const toOpen = new Set<string>();
    const openChain = (agentId: string | null) => {
      let a = agentId;
      let guard = 0;
      while (a && guard++ < 50) {
        const parentTool = model.parentToolOfAgent.get(a);
        if (!parentTool) break;
        toOpen.add(parentTool);
        a = model.toolById.get(parentTool)?.agentId ?? null;
      }
    };
    for (const ref of highlight) {
      const tool = model.toolById.get(ref);
      if (tool) openChain(tool.agentId);
      const call = model.llmById.get(ref);
      if (call) openChain(call.agentId);
      if (model.parentToolOfAgent.has(ref)) openChain(model.toolById.get(model.parentToolOfAgent.get(ref)!)?.agentId ?? null);
    }
    if (toOpen.size) setExpanded((prev) => new Set([...prev, ...toOpen]));
  }, [highlight, model]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (agentId: string | null, depth: number) => {
      for (const it of model.itemsByAgent.get(agentId ?? "") ?? []) {
        if (depth === 0 && range && (it.t < range.from || it.t >= range.to)) continue;
        if (it.kind === "llm" && !showLlm) continue;
        if (errorsOnly && !(it.kind === "tool" && (it.tc.isError || it.child))) continue;
        const groupId = it.kind === "tool" && it.child ? it.tc.id : it.kind === "orphan" ? `orphan:${it.a.agentId}` : null;
        const child = it.kind === "tool" ? it.child : it.kind === "orphan" ? it.a.agentId : null;
        const open = groupId ? expanded.has(groupId) : false;
        const childCount = child ? (model.itemsByAgent.get(child)?.length ?? 0) : 0;
        out.push({ item: it, depth, agentId, groupId, open, childCount });
        if (child && open) walk(child, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [model, expanded, showLlm, errorsOnly, range]);

  const isHl = (r: Row): boolean => {
    if (!highlight) return false;
    const it = r.item;
    if (it.kind === "llm") return highlight.has(it.c.id) || (r.agentId != null && highlight.has(r.agentId));
    if (it.kind === "tool") return highlight.has(it.tc.id) || (it.child != null && highlight.has(it.child)) || (r.agentId != null && highlight.has(r.agentId));
    return highlight.has(it.a.agentId);
  };

  // Make sure the first highlighted row is rendered and scrolled into view.
  useEffect(() => {
    if (!highlight) return;
    const idx = rows.findIndex(isHl);
    const need = idx < 0 ? 0 : following ? rows.length - idx : idx + 1;
    if (need > limit) setLimit(Math.ceil(need / PAGE) * PAGE);
    requestAnimationFrame(() => {
      bodyRef.current?.querySelector(".tl-row.hl")?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }, [highlightKey, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const groupIds = useMemo(() => [...model.groupIds], [model]);
  const agentLabel = (id: string | null) => (id ? model.agentById.get(id)?.agentType ?? "subagent" : "main");

  const isFresh = (r: Row): boolean => {
    if (!fresh.size) return false;
    const it = r.item;
    return it.kind === "llm" ? fresh.has(it.c.id) : it.kind === "tool" ? fresh.has(it.tc.id) : false;
  };
  const visible = following && rows.length > limit ? rows.slice(rows.length - limit) : rows.slice(0, limit);

  if (d.llm.length === 0 && d.tools.length === 0) return <div className="muted-box">No events recorded.</div>;

  return (
    <div className="timeline">
      <div className="tl-controls">
        <label className="toggle"><input type="checkbox" checked={showLlm} onChange={(e) => setShowLlm(e.target.checked)} /> LLM calls</label>
        <label className="toggle"><input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} /> Errors only</label>
        {live && (
          <label className="toggle toggle-live" title="Keep the newest events in view as they arrive">
            <input type="checkbox" checked={follow} onChange={(e) => { setFollow(e.target.checked); if (e.target.checked) scrollToEnd(); }} /> Follow new events
          </label>
        )}
        {groupIds.length > 0 && (
          <>
            <button className="btn btn-small" onClick={() => setExpanded(new Set(groupIds))}>Expand all subagents</button>
            <button className="btn btn-small" onClick={() => setExpanded(new Set())}>Collapse all</button>
          </>
        )}
        <span className="dim tl-count">{rows.length.toLocaleString()} rows</span>
      </div>
      <div className="tl-table" role="table" ref={bodyRef}>
        <div className="tl-row tl-header" role="row">
          <span role="columnheader">Time</span>
          <span role="columnheader">Agent</span>
          <span role="columnheader">Event</span>
          <span role="columnheader">Detail</span>
          <span role="columnheader" className="r">Duration</span>
          <span role="columnheader" className="r"><Termed term={["total", "attributed"]} title="In this table" text="LLM rows show total tokens of the call. Tool rows show attributed tokens.">Tokens</Termed></span>
        </div>
        {visible.map((r) => (
          <TimelineRow key={rowKey(r)} r={r} hl={isHl(r)} fresh={isFresh(r)} agentLabel={agentLabel} model={model} onToggle={toggle} />
        ))}
      </div>
      {rows.length > limit && (
        <div className="tl-more">
          <button className="btn" onClick={() => setLimit((l) => l + PAGE)}>Show {Math.min(PAGE, rows.length - limit)} more</button>
          <span className="dim">showing {following ? "last " : ""}{limit.toLocaleString()} of {rows.length.toLocaleString()}</span>
        </div>
      )}
    </div>
  );
}

function rowKey(r: Row): string {
  const it = r.item;
  return it.kind === "llm" ? `l:${it.c.id}:${r.agentId}` : it.kind === "tool" ? `t:${it.tc.id}` : `o:${it.a.agentId}`;
}

function TimelineRow({ r, hl, fresh, agentLabel, model, onToggle }: {
  r: Row; hl: boolean; fresh: boolean; agentLabel: (id: string | null) => string; model: Model; onToggle: (id: string) => void;
}) {
  const it = r.item;
  const indent = { paddingLeft: `${r.depth * 18 + 4}px` };
  const cls = `tl-row${hl ? " hl" : ""}${fresh ? " is-new" : ""}${r.depth ? " nested" : ""} kind-${it.kind}`;
  const caret = r.groupId ? (
    <button className="caret" onClick={() => onToggle(r.groupId!)} aria-expanded={r.open} aria-label={r.open ? "Collapse subagent" : "Expand subagent"}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className={r.open ? "rot" : undefined}><path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
    </button>
  ) : <span className="caret-sp" />;

  if (it.kind === "llm") {
    const c = it.c;
    return (
      <div className={cls} role="row">
        <span className="mono dim">{fmtTime(c.timestamp)}</span>
        <span className="agent-cell" title={r.agentId ?? "main thread"}>{agentLabel(r.agentId)}</span>
        <span className="ev-cell" style={indent}><span className="caret-sp" /><span className="kind-badge llm">llm</span> <span className="dim">{shortModel(c.model)}</span></span>
        <span className="detail-cell dim">
          ctx {fmtNum(c.contextTokens)} · in {fmtNum(c.usage.input)} · cw {fmtNum(c.usage.cacheCreation)} · cr {fmtNum(c.usage.cacheRead)} · out {fmtNum(c.usage.output)}
          {c.stopReason && c.stopReason !== "tool_use" ? ` · ${c.stopReason}` : ""}
        </span>
        <span className="r num dim">–</span>
        <span className="r num">{fmtNum(usageTotal(c.usage))}</span>
      </div>
    );
  }
  if (it.kind === "orphan") {
    const a = it.a;
    return (
      <div className={`${cls} group`} role="row">
        <span className="mono dim">{fmtTime(a.startedAt)}</span>
        <span className="agent-cell">{agentLabel(r.agentId)}</span>
        <span className="ev-cell" style={indent}>{caret}<span className="kind-badge agent">{a.agentType}</span></span>
        <span className="detail-cell">{a.description || a.agentId} <span className="dim">({r.childCount} events, parent unknown)</span></span>
        <span className="r num">{a.startedAt && a.endedAt ? fmtDuration(Date.parse(a.endedAt) - Date.parse(a.startedAt)) : "–"}</span>
        <span className="r num">{fmtNum(a.totalTokens)}</span>
      </div>
    );
  }
  const tc = it.tc;
  const sub = it.child ? model.agentById.get(it.child) : undefined;
  return (
    <div className={`${cls}${r.groupId ? " group" : ""}`} role="row">
      <span className="mono dim">{fmtTime(tc.timestamp)}</span>
      <span className="agent-cell" title={r.agentId ?? "main thread"}>{agentLabel(r.agentId)}</span>
      <span className="ev-cell" style={indent}>
        {caret}
        <span className="tool-name">{tc.name}</span>
        {tc.isError && <span className="err-badge">err</span>}
      </span>
      <span className="detail-cell" title={tc.inputSummary}>
        {sub && <span className="kind-badge agent">{sub.agentType}</span>} {tc.inputSummary}
        {r.groupId && <span className="dim"> · {r.childCount} events{sub ? ` · ${fmtNum(sub.totalTokens)} tok in subagent` : ""}</span>}
        {!r.groupId && tc.resultChars > 0 && <span className="dim"> · {fmtNum(tc.resultChars)} chars</span>}
      </span>
      <span className="r num">{fmtDuration(tc.durationMs)}</span>
      <span className="r num">{fmtNum(tc.attributedTokens)}</span>
    </div>
  );
}

interface Model {
  itemsByAgent: Map<string, Item[]>; // "" = main thread
  toolById: Map<string, ToolCall>;
  llmById: Map<string, LlmCall>;
  agentById: Map<string, Subagent>;
  parentToolOfAgent: Map<string, string>;
  groupIds: Set<string>;
}

function buildModel(d: SessionDetail): Model {
  const toolById = new Map(d.tools.map((t) => [t.id, t]));
  const llmById = new Map(d.llm.map((c) => [c.id, c]));
  const agentById = new Map(d.agents.map((a) => [a.agentId, a]));
  const parentToolOfAgent = new Map<string, string>();
  for (const a of d.agents) if (a.parentToolUseId && toolById.has(a.parentToolUseId)) parentToolOfAgent.set(a.agentId, a.parentToolUseId);
  for (const t of d.tools) if (t.subagentId) parentToolOfAgent.set(t.subagentId, t.id);
  const childOfTool = new Map<string, string>();
  for (const [agent, tool] of parentToolOfAgent) childOfTool.set(tool, agent);

  const itemsByAgent = new Map<string, Item[]>();
  const push = (agentId: string | null, it: Item) => {
    const k = agentId ?? "";
    const arr = itemsByAgent.get(k) ?? [];
    arr.push(it);
    itemsByAgent.set(k, arr);
  };
  const time = (s: string | null) => {
    const t = s ? Date.parse(s) : NaN;
    return Number.isNaN(t) ? 0 : t;
  };
  for (const c of d.llm) push(c.agentId, { kind: "llm", c, t: time(c.timestamp) });
  for (const tc of d.tools) push(tc.agentId, { kind: "tool", tc, t: time(tc.timestamp), child: childOfTool.get(tc.id) ?? null });

  // Subagents whose spawning tool isn't known: show at top level.
  const known = new Set(itemsByAgent.keys());
  for (const a of d.agents) {
    if (!parentToolOfAgent.has(a.agentId)) {
      const items = itemsByAgent.get(a.agentId);
      const t = a.startedAt ? time(a.startedAt) : items ? Math.min(...items.map((i) => i.t)) : 0;
      push(null, { kind: "orphan", a, t });
    }
  }
  // Events for agentIds that have no Subagent record and no parent.
  for (const k of known) {
    if (k === "" || agentById.has(k) || parentToolOfAgent.has(k)) continue;
    const items = itemsByAgent.get(k)!;
    const a: Subagent = {
      agentId: k, agentType: "subagent", description: "", model: null, parentToolUseId: null,
      startedAt: null, endedAt: null, usage: { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 },
      totalTokens: 0, llmCalls: 0, toolCalls: 0,
    };
    push(null, { kind: "orphan", a, t: Math.min(...items.map((i) => i.t)) });
  }

  const rank = (i: Item) => (i.kind === "llm" ? 0 : 1);
  for (const arr of itemsByAgent.values()) arr.sort((a, b) => a.t - b.t || rank(a) - rank(b));

  const groupIds = new Set<string>();
  for (const [agent, tool] of parentToolOfAgent) if (itemsByAgent.has(agent)) groupIds.add(tool);
  for (const a of d.agents) if (!parentToolOfAgent.has(a.agentId)) groupIds.add(`orphan:${a.agentId}`);
  for (const k of known) if (k !== "" && !agentById.has(k) && !parentToolOfAgent.has(k)) groupIds.add(`orphan:${k}`);
  return { itemsByAgent, toolById, llmById, agentById, parentToolOfAgent, groupIds };
}
