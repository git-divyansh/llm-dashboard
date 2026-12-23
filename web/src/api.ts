import type {
  Insights,
  LimitsConfig,
  LiveEvent,
  MergeSuggestion,
  Project,
  SessionDetail,
  SessionSummary,
  UsageStatus,
} from "./types.ts";

export const MOCK = new URLSearchParams(location.search).has("mock");

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { Accept: "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const body = await res.text();
      if (body) msg += `: ${body.slice(0, 200)}`;
    } catch {
      /* ignore */
    }
    throw new HttpError(res.status, msg);
  }
  return (await res.json()) as T;
}

async function mock() {
  return import("./mock.ts");
}

export async function fetchProjects(): Promise<Project[]> {
  if (MOCK) return (await mock()).mockProjects();
  return getJson<Project[]>("/api/projects");
}

export async function fetchSessions(project: string | null): Promise<SessionSummary[]> {
  if (MOCK) return (await mock()).mockSessions(project);
  const q = project ? `?project=${encodeURIComponent(project)}` : "";
  return getJson<SessionSummary[]>(`/api/sessions${q}`);
}

export async function fetchSession(id: string): Promise<SessionDetail> {
  if (MOCK) return (await mock()).mockSession(id);
  return getJson<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
}

export async function fetchInsights(project: string | null, days: number): Promise<Insights> {
  if (MOCK) return (await mock()).mockInsights(project, days);
  const q = new URLSearchParams({ days: String(days) });
  if (project) q.set("project", project);
  return getJson<Insights>(`/api/insights?${q}`);
}

/** Folders that look like the same project after a rename. Older servers: 404 -> []. */
export async function fetchSuggestions(): Promise<MergeSuggestion[]> {
  if (MOCK) return (await mock()).mockSuggestions();
  try {
    return await getJson<MergeSuggestion[]>("/api/projects/suggestions");
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return [];
    throw e;
  }
}

async function send(path: string, method: "PUT" | "DELETE", body?: unknown): Promise<void> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const t = await res.text();
      if (t) msg += `: ${t.slice(0, 200)}`;
    } catch {
      /* ignore */
    }
    throw new HttpError(res.status, msg);
  }
}

/** Merge folders (projectDirs) into the project `into` (a Project.id). */
export async function mergeProjects(into: string, dirs: string[]): Promise<void> {
  if (MOCK) return (await mock()).mockMerge(into, dirs);
  return send("/api/projects/merge", "PUT", { into, dirs });
}

/** Split one folder back out of its merged project. */
export async function unmergeDir(projectDir: string): Promise<void> {
  if (MOCK) return (await mock()).mockUnmerge(projectDir);
  return send(`/api/projects/merge/${encodeURIComponent(projectDir)}`, "DELETE");
}

/** "Not the same project": hide this suggestion for good. */
export async function dismissSuggestion(projectIds: string[]): Promise<void> {
  if (MOCK) return (await mock()).mockDismiss(projectIds);
  return send("/api/projects/dismiss", "PUT", { projectIds });
}

export async function fetchUsage(): Promise<UsageStatus> {
  if (MOCK) return (await mock()).mockUsage();
  return getJson<UsageStatus>("/api/usage");
}

export async function putLimits(limits: Partial<LimitsConfig>): Promise<UsageStatus> {
  if (MOCK) return (await mock()).mockPutLimits(limits);
  return getJson<UsageStatus>("/api/limits", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(limits),
  });
}

export type ConnState = "connecting" | "open" | "closed";

/**
 * Subscribe to /api/events. Reconnects with backoff (1s .. 15s) on error.
 * Returns an unsubscribe function.
 */
export function subscribeEvents(
  onEvent: (ev: LiveEvent) => void,
  onState?: (s: ConnState) => void,
): () => void {
  if (MOCK) {
    onState?.("open");
    const t = setTimeout(() => onEvent({ type: "hello", defaultProject: null }), 0);
    // Simulate a running session: append events and emit updates.
    const iv = setInterval(() => {
      void mock().then((m) => {
        const ev = m.mockAdvance();
        if (ev) onEvent(ev);
      });
    }, 2500);
    return () => {
      clearTimeout(t);
      clearInterval(iv);
    };
  }
  let es: EventSource | null = null;
  let stopped = false;
  let retry = 1000;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (stopped) return;
    onState?.("connecting");
    es = new EventSource("/api/events");
    es.onopen = () => {
      retry = 1000;
      onState?.("open");
    };
    es.onmessage = (m) => {
      try {
        onEvent(JSON.parse(m.data) as LiveEvent);
      } catch {
        /* ignore malformed */
      }
    };
    es.onerror = () => {
      es?.close();
      es = null;
      onState?.("closed");
      if (stopped) return;
      timer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    es?.close();
  };
}
