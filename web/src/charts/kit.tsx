// Small hand-rolled chart kit: scales, tooltip, chart frame with table view.
import { useId, useState, type ReactNode } from "react";
import type { Term } from "../glossary.ts";
import { Tip as HintTip } from "../components/Tip.tsx";
import { useStoredOpen } from "../hooks.ts";

export function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Ticks 0..max with ~n steps; returns [ticks, top]. */
export function ticks(max: number, n = 4): [number[], number] {
  const step = niceStep((max || 1) / n);
  const top = Math.max(step, Math.ceil((max || 1) / step) * step);
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(v);
  return [out, top];
}

export interface TipState { x: number; y: number; content: ReactNode }

/** Tooltip positioned inside a `.chart-wrap` (position: relative). Flips near the right edge. */
export function ChartTip({ tip, width }: { tip: TipState | null; width: number }) {
  if (!tip) return null;
  const W = 240;
  const left = tip.x + 14 + W > width ? Math.max(0, tip.x - 14 - W) : tip.x + 14;
  return (
    <div className="tip" style={{ left, top: Math.max(0, tip.y - 12) }} role="status">
      {tip.content}
    </div>
  );
}

export function TipRow({ label, value, swatch, strong }: { label: string; value: ReactNode; swatch?: string; strong?: boolean }) {
  return (
    <div className="tip-row">
      <span className="tip-label">{swatch && <i className="key-line" style={{ background: swatch }} />}{label}</span>
      <span className={`tip-val num${strong ? " strong" : ""}`}>{value}</span>
    </div>
  );
}

export interface Column<R> {
  key: string;
  label: string;
  align?: "left" | "right";
  render: (r: R) => ReactNode;
  tip?: Term | Term[];
}

export function DataTable<R>({ columns, rows, rowKey, caption }: { columns: Column<R>[]; rows: R[]; rowKey: (r: R, i: number) => string; caption?: string }) {
  return (
    <div className="table-scroll">
      <table className="data-table">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr>{columns.map((c) => <th key={c.key} className={c.align === "right" ? "r" : undefined} scope="col">{c.label}{c.tip && <HintTip term={c.tip} />}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={rowKey(r, i)}>{columns.map((c) => <td key={c.key} className={c.align === "right" ? "r num" : undefined}>{c.render(r)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A chart panel. Title is the question the chart answers; the takeaway is one
 * computed sentence. `table` renders the same data as a table (toggle).
 * `collapse` (a storage key) makes the body collapsible; closed unless `defaultOpen`.
 */
export function Panel({ question, takeaway, children, table, aside, className, legend, tip, collapse, defaultOpen = false }: {
  question: string;
  takeaway?: ReactNode;
  children: ReactNode;
  table?: () => ReactNode;
  aside?: ReactNode;
  className?: string;
  legend?: ReactNode;
  tip?: Term | Term[];
  collapse?: string;
  defaultOpen?: boolean;
}) {
  const [showTable, setShowTable] = useState(false);
  const [open, setOpen] = useStoredOpen(collapse, defaultOpen);
  const id = useId();
  const bodyId = `${id}-body`;
  const shown = !collapse || open;
  return (
    <section className={`panel${className ? ` ${className}` : ""}${shown ? "" : " is-collapsed"}`} aria-labelledby={id}>
      <header className="panel-head">
        <div className="panel-titles">
          <h3 id={id} className="panel-q">{question}{tip && <HintTip term={tip} />}</h3>
          {takeaway && <p className="panel-take">{takeaway}</p>}
        </div>
        <div className="panel-tools">
          {shown && aside}
          {collapse && (
            <button type="button" className="btn btn-ghost btn-xs details-btn" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
              <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden className={open ? "rot" : undefined}><path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
              {open ? "Hide details" : "Show details"}
            </button>
          )}
          {shown && table && (
            <button className="btn btn-ghost btn-xs" aria-pressed={showTable} onClick={() => setShowTable((v) => !v)} title="Show the data as a table">
              {showTable ? "Chart" : "Table"}
            </button>
          )}
        </div>
      </header>
      {shown && (
        <div id={bodyId}>
          {legend && !showTable && <div className="legend-row">{legend}</div>}
          {showTable && table ? table() : children}
        </div>
      )}
    </section>
  );
}

export function LegendItem({ color, label, kind = "rect" }: { color: string; label: string; kind?: "rect" | "line" | "dash" | "dot" }) {
  return (
    <span className="legend-item">
      <i className={`key key-${kind}`} style={kind === "dash" ? { borderColor: color } : { background: color }} />
      {label}
    </span>
  );
}

/** Rounded-end bar path: square at baseline (bottom), 4px rounded top. */
export function colPath(x: number, y: number, w: number, h: number, r = 3): string {
  if (h <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}
