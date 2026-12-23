import { useEffect, useState } from "react";
import type { MergeSuggestion, Project } from "../types.ts";
import { Tip } from "./Tip.tsx";
import { projectLabel } from "../format.ts";

/** "These look like the same project after a rename" — one row per suggestion. */
export function MergeBanner({ suggestions, projects, error, onMerge, onDismiss, onClearError }: {
  suggestions: MergeSuggestion[];
  projects: Project[] | null;
  error: string | null;
  onMerge: (into: string, dirs: string[]) => void;
  onDismiss: (projectIds: string[]) => void;
  onClearError: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setBusy(null), [suggestions, error]);
  const byId = new Map((projects ?? []).map((p) => [p.id, p]));
  const rows = suggestions
    .map((s) => ({ s, ps: s.projectIds.map((id) => byId.get(id)).filter((p): p is Project => !!p) }))
    .filter((r) => r.ps.length >= 2);
  if (!rows.length && !error) return null;

  return (
    <div className="merge-banners">
      {error && (
        <div className="notice notice-error" role="alert">
          <span>Could not update projects: {error}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onClearError}>Dismiss</button>
        </div>
      )}
      {rows.map(({ s, ps }) => {
        const key = s.projectIds.join("|");
        // Keep the most recently active project; fold the others' folders into it.
        const into = [...ps].sort((a, b) => (b.lastActivity ?? "").localeCompare(a.lastActivity ?? ""))[0];
        const dirs = ps.filter((p) => p.id !== into.id).flatMap((p) => p.projectDirs);
        const sessions = ps.reduce((n, p) => n + p.sessions, 0);
        const dupe = new Set(ps.map((p) => p.name)).size < ps.length;
        const label = (p: Project) => (dupe ? projectLabel(p.projectDir, p.cwd) : p.name);
        return (
          <div key={key} className="notice" role="region" aria-label="Possible renamed project">
            <span className="notice-text">
              These look like the same project after a rename:{" "}
              {ps.map((p, i) => (
                <span key={p.id}>
                  {i > 0 && (i === ps.length - 1 ? " and " : ", ")}
                  <b title={p.cwd ?? p.projectDir}>{label(p)}</b>
                  <span className="dim num"> ({p.sessions})</span>
                </span>
              ))}
              <Tip title={s.confidence === "high" ? "Strong match" : "Likely match"}
                text={<>{s.reason.replace(/\.\s*$/, "")}. Merging shows all {sessions} sessions under <b>{into.name}</b>. Nothing is moved or deleted on disk, and you can unmerge a folder later from the project menu.</>} />
            </span>
            <span className="notice-actions">
              <button type="button" className="btn btn-small btn-primary" disabled={busy === key}
                onClick={() => { setBusy(key); onMerge(into.id, dirs); }}>
                Merge into {into.name}
              </button>
              <button type="button" className="btn btn-small" disabled={busy === key}
                onClick={() => { setBusy(key); onDismiss(s.projectIds); }}>
                Not the same
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}
