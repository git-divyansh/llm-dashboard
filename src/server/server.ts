import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import type { Insights, LimitsConfig, LiveEvent } from "../shared/types.ts";
import { computeInsights } from "../analysis/insights.ts";
import { computeUsage, loadLimits, loadPlanLimits, mergeLimits, saveLimits, STATUSLINE_FILE } from "./limits.ts";
import { defaultConfigDir, webRoot as defaultWebRoot } from "./paths.ts";
import { ProjectInputError } from "./identity.ts";
import { Store } from "./store.ts";
import { startWatcher, type Watcher } from "./watcher.ts";

export interface ServerOptions {
  projectsDir: string;
  port: number;
  host?: string;
  defaultProject: string | null;
  /** Directory holding config.json (default ~/.llm-dashboard). */
  configDir?: string;
  webRoot?: string;
  /** Try port, port+1, ... up to this many extra ports if busy. Default 10. */
  portRetries?: number;
  forcePoll?: boolean;
  log?: (msg: string) => void;
}

export interface RunningServer {
  url: string;
  port: number;
  host: string;
  store: Store;
  watcher: Watcher;
  indexMs: number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
};

const DEV_ORIGINS = new Set(["http://localhost:5173", "http://127.0.0.1:5173"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_BODY = 64 * 1024;

const NOT_BUILT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>llm-dashboard</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.5">
<h1>llm-dashboard</h1><p><strong>UI not built:</strong> run <code>npm run build:web</code> (or use <code>npm run dev:web</code>).</p>
<p>The API is running: <a href="/api/projects">/api/projects</a>, <a href="/api/sessions">/api/sessions</a>, <a href="/api/usage">/api/usage</a>.</p>
</body></html>`;

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const log = opts.log ?? (() => {});
  const host = opts.host ?? "127.0.0.1";
  const webRoot = resolve(opts.webRoot ?? defaultWebRoot);
  const configDir = opts.configDir ?? defaultConfigDir();
  const configFile = join(configDir, "config.json");
  let limits: LimitsConfig = await loadLimits(configFile);

  const store = new Store(opts.projectsDir, { configDir });
  const t0 = performance.now();
  await store.indexAll();
  const indexMs = Math.round(performance.now() - t0);
  log(`indexed ${store.size} sessions in ${indexMs} ms`);

  // ---- SSE ----
  const clients = new Set<ServerResponse>();
  const send = (res: ServerResponse, e: LiveEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const broadcast = (e: LiveEvent) => { for (const c of clients) send(c, e); };
  const heartbeat = setInterval(() => { for (const c of clients) c.write(": ping\n\n"); }, 15_000);

  const watcher = startWatcher(store, broadcast, { forcePoll: opts.forcePoll });
  log(`watching ${opts.projectsDir} (${watcher.mode === "watch" ? "fs.watch" : "polling every 2s"})`);

  const usage = async () =>
    computeUsage(await store.usagePoints(), limits, new Date(), await loadPlanLimits(join(configDir, STATUSLINE_FILE)));

  // Insights are cached per (project, days, store version); the day bucket keeps "last N days" honest over time.
  const insightsCache = new Map<string, Insights>();
  const insights = async (project: string | null, days: number): Promise<Insights> => {
    // project = Project.id (all merged folders) or a raw projectDir; filtering happens in the store.
    const details = await store.allDetails(project ?? undefined);
    const key = `${project ?? "*"}|${days}|${store.dataVersion}|${Math.floor(Date.now() / 60_000)}`;
    const hit = insightsCache.get(key);
    if (hit) return hit;
    const computed = computeInsights(details, { project: null, days });
    const result: Insights = { ...computed, scope: { ...computed.scope, project } };
    if (insightsCache.size > 50) insightsCache.clear();
    insightsCache.set(key, result);
    return result;
  };

  const loopbackBind = LOOPBACK_HOSTS.has(host);

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const origin = req.headers.origin;
    if (origin && DEV_ORIGINS.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, PUT, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }

    // DNS-rebinding guard: when bound to loopback, only accept loopback Host headers.
    if (loopbackBind) {
      const h = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
      if (h && !LOOPBACK_HOSTS.has(h)) return json(res, 403, { error: "forbidden host" });
    }

    if (path.startsWith("/api/")) {
      if (path === "/api/projects" && req.method === "GET") return json(res, 200, await store.listProjects());
      if (path.startsWith("/api/projects/")) {
        try {
          if (path === "/api/projects/suggestions" && req.method === "GET") return json(res, 200, await store.projectSuggestions());
          if (path === "/api/projects/merge" && req.method === "PUT") {
            const body = await readJsonBody(req);
            return json(res, 200, await store.mergeProjects(body.into, body.dirs));
          }
          const um = /^\/api\/projects\/merge\/([^/]+)$/.exec(path);
          if (um && req.method === "DELETE") {
            let dir: string;
            try { dir = decodeURIComponent(um[1]); } catch { return json(res, 400, { error: "bad projectDir" }); }
            const r = await store.unmergeProject(dir);
            return r ? json(res, 200, r) : json(res, 404, { error: "unknown projectDir" });
          }
          if (path === "/api/projects/dismiss" && req.method === "PUT") {
            const body = await readJsonBody(req);
            return json(res, 200, await store.dismissSuggestion(body.projectIds));
          }
        } catch (e) {
          if (e instanceof ProjectInputError) return json(res, 400, { error: e.message });
          throw e;
        }
      }
      if (path === "/api/sessions" && req.method === "GET") {
        return json(res, 200, await store.listSummaries(url.searchParams.get("project") || undefined));
      }
      const m = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (m && req.method === "GET") {
        let id: string;
        try { id = decodeURIComponent(m[1]); } catch { return json(res, 400, { error: "bad session id" }); }
        const d = await store.getDetail(id);
        return d ? json(res, 200, d) : json(res, 404, { error: "session not found" });
      }
      if (path === "/api/usage" && req.method === "GET") return json(res, 200, await usage());
      if (path === "/api/insights" && req.method === "GET") {
        const rawDays = url.searchParams.get("days");
        const days = rawDays === null || rawDays === "" ? 30 : Number(rawDays);
        if (!Number.isFinite(days) || days < 0 || days > 3650) return json(res, 400, { error: "days must be a number between 0 (all time) and 3650" });
        return json(res, 200, await insights(url.searchParams.get("project") || null, Math.floor(days)));
      }
      if (path === "/api/limits" && req.method === "PUT") {
        let body: unknown;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { error: `invalid JSON body: ${(e as Error).message}` }); }
        let next: LimitsConfig;
        try { next = mergeLimits(limits, body); } catch (e) { return json(res, 400, { error: (e as Error).message }); }
        await saveLimits(configFile, next);
        limits = next;
        return json(res, 200, await usage());
      }
      if (path === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write("retry: 2000\n\n");
        // defaultProject: id of the project containing the CLI's cwd folder (merged folders included).
        const defaultProject = opts.defaultProject ? await store.projectIdForDir(opts.defaultProject).catch(() => null) : null;
        send(res, { type: "hello", defaultProject });
        clients.add(res);
        const drop = () => clients.delete(res);
        req.on("close", drop);
        res.on("error", drop);
        return;
      }
      const known = ["/api/projects", "/api/sessions", "/api/usage", "/api/limits", "/api/events", "/api/insights",
        "/api/projects/suggestions", "/api/projects/merge", "/api/projects/dismiss"];
      if (known.includes(path) || /^\/api\/(sessions|projects\/merge)\/[^/]+$/.test(path)) return json(res, 405, { error: "method not allowed" });
      return json(res, 404, { error: "not found" });
    }

    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
    return serveStatic(req, res, webRoot, path);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`[llm-dashboard] ${req.method} ${req.url}: ${(err as Error).stack ?? err}`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    });
  });

  const port = await listen(server, opts.port, host, opts.portRetries ?? 10);
  const urlHost = host.includes(":") ? `[${host}]` : host === "0.0.0.0" ? "localhost" : host;

  return {
    url: `http://${urlHost}:${port}`,
    port, host, store, watcher, indexMs,
    close: () => new Promise<void>((resolveClose) => {
      clearInterval(heartbeat);
      watcher.close();
      for (const c of clients) c.end();
      clients.clear();
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(data);
}

/** Parse a JSON object body; throws ProjectInputError (400) on bad input. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = JSON.parse(await readBody(req)); } catch (e) { throw new ProjectInputError(`invalid JSON body: ${(e as Error).message}`); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ProjectInputError("body must be a JSON object");
  return body as Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { fail(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, root: string, urlPath: string): Promise<void> {
  const rootStat = await stat(join(root, "index.html")).catch(() => null);
  if (!rootStat) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : NOT_BUILT_HTML);
    return;
  }
  let rel: string;
  try { rel = decodeURIComponent(urlPath); } catch { res.writeHead(400).end("bad path"); return; }
  if (rel.includes("\0")) { res.writeHead(400).end("bad path"); return; }
  const target = resolve(root, "." + (rel.endsWith("/") ? rel + "index.html" : rel));
  if (target !== root && !target.startsWith(root + sep)) { res.writeHead(403).end("forbidden"); return; }

  let file = target;
  let st = await stat(file).catch(() => null);
  if (!st?.isFile()) {
    // SPA fallback for route-like paths; real 404 for missing assets.
    if (extname(rel)) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found"); return; }
    file = join(root, "index.html");
    st = rootStat;
  }
  const isIndex = file.endsWith(sep + "index.html");
  res.writeHead(200, {
    "Content-Type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": st.size,
    "Cache-Control": isIndex ? "no-cache" : file.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") { res.end(); return; }
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function listen(server: Server, port: number, host: string, retries: number): Promise<number> {
  return new Promise((ok, fail) => {
    let attempt = 0;
    const tryPort = (p: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && p !== 0 && attempt < retries) { attempt++; tryPort(p + 1); }
        else fail(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        ok(typeof addr === "object" && addr ? addr.port : p);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(p, host);
    };
    tryPort(port);
  });
}
