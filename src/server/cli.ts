#!/usr/bin/env node
// Only built-in modules that exist on old Node versions are imported statically,
// so the version check below can print a clear message instead of a crash.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chooseProjectsDir, findDefaultProject, isWsl, packageRoot } from "./paths.ts";

const MIN_NODE: [number, number] = [22, 6];
const DEFAULT_PORT = 4317;
const PORT_RETRIES = 10;

{
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < MIN_NODE[0] || (maj === MIN_NODE[0] && min < MIN_NODE[1])) {
    process.stderr.write(
      `llm-dashboard needs Node.js ${MIN_NODE.join(".")} or later (you have ${process.versions.node}).\n` +
      `Install the current LTS from https://nodejs.org (or: nvm install --lts), then run it again.\n`,
    );
    process.exit(1);
  }
}

function version(): string {
  try { return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version ?? "?"; } catch { return "?"; }
}

const HELP = `llm-dashboard: see what Claude Code did, token by token. Local, costs zero tokens.

Usage
  llm-dashboard [options]        start the viewer and open it in your browser
  llm-dashboard open             open the viewer that is already running
  llm-dashboard setup-statusline print the settings.json snippet that shows exact
                            plan usage (5-hour / weekly %) in llm-dashboard
  llm-dashboard statusline       the status line command itself (Claude Code runs it)

Options
  --port <n>            Port (default ${DEFAULT_PORT}; tries the next ${PORT_RETRIES} if busy)
  --host <addr>         Address to bind (default 127.0.0.1, this machine only)
  --projects-dir <dir>  Where Claude Code keeps transcripts. Auto-detected from
                        $CLAUDE_TRACKER_PROJECTS_DIR, $CLAUDE_CONFIG_DIR/projects,
                        ~/.claude/projects (and the Windows side when on WSL)
  --no-open             Don't open the browser
  --verbose             Log indexing and file-watching details
  -v, --version         Print the version
  -h, --help            Show this help

Examples
  npx llm-dashboard
  npx llm-dashboard --port 5000 --no-open
  npx llm-dashboard --projects-dir /mnt/c/Users/me/.claude/projects
`;

function fail(msg: string, code = 2): never {
  process.stderr.write(`llm-dashboard: ${msg}\n${code === 2 ? 'Run "llm-dashboard --help" for usage.\n' : ""}`);
  process.exit(code);
}

function openBrowser(url: string): void {
  const run = (cmd: string, args: string[], onError?: () => void, verbatim = false) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true, windowsVerbatimArguments: verbatim });
      child.on("error", () => onError?.());
      child.unref();
    } catch { onError?.(); }
  };
  const p = process.platform;
  // `start "" "<url>"`: empty title so the quoted URL isn't taken as the window title.
  if (p === "win32") run("cmd", ["/c", "start", '""', `"${url}"`], undefined, true);
  else if (p === "darwin") run("open", [url]);
  else if (process.env.WSL_DISTRO_NAME || /microsoft/i.test(release())) run("wslview", [url], () => run("cmd.exe", ["/c", "start", '""', url.replace(/&/g, "^&")]));
  else run("xdg-open", [url]);
}

/** True if a llm-dashboard server answers at base (checked by the shape of GET /api/usage). */
async function isTracker(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/usage`, { signal: AbortSignal.timeout(800) });
    if (!r.ok) return false;
    const j = (await r.json()) as Record<string, unknown>;
    return !!j && typeof j === "object" && "windowUsed" in j && "countingRule" in j;
  } catch { return false; }
}

/** A host we can connect to for a server bound to `host`. */
function probeHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "[::]") return "127.0.0.1";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

async function findRunning(host: string, ports: number[]): Promise<string | null> {
  const h = probeHost(host);
  const hits = await Promise.all(ports.map(async (p) => ((await isTracker(`http://${h}:${p}`)) ? `http://${h}:${p}` : null)));
  return hits.find((u) => u) ?? null;
}

const fmt = (n: number) => n.toLocaleString("en-US");

function noSessionsHelp(looked: string[]): string {
  const where = looked.map((d) => `  ${d}`).join("\n");
  const wslTip = process.platform === "win32"
    ? "  - Claude Code runs inside WSL? Run llm-dashboard inside WSL too, or pass\n" +
      "    --projects-dir \\\\wsl.localhost\\<distro>\\home\\<you>\\.claude\\projects\n"
    : isWsl()
      ? "  - Claude Code runs on Windows? Pass --projects-dir /mnt/c/Users/<you>/.claude/projects\n"
      : "";
  return `No Claude Code sessions found. Looked in:\n${where}\n\nWhat to do:\n` +
    "  - Use Claude Code once. It saves every session to ~/.claude/projects.\n" +
    "  - Sessions somewhere else? llm-dashboard --projects-dir <folder>\n" + wslTip;
}

