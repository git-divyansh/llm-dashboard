import type { Finding, FindingKind } from "../types.ts";
import { code, plain } from "../text.tsx";
import { CopyButton } from "./CopyButton.tsx";

const ORDER: FindingKind[] = ["expensive", "context-bloat", "retry-loop"];
const LABEL: Record<FindingKind, string> = {
  expensive: "Expensive",
  "context-bloat": "Context bloat",
  "retry-loop": "Retry loops",
};
const SEV_RANK = { high: 0, warn: 1, info: 2 } as const;

export function Findings({ findings, activeKey, onSelect }: {
  findings: Finding[];
  activeKey: string | null;
  onSelect: (key: string, refs: string[]) => void;
}) {
  if (!findings.length) return <div className="muted-box">No issues detected in this session.</div>;
  const kinds = [...ORDER, ...[...new Set(findings.map((f) => f.kind))].filter((k) => !ORDER.includes(k))];
  return (
    <div className="findings">
      {kinds.map((kind) => {
        const items = findings
          .map((f, i) => ({ f, key: `finding:${i}` }))
          .filter((x) => x.f.kind === kind)
          .sort((a, b) => SEV_RANK[a.f.severity] - SEV_RANK[b.f.severity]);
        if (!items.length) return null;
        return (
          <div key={kind} className="finding-group">
            <div className="finding-group-label">{LABEL[kind] ?? kind}</div>
            {items.map(({ f, key }) => {
              const refs = f.refs.filter(Boolean);
              const active = activeKey === key;
              return (
                <div key={key} className={`finding sev-${f.severity}${active ? " active" : ""}`}>
                  <button
                    type="button"
                    className="finding-main"
                    onClick={() => onSelect(key, refs)}
                    aria-pressed={active}
                    title={refs.length ? "Click to highlight related rows in the timeline" : undefined}
                  >
                    <span className="finding-head">
                      <span className={`sev-badge sev-${f.severity}`}>{f.severity}</span>
                      <span className="finding-title">{f.title}</span>
                      {refs.length > 0 && <span className="finding-refs">{refs.length} ref{refs.length > 1 ? "s" : ""}</span>}
                    </span>
                    <span className="finding-detail">{f.detail}</span>
                  </button>
                  <div className="finding-suggestion">
                    <b>Try:</b>
                    <span className="finding-suggestion-text">{code(f.suggestion)}</span>
                    <CopyButton text={plain(f.suggestion)} what="suggestion" />
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
