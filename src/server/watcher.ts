import { watch, type FSWatcher } from "node:fs";
import type { LiveEvent } from "../shared/types.ts";
import type { Store } from "./store.ts";

export interface Watcher { mode: "watch" | "poll"; close(): void }

const DEBOUNCE_MS = 300;
const POLL_MS = 2000;

/** Watch projectsDir for transcript changes; invalidate the store and emit LiveEvents. */
export function startWatcher(store: Store, emit: (e: LiveEvent) => void, opts: { forcePoll?: boolean } = {}): Watcher {
  const timers = new Map<string, NodeJS.Timeout>();
  let closed = false;
  let fsw: FSWatcher | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let scanning = false;

  const runScan = async () => {
    if (scanning || closed) return;
    scanning = true;
    try {
      for (const c of await store.scan()) emit(c);
    } catch (err) {
      console.error(`[llm-dashboard] scan failed: ${(err as Error).message}`);
    } finally { scanning = false; }
  };

  const schedule = (key: string, fn: () => Promise<void>) => {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => { timers.delete(key); if (!closed) fn().catch(() => {}); }, DEBOUNCE_MS));
  };

  const onEvent = (filename: string | null) => {
    if (!filename) { schedule("*scan*", runScan); return; }
    const parts = filename.split(/[\\/]/).filter(Boolean);
    if (parts.length < 2) { schedule("*scan*", runScan); return; } // project dir created/removed
    const leaf = parts[parts.length - 1];
    if (!leaf.endsWith(".jsonl") && !leaf.endsWith(".meta.json")) return;
    const projectDir = parts[0];
    // <project>/<sid>.jsonl  or  <project>/<sid>/subagents/agent-x.jsonl
    const sessionId = parts.length === 2 ? leaf.replace(/\.jsonl$/, "") : parts[1];
    if (parts.length === 2 && !leaf.endsWith(".jsonl")) return;
    schedule(`${projectDir}/${sessionId}`, async () => {
      const known = store.has(sessionId);
      const change = await store.touch(projectDir, sessionId);
      // A direct file event on a known session counts as an update even if a request already re-parsed it.
      const type = change ?? (known && store.has(sessionId) ? "session-updated" : null);
      if (type) emit({ type, sessionId, projectDir });
    });
  };

  const startPolling = () => {
    if (pollTimer || closed) return;
    pollTimer = setInterval(runScan, POLL_MS);
    pollTimer.unref?.();
  };

  if (!opts.forcePoll) {
    try {
      fsw = watch(store.projectsDir, { recursive: true }, (_evt, filename) => onEvent(filename ? String(filename) : null));
      fsw.on("error", (err) => {
        console.error(`[llm-dashboard] file watcher error (${err.message}); falling back to polling every ${POLL_MS / 1000}s`);
        fsw?.close(); fsw = null; startPolling();
      });
    } catch {
      fsw = null;
    }
  }
  if (!fsw) startPolling();

  return {
    get mode(): "watch" | "poll" { return fsw ? "watch" : "poll"; },
    close() {
      closed = true;
      fsw?.close();
      if (pollTimer) clearInterval(pollTimer);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
