import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Project, SessionSummary } from "../types.ts";
import type { ConnState } from "../api.ts";
import { fmtNum, fmtRelative, projectLabel, weighted } from "../format.ts";
import { useTick } from "../hooks.ts";
import { Tip } from "./Tip.tsx";
import { ActivityLine, LiveDot, describeActivity } from "./Live.tsx";

export const ALL_PROJECTS = "__all__";

interface Props {
  projects: Project[] | null;
  projectsError: string | null;
  project: string | undefined;
  onProject: (p: string) => void;
  sessions: SessionSummary[] | null;
  sessionsError: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  conn: ConnState;
  mock: boolean;
  filterRef: RefObject<HTMLInputElement | null>;
  onMerge: (into: string, dirs: string[]) => void;
  onUnmerge: (projectDir: string) => void;
}

export function Sidebar(p: Props) {
  useTick(30_000);
  const [q, setQ] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const showProject = p.project === ALL_PROJECTS;
  const labelFor = (dir: string) => p.projects?.find((x) => x.projectDirs.includes(dir) || x.projectDir === dir)?.name ?? projectLabel(dir, null);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? p.sessions?.filter((x) => x.title.toLowerCase().includes(s) || x.sessionId.startsWith(s)) ?? null : p.sessions;
  }, [p.sessions, q]);
  const totalSessions = p.projects?.reduce((s, x) => s + x.sessions, 0) ?? 0;

  return (
    <aside className="sidebar" aria-label="Projects and sessions">
      <div className="brand">
        <span className="brand-mark" aria-hidden>
          <svg width="14" height="14" viewBox="0 0 14 14"><path d="M1 12h2V7H1zM5 12h2V2H5zM9 12h2V5H9z" fill="currentColor" /><path d="M0 13.25h14" stroke="currentColor" strokeWidth="1" /></svg>
        </span>
        <span className="brand-name">llm-dashboard</span>
        <span className={`conn conn-${p.mock ? "mock" : p.conn}`} title={p.mock ? "Mock data (?mock=1)" : connTitle(p.conn)}>
          <i aria-hidden />{p.mock ? "mock" : p.conn === "open" ? "live" : p.conn === "connecting" ? "connecting" : "offline"}
        </span>
      </div>

      <div className="side-section">
        <div className="side-label">Projects</div>
        {p.projectsError && <div className="side-error">{p.projectsError}</div>}
        <ul className="proj-list" aria-label="Projects">
          <li className={`proj-row${p.project === ALL_PROJECTS ? " on" : ""}`}>
            <button className="proj" aria-current={p.project === ALL_PROJECTS ? "true" : undefined} onClick={() => p.onProject(ALL_PROJECTS)}>
              <span className="proj-name">All projects</span>
            </button>
            <span className="num dim proj-count">{totalSessions || ""}</span>
            <span className="proj-menu-sp" />
          </li>
          {p.projects?.map((pr) => (
            <ProjectRow key={pr.id} pr={pr} on={p.project === pr.id} others={p.projects!.filter((x) => x.id !== pr.id)}
              onSelect={() => p.onProject(pr.id)} onMerge={p.onMerge} onUnmerge={p.onUnmerge} />
          ))}
        </ul>
      </div>

      <div className="side-section grow">
        <div className="side-label">
          Sessions
          <input ref={p.filterRef} className="side-filter" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter  /" aria-label="Filter sessions"
            onKeyDown={(e) => {
              if (e.key === "Escape") { setQ(""); e.currentTarget.blur(); }
              if (e.key === "ArrowDown") { (listRef.current?.querySelector("button") as HTMLButtonElement | null)?.focus(); e.preventDefault(); }
            }} />
        </div>
        <div className="session-list" role="listbox" aria-label="Sessions" ref={listRef}>
          {p.sessionsError && <div className="side-error">{p.sessionsError}</div>}
          {shown === null && !p.sessionsError && <div className="side-muted">Loading sessions…</div>}
          {shown?.length === 0 && <div className="side-muted">{q ? "No matching sessions." : "No sessions in this project yet."}</div>}
          {shown?.map((s) => (
            <button
              key={s.sessionId}
              role="option"
              aria-selected={s.sessionId === p.selectedId}
              className={`session-item${s.sessionId === p.selectedId ? " on" : ""}${s.isLive ? " is-live" : ""}`}
              onClick={() => p.onSelect(s.sessionId)}
              title={s.title}
            >
              <span className="session-title">
                {s.isLive && <span className="live-tag"><LiveDot tone={describeActivity(s.activity).tone} />live</span>}
                {s.title || <em>(untitled)</em>}
              </span>
              {s.isLive && <span className="session-act"><ActivityLine a={s.activity} /></span>}
              <span className="session-meta">
                <span>{fmtRelative(s.endedAt ?? s.startedAt)}</span>
                <span className="num">{fmtNum(weighted(s.usage))}</span>
                {s.subagents > 0 && <span>{s.subagents} sub</span>}
                {showProject && <span className="session-proj">{labelFor(s.projectDir)}</span>}
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="side-foot">
        <span>Reads <span className="mono">~/.claude/projects</span> locally. Adds zero tokens to your sessions.</span>
        <span className="keys"><kbd>o</kbd> overview <kbd>s</kbd> session <kbd>j</kbd><kbd>k</kbd> next/prev <kbd>/</kbd> filter</span>
      </div>
    </aside>
  );
}

function ProjectRow({ pr, on, others, onSelect, onMerge, onUnmerge }: {
  pr: Project; on: boolean; others: Project[]; onSelect: () => void;
  onMerge: (into: string, dirs: string[]) => void; onUnmerge: (dir: string) => void;
}) {
  const n = pr.projectDirs.length;
  const how = pr.mergedBy === "git-remote" ? "same git remote" : pr.mergedBy === "git-root-commit" ? "same git history" : pr.mergedBy === "manual" ? "merged by you" : null;
  return (
    <li className={`proj-row${on ? " on" : ""}`}>
      <button className="proj" aria-current={on ? "true" : undefined} onClick={onSelect} title={pr.cwd ?? pr.projectDir}>
        {pr.isLive && <LiveDot />}
        <span className="proj-name">{pr.name || projectLabel(pr.projectDir, pr.cwd)}</span>
      </button>
      {n > 1 && (
        <Tip label={`${n} folders merged into ${pr.name}`} title={`${n} folders, one project${how ? ` (${how})` : ""}`}
          text={<span className="hint-list">{pr.projectDirs.map((d, i) => <span key={d} className="mono">{pr.cwds[i] ?? d}</span>)}</span>}>
          <span className="proj-dirs">{n}&nbsp;dirs</span>
        </Tip>
      )}
      <span className="num dim proj-count">{pr.sessions}</span>
      <ProjectMenu pr={pr} others={others} onMerge={onMerge} onUnmerge={onUnmerge} />
    </li>
  );
}

function ProjectMenu({ pr, others, onMerge, onUnmerge }: { pr: Project; others: Project[]; onMerge: (into: string, dirs: string[]) => void; onUnmerge: (dir: string) => void }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !btn.current || !menu.current) return;
    const r = btn.current.getBoundingClientRect();
    const m = menu.current;
    const top = Math.min(r.bottom + 4, window.innerHeight - m.offsetHeight - 8);
    m.style.top = `${Math.max(8, top)}px`;
    m.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8))}px`;
    m.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    const onScroll = (e: Event) => { if (!menu.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const close = (focus = true) => {
    setOpen(false);
    if (focus) btn.current?.focus();
  };
  const onKey = (e: React.KeyboardEvent) => {
    const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1]?.focus(); }
    else if (e.key === "Tab") close(false);
  };
  const dirLabel = (i: number) => {
    const c = pr.cwds[i];
    return c ? c.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : pr.projectDirs[i];
  };

  return (
    <>
      <button ref={btn} type="button" className={`proj-menu-btn${open ? " is-open" : ""}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={`Project options for ${pr.name}`} onClick={() => setOpen((o) => !o)}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><circle cx="2.5" cy="6" r="1.1" fill="currentColor" /><circle cx="6" cy="6" r="1.1" fill="currentColor" /><circle cx="9.5" cy="6" r="1.1" fill="currentColor" /></svg>
      </button>
      {open && (
        <div ref={menu} className="menu" role="menu" aria-label={`${pr.name} options`} onKeyDown={onKey}>
          {pr.projectDirs.length > 1 && (
            <>
              <div className="menu-label">Unmerge folder</div>
              {pr.projectDirs.map((d, i) => (
                <button key={d} type="button" role="menuitem" className="menu-item" title={pr.cwds[i] ?? d}
                  onClick={() => { close(); onUnmerge(d); }}>
                  <span className="mono">{dirLabel(i)}</span>{d === pr.projectDir && <span className="dim"> (current)</span>}
                </button>
              ))}
            </>
          )}
          <div className="menu-label">Merge into</div>
          {others.length === 0 && <div className="menu-empty dim">No other projects</div>}
          {others.map((o) => (
            <button key={o.id} type="button" role="menuitem" className="menu-item" title={`Treat ${pr.name} as part of ${o.name} (e.g. after a rename)`}
              onClick={() => { close(); onMerge(o.id, pr.projectDirs); }}>
              {o.name} <span className="dim num">{o.sessions}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function connTitle(c: ConnState): string {
  if (c === "open") return "Connected to live updates";
  if (c === "connecting") return "Connecting to live updates…";
  return "Live updates disconnected; retrying";
}
