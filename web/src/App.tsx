import { useCallback, useEffect, useRef, useState } from "react";
import type { Insights, LiveEvent, MergeSuggestion, Project, SessionDetail, SessionSummary, UsageStatus } from "./types.ts";
import {
  HttpError, MOCK, dismissSuggestion, fetchInsights, fetchProjects, fetchSession, fetchSessions, fetchSuggestions, fetchUsage,
  mergeProjects, subscribeEvents, unmergeDir, type ConnState,
} from "./api.ts";
import { useThrottled } from "./hooks.ts";
import { LiveStrip } from "./components/Live.tsx";
import { MergeBanner } from "./components/MergeBanner.tsx";
import { Sidebar, ALL_PROJECTS } from "./components/Sidebar.tsx";
import { UsageMeter } from "./components/UsageMeter.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { Overview, RANGES } from "./components/Overview.tsx";

type Tab = "overview" | "session";
type Theme = "system" | "light" | "dark";

function parseHash(): { tab: Tab; id: string | null } {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  if (h.startsWith("session")) return { tab: "session", id: h.slice(8) || null };
  return { tab: "overview", id: null };
}

function setHash(h: string, replace = false) {
  const url = `${location.pathname}${location.search}${h}`;
  if (location.hash === h) return;
  if (replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

function readDays(): number {
  const v = Number(localStorage.getItem("ct.days"));
  return (RANGES as readonly number[]).includes(v) ? v : 30;
}

export function App() {
  const initial = parseHash();
  const [tab, setTab] = useState<Tab>(initial.tab);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<MergeSuggestion[]>([]);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [liveSessions, setLiveSessions] = useState<SessionSummary[]>([]);
  /** Project.id; undefined = not decided yet; ALL_PROJECTS = all */
  const [project, setProject] = useState<string | undefined>(undefined);
  const [hello, setHello] = useState<{ defaultProject: string | null } | null>(null);
  const [helloTimedOut, setHelloTimedOut] = useState(false);

  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initial.id);

  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [days, setDays] = useState<number>(readDays);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);

  const [usage, setUsage] = useState<UsageStatus | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem("ct.theme") as Theme) || "system");
  const filterRef = useRef<HTMLInputElement>(null);

  const projectRef = useRef(project);
  projectRef.current = project;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const daysRef = useRef(days);
  daysRef.current = days;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  /** Project id that owns a Claude Code folder. */
  const projectIdOf = (dir: string, list = projectsRef.current) => list?.find((p) => p.projectDirs.includes(dir) || p.projectDir === dir)?.id ?? null;

  // ---- theme
  useEffect(() => {
    const el = document.documentElement;
    if (theme === "system") delete el.dataset.theme;
    else el.dataset.theme = theme;
    localStorage.setItem("ct.theme", theme);
  }, [theme]);

  // ---- loaders
  const loadProjects = useCallback(async () => {
    try {
      const list = await fetchProjects();
      setProjects(list);
      setProjectsError(null);
      // The selected project may have been merged away: follow its folder to the new project.
      const cur = projectRef.current;
      if (cur && cur !== ALL_PROJECTS && !list.some((p) => p.id === cur)) {
        const prev = projectsRef.current?.find((p) => p.id === cur);
        const next = prev ? list.find((p) => p.projectDirs.some((d) => prev.projectDirs.includes(d))) : undefined;
        setProject(next?.id ?? ALL_PROJECTS);
      }
    } catch (e) {
      setProjectsError(errMsg(e));
    }
    try {
      setSuggestions(await fetchSuggestions());
    } catch {
      /* suggestions are optional */
    }
  }, []);

  const loadLive = useCallback(async () => {
    try {
      const all = await fetchSessions(null);
      setLiveSessions(all.filter((s) => s.isLive));
    } catch {
      /* the sidebar shows connection errors */
    }
  }, []);

  const loadSessions = useCallback(async () => {
    const p = projectRef.current;
    if (p === undefined) return;
    try {
      const list = await fetchSessions(p === ALL_PROJECTS ? null : p);
      if (projectRef.current !== p) return;
      setSessions(list);
      setSessionsError(null);
    } catch (e) {
      setSessionsError(errMsg(e));
    }
  }, []);

  const loadDetail = useCallback(async (id: string, quiet: boolean) => {
    if (!quiet) {
      setDetailLoading(true);
      setDetailError(null);
    }
    try {
      const d = await fetchSession(id);
      if (selectedRef.current !== id) return;
      setDetail(d);
      setDetailError(null);
    } catch (e) {
      if (selectedRef.current !== id) return;
      if (!quiet) setDetail(null);
      setDetailError(e instanceof HttpError && e.status === 404 ? "Session not found." : errMsg(e));
    } finally {
      if (selectedRef.current === id) setDetailLoading(false);
    }
  }, []);

  const loadInsights = useCallback(async () => {
    const p = projectRef.current;
    if (p === undefined) return;
    const d = daysRef.current;
    setInsightsLoading(true);
    try {
      const ins = await fetchInsights(p === ALL_PROJECTS ? null : p, d);
      if (projectRef.current !== p || daysRef.current !== d) return;
      setInsights(ins);
      setInsightsError(null);
    } catch (e) {
      setInsightsError(e instanceof HttpError && e.status === 404 ? "This server has no /api/insights yet. Update llm-dashboard." : errMsg(e));
    } finally {
      setInsightsLoading(false);
    }
  }, []);

  const loadUsage = useCallback(async () => {
    try {
      setUsage(await fetchUsage());
      setUsageError(null);
    } catch (e) {
      setUsageError(errMsg(e));
    }
  }, []);

  // ---- throttled live refreshers
  const refreshList = useThrottled(() => {
    void loadSessions();
    void loadProjects();
  }, 1000);
  const refreshDetail = useThrottled(() => {
    const id = selectedRef.current;
    if (id && tabRef.current === "session") void loadDetail(id, true);
  }, 1000);
  const refreshUsage = useThrottled(() => void loadUsage(), 5000);
  const refreshLive = useThrottled(() => void loadLive(), 1000);
  const refreshInsights = useThrottled(() => {
    if (tabRef.current === "overview") void loadInsights();
  }, 15000);

  // ---- initial
  useEffect(() => {
    void loadProjects();
    void loadUsage();
    void loadLive();
    const id = setInterval(() => void loadUsage(), 60_000);
    // isLive expires after 2 quiet minutes; re-check even when no events arrive.
    const lv = setInterval(() => void loadLive(), 20_000);
    const t = setTimeout(() => setHelloTimedOut(true), 1200);
    return () => {
      clearInterval(id);
      clearInterval(lv);
      clearTimeout(t);
    };
  }, [loadProjects, loadUsage, loadLive]);

  // ---- SSE
  useEffect(() => {
    return subscribeEvents((ev: LiveEvent) => {
      if (ev.type === "hello") {
        setHello({ defaultProject: ev.defaultProject });
        return;
      }
      const p = projectRef.current;
      const owner = projectIdOf(ev.projectDir);
      if (p === ALL_PROJECTS || p === owner) {
        refreshList();
        refreshInsights();
      } else if (ev.type === "session-added" || !owner) void loadProjects();
      if (ev.sessionId === selectedRef.current) refreshDetail();
      refreshLive();
      refreshUsage();
    }, setConn);
  }, [refreshList, refreshDetail, refreshUsage, refreshInsights, refreshLive, loadProjects]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- choose default project once
  useEffect(() => {
    if (project !== undefined || !projects) return;
    if (!hello && !helloTimedOut) return;
    const def = hello?.defaultProject;
    const match = def ? projects.find((p) => p.id === def) ?? projects.find((p) => p.projectDirs.includes(def) || p.projectDir === def) : undefined;
    if (match) setProject(match.id);
    else setProject(projects.length > 1 ? ALL_PROJECTS : projects[0]?.id ?? ALL_PROJECTS);
  }, [project, projects, hello, helloTimedOut]);

  // ---- sessions + insights when scope changes
  useEffect(() => {
    if (project === undefined) return;
    setSessions(null);
    void loadSessions();
  }, [project, loadSessions]);

  useEffect(() => {
    if (project === undefined) return;
    localStorage.setItem("ct.days", String(days));
    void loadInsights();
  }, [project, days, loadInsights]);

  // ---- session tab without id: pick most recent
  useEffect(() => {
    if (tab !== "session" || selectedId || !sessions?.length) return;
    setHash(`#session/${encodeURIComponent(sessions[0].sessionId)}`, true);
  }, [tab, selectedId, sessions]);

  // ---- detail when selection changes
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    setDetail((d) => (d && d.sessionId === selectedId ? d : null));
    void loadDetail(selectedId, false);
  }, [selectedId, loadDetail]);

  // ---- hash routing
  useEffect(() => {
    const onHash = () => {
      const r = parseHash();
      setTab(r.tab);
      if (r.tab === "session") setSelectedId(r.id);
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, []);

  const openSession = useCallback((id: string) => setHash(`#session/${encodeURIComponent(id)}`), []);
  const goOverview = useCallback(() => setHash("#overview"), []);
  const goSession = useCallback(() => {
    const id = selectedRef.current ?? sessions?.[0]?.sessionId;
    setHash(id ? `#session/${encodeURIComponent(id)}` : "#session");
  }, [sessions]);

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "o") goOverview();
      else if (e.key === "s") goSession();
      else if (e.key === "/") { filterRef.current?.focus(); e.preventDefault(); }
      else if (e.key === "j" || e.key === "k") {
        const list = sessions ?? [];
        if (!list.length) return;
        const i = list.findIndex((s) => s.sessionId === selectedRef.current);
        const next = e.key === "j" ? Math.min(list.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
        openSession(list[next].sessionId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sessions, goOverview, goSession, openSession]);

  // ---- project merges
  const afterMerge = useCallback(async (op: () => Promise<void>) => {
    try {
      await op();
      setMergeError(null);
    } catch (e) {
      setMergeError(errMsg(e));
    }
    await loadProjects();
    setSessions(null);
    void loadSessions();
    void loadInsights();
    void loadLive();
  }, [loadProjects, loadSessions, loadInsights, loadLive]);
  const onMerge = useCallback((into: string, dirs: string[]) => void afterMerge(() => mergeProjects(into, dirs)), [afterMerge]);
  const onUnmerge = useCallback((dir: string) => void afterMerge(() => unmergeDir(dir)), [afterMerge]);
  const onDismiss = useCallback((ids: string[]) => void afterMerge(() => dismissSuggestion(ids)), [afterMerge]);

  const scopeLabel = project === undefined ? "…" : project === ALL_PROJECTS ? "All projects" : projects?.find((p) => p.id === project)?.name ?? project;
  const liveNow = tab === "session" && detail && detail.isLive
    ? liveSessions.map((s) => (s.sessionId === detail.sessionId ? { ...s, activity: detail.activity ?? s.activity } : s))
    : liveSessions;
  const firstRun = projects !== null && projects.length === 0;

  return (
    <div className="app">
      <Sidebar
        projects={projects}
        projectsError={projectsError}
        project={project}
        onProject={(p) => setProject(p)}
        sessions={sessions}
        sessionsError={sessionsError}
        selectedId={tab === "session" ? selectedId : null}
        onSelect={openSession}
        conn={conn}
        mock={MOCK}
        filterRef={filterRef}
        onMerge={onMerge}
        onUnmerge={onUnmerge}
      />
      <div className="main">
        <header className="topbar">
          <nav className="tabs" role="tablist" aria-label="View">
            <button role="tab" aria-selected={tab === "overview"} className={tab === "overview" ? "on" : ""} onClick={goOverview}>
              Overview <kbd>o</kbd>
            </button>
            <button role="tab" aria-selected={tab === "session"} className={tab === "session" ? "on" : ""} onClick={goSession} disabled={!sessions?.length && !selectedId}>
              Session <kbd>s</kbd>
            </button>
          </nav>
          <UsageMeter usage={usage} error={usageError} onUsage={setUsage} />
          <ThemeToggle theme={theme} onTheme={setTheme} />
        </header>
        <main className="content" role="tabpanel">
          {!firstRun && (
            <div className="content-top">
              <MergeBanner suggestions={suggestions} projects={projects} error={mergeError} onMerge={onMerge} onDismiss={onDismiss} onClearError={() => setMergeError(null)} />
              <LiveStrip sessions={liveNow} projects={projects} currentId={tab === "session" ? selectedId : null} onOpen={openSession} />
            </div>
          )}
          {firstRun ? (
            <FirstRun />
          ) : tab === "overview" ? (
            <Overview ins={insights} loading={insightsLoading} error={insightsError} days={days} onDays={setDays}
              scopeLabel={scopeLabel} onOpenSession={openSession} onRetry={() => void loadInsights()} />
          ) : selectedId == null ? (
            sessions === null ? <div className="state"><span className="spinner" aria-hidden /> Loading…</div> : <FirstRun inProject />
          ) : detail && detail.sessionId === selectedId ? (
            <SessionView detail={detail} stale={detailLoading} />
          ) : detailError ? (
            <div className="state state-error">
              <strong>Could not load session.</strong>
              <span>{detailError}</span>
              <button className="btn" onClick={() => void loadDetail(selectedId, false)}>Retry</button>
            </div>
          ) : (
            <div className="state"><span className="spinner" aria-hidden /> Reading session log…</div>
          )}
        </main>
      </div>
    </div>
  );
}

function FirstRun({ inProject }: { inProject?: boolean }) {
  return (
    <div className="first-run">
      <h1>{inProject ? "No sessions in this project yet." : "No Claude Code sessions found yet."}</h1>
      <p>
        llm-dashboard reads the logs Claude Code already writes to <code>~/.claude/projects</code>.
        It runs on your machine, makes no API calls, and adds zero tokens to your sessions.
      </p>
      <ol>
        <li>Run <code>claude</code> in any project folder and send a prompt.</li>
        <li>This page updates live. No refresh needed.</li>
      </ol>
    </div>
  );
}

function ThemeToggle({ theme, onTheme }: { theme: Theme; onTheme: (t: Theme) => void }) {
  const next: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
  return (
    <button className="btn btn-ghost btn-xs theme-btn" onClick={() => onTheme(next[theme])} title={`Theme: ${theme} (click to change)`} aria-label={`Theme: ${theme}`}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
        {theme !== "light" && <path d={theme === "dark" ? "M7 1.5a5.5 5.5 0 0 1 0 11z" : "M7 1.5a5.5 5.5 0 0 0 0 11z"} fill="currentColor" />}
      </svg>
      <span>{theme}</span>
    </button>
  );
}

function errMsg(e: unknown): string {
  if (e instanceof TypeError) return "Cannot reach the llm-dashboard server. Is it still running?";
  return e instanceof Error ? e.message : String(e);
}