async function main(): Promise<void> {
  const { parseArgs } = await import("node:util");
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        port: { type: "string" },
        host: { type: "string" },
        "projects-dir": { type: "string" },
        "no-open": { type: "boolean" },
        verbose: { type: "boolean" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) { fail((e as Error).message); }
  const { values, positionals } = parsed;
  if (values.help) { process.stdout.write(HELP); return; }
  if (values.version) { process.stdout.write(`${version()}\n`); return; }

  const command = positionals[0] ?? "start";
  if (positionals.length > 1 || !["start", "open", "setup-statusline"].includes(command)) fail(`unknown command: ${positionals.join(" ")}`);

  if (command === "setup-statusline") {
    const { setupStatuslineText } = await import("./statusline.ts");
    process.stdout.write(setupStatuslineText(fileURLToPath(import.meta.url)));
    return;
  }

  const portGiven = values.port !== undefined;
  const port = portGiven ? Number(values.port) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`invalid --port: ${values.port}`);
  const host = values.host ?? "127.0.0.1";
  const open = !values["no-open"];

  if (command === "open") {
    const ports = portGiven ? [port] : Array.from({ length: PORT_RETRIES + 1 }, (_, i) => DEFAULT_PORT + i);
    const url = await findRunning(host, ports);
    if (!url) fail(`no running llm-dashboard found on port ${portGiven ? port : `${DEFAULT_PORT}-${DEFAULT_PORT + PORT_RETRIES}`}. Start one with: llm-dashboard`, 1);
    process.stdout.write(`Opening ${url}\n`);
    openBrowser(url);
    return;
  }

  // Already running on this port? Reuse it instead of starting a second copy.
  if (port !== 0) {
    const existing = await findRunning(host, [port]);
    if (existing) {
      process.stdout.write(`llm-dashboard is already running at ${existing}${open ? " (opening it)" : ""}.\n` +
        `To start a second copy, pass a different --port.\n`);
      if (open) openBrowser(existing);
      return;
    }
  }

  const choice = chooseProjectsDir(values["projects-dir"]);
  if (!choice.dir || choice.sessions < 0) {
    process.stderr.write(noSessionsHelp(choice.looked));
    process.exit(1);
  }
  const projectsDir = choice.dir;
  const defaultProject = findDefaultProject(projectsDir, process.cwd());

  if (choice.sessions > 200) process.stdout.write(`Reading ${fmt(choice.sessions)} sessions from ${projectsDir}...\n`);
  const { startServer } = await import("./server.ts");
  const app = await startServer({
    projectsDir, port, host, defaultProject, portRetries: PORT_RETRIES,
    log: values.verbose ? (m) => process.stderr.write(`[llm-dashboard] ${m}\n`) : undefined,
  });
  const projects = (await app.store.listProjects()).length;

  const lines = [
    "",
    `  llm-dashboard ${version()}`,
    "",
    `  Open      ${app.url}`,
    `  Sessions  ${fmt(app.store.size)} in ${fmt(projects)} project${projects === 1 ? "" : "s"}${app.store.size ? "" : " (new sessions appear live)"}`,
    `  From      ${projectsDir}`,
  ];
  if (defaultProject) lines.push(`  Current   ${defaultProject}`);
  for (const o of choice.others) lines.push(`  Also      ${o.dir} has ${fmt(o.sessions)} sessions (use --projects-dir to view)`);
  if (!portGiven && app.port !== DEFAULT_PORT) lines.push(`  Note      port ${DEFAULT_PORT} was busy, using ${app.port}`);
  lines.push("", "  Updates live. Costs zero tokens: no hooks, no LLM calls, nothing leaves this machine.", "  Press Ctrl+C to stop.", "");
  process.stdout.write(lines.join("\n") + "\n");
  if (open) openBrowser(app.url);

  let closing = false;
  const shutdown = () => {
    if (closing) process.exit(0);
    closing = true;
    app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[2] === "statusline") {
  // Hot path, run by Claude Code on every update: skip arg parsing, never fail loudly.
  import("./statusline.ts").then((m) => m.runStatuslineCli()).catch(() => { process.stdout.write("llm-dashboard\n"); });
} else {
  main().catch((err) => {
    process.stderr.write(`llm-dashboard: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
