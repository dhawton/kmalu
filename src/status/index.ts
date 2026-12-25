import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../config";
import {
  encode, LineDecoder, PROTOCOL_VERSION, SOCKET_NAME,
  type AgentStatus, type DaemonMessage, type QueueItem,
} from "../daemon/protocol";
import { nextLine } from "../queue/queue";
import { effectiveRoute, FileState, MemoryState, resolveItems, Router, statePath } from "../router";
import { certificateNotes } from "../web/tls";
import { formatVersion, getVersion } from "../version";

// Optional v1 fields. Older daemons can still answer the same status request.
type BackendStatus = {
  backend: string;
  provider: string;
  ok: boolean;
  reason?: string;
  detail?: string;
  remaining?: number;
  resetsAt?: string;
};
type Cooldown = { model: string; provider: string; until: string; reason: string };
type StatusReply = Extract<DaemonMessage, { type: "status" }> & {
  agents: (AgentStatus & { lastActivity?: string })[];
  backends?: BackendStatus[];
  cooldowns?: Cooldown[];
};

async function queryDaemon(dir: string): Promise<StatusReply | null> {
  const request = Promise.withResolvers<StatusReply | null>();
  const socketError = (error: Error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") request.resolve(null);
    else request.reject(error);
  };

  let welcomed = false;
  let finished = false;
  let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
  const timer = setTimeout(() => {
    request.reject(new Error("timed out waiting for daemon status"));
  }, 2000);
  const decoder = new LineDecoder<DaemonMessage>((message) => {
    if (message.type === "error") request.reject(new Error(message.message));
    if (message.type === "welcome" && !welcomed) {
      if (message.v !== PROTOCOL_VERSION) {
        request.reject(new Error(`unsupported daemon protocol ${message.v}`));
        return;
      }
      welcomed = true;
      socket?.write(encode({ type: "status" }));
    }
    if (message.type === "status" && welcomed) request.resolve(message as StatusReply);
  });
  const connect = () => Bun.connect({
    unix: join(dir, ".kmalu", SOCKET_NAME),
    socket: {
      open(peer) {
        if (finished) {
          peer.terminate();
          return;
        }
        socket = peer;
        peer.write(encode({ type: "hello", v: PROTOCOL_VERSION, client: "cli" }));
      },
      data(_peer, bytes) { decoder.push(bytes); },
      connectError(_peer, error) { socketError(error); },
      error(_peer, error) { request.reject(error); },
      close() { request.reject(new Error("daemon closed the connection before replying to status")); },
    },
  }).catch(socketError);
  try {
    void connect();
    return await request.promise;
  } finally {
    finished = true;
    clearTimeout(timer);
    socket?.terminate();
  }
}

/** The saved work queue, for when the daemon is not running. */
function savedQueue(dir: string): QueueItem[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, ".kmalu", "queue.json"), "utf8")) as { items?: QueueItem[] };
    return Array.isArray(raw.items) ? raw.items : [];
  } catch {
    return [];
  }
}

async function collectStatus(dir: string) {
  const [config, live] = await Promise.all([loadConfig(dir), queryDaemon(dir)]);
  const state = new FileState(statePath(dir)).load();
  const router = new Router(config, { state: new MemoryState(state) });
  const projects = Object.fromEntries(Object.keys(config.workspace.projects)
    .map((project) => [project, effectiveRoute(config, state, project)]));
  const windows = Object.keys(config.models.roster).filter((key) => /^grok(?:[.-]|$)/i.test(key))
    .flatMap((key) => {
      const candidate = [undefined, ...Object.keys(projects)]
        .map((project) => resolveItems(config, [key], state, project).candidates[0])
        .find((model) => model?.limit);
      if (!candidate?.limit) return [];
      return [{
        model: key,
        used: router.requestsInWindow(candidate),
        limit: candidate.limit.max,
        windowHours: candidate.limit.windowMs / 3_600_000,
      }];
    });
  const backends: (Omit<BackendStatus, "ok" | "backend"> & { ok: boolean | null; backend?: string })[] =
    [...(live?.backends ?? [])];
  for (const provider of config.workspace.providers) {
    if (backends.some((backend) => backend.provider === provider)) continue;
    const backend = Object.values(config.models.roster).find((entry) =>
      entry.provider === provider ||
      ((provider === "openrouter" || provider === "opencode-go") && entry.routes?.[provider]))?.backend;
    const spent = provider === "openrouter" && state.openrouterSpent;
    backends.push({ provider, backend, ok: spent ? false : null, ...(spent ? { reason: "out_of_credits" } : {}) });
  }
  return {
    version: getVersion(),
    workspace: dir,
    profile: config.workspace.name,
    daemonRunning: live !== null,
    // The URL of the web page, while the daemon serves it.
    web: live?.web ?? null,
    webCertificate: live?.webCertificate,
    // The running daemon read its config at start: its mode is the effective one. Without a daemon, the config's.
    orchestratorAccess: live?.orchestratorAccess ?? config.workspace.orchestrator.access,
    orchestratorConnectors: config.workspace.orchestrator.connectors,
    agents: live?.agents ?? [],
    backends,
    cooldowns: live?.cooldowns ?? null,
    openWeights: { route: effectiveRoute(config, state), projects, openrouterSpent: state.openrouterSpent },
    grokWindows: windows,
    questions: live?.questions ?? [],
    queue: live ? (live.queue ?? []) : savedQueue(dir),
  };
}

function formatStatus(status: Awaited<ReturnType<typeof collectStatus>>): string {
  const lines = [
    formatVersion(status.version),
    `Workspace ${status.profile} (${status.workspace})`,
    status.daemonRunning ? "Daemon running" : "Daemon is not running. Showing config and saved router state.",
    ...(status.daemonRunning ? [`web: ${status.web ?? "off"}`] : []),
    ...(status.webCertificate ? certificateNotes(status.webCertificate) : []),
    `Orchestrator access ${status.orchestratorAccess}${status.orchestratorConnectors ? ", own connectors on" : ""}`,
    nextLine(status.queue) ?? "Next: none",
    "Agents",
  ];
  for (const agent of status.agents) {
    const model = agent.model
      ? [agent.model.name, agent.model.key, agent.model.effort, agent.model.mode].filter(Boolean).join(" / ")
      : "—";
    lines.push(`  ${agent.id} (${agent.role}) | project ${agent.project ?? "—"} | model ${model} | ${agent.state}${agent.detail ? ` (${agent.detail})` : ""}`);
    lines.push(`    Task ${agent.task ?? "—"} | last activity ${agent.lastActivity ?? "unknown"}`);
  }
  if (!status.agents.length) lines.push(status.daemonRunning ? "  None" : "  Unavailable");
  lines.push("Backends");
  for (const backend of status.backends) {
    const health = backend.ok === null ? "unknown" : backend.ok ? "healthy" : "unhealthy";
    const columns = [`${backend.provider}${backend.backend ? ` (${backend.backend})` : ""}`, health];
    if (backend.reason) columns.push(backend.reason);
    if (backend.detail) columns.push(backend.detail);
    if (backend.remaining !== undefined) columns.push(`quota remaining ${backend.remaining}`);
    if (backend.resetsAt) columns.push(`resets ${backend.resetsAt}`);
    lines.push(`  ${columns.join(" | ")}`);
  }
  lines.push("Model cooldowns");
  for (const c of status.cooldowns ?? [])
    lines.push(`  ${c.model} (${c.provider}) until ${c.until} (${c.reason})`);
  if (!status.cooldowns?.length) lines.push(status.cooldowns ? "  None" : "  Unavailable");
  lines.push(`Open-weights route ${status.openWeights.route}`);
  for (const [project, route] of Object.entries(status.openWeights.projects))
    lines.push(`  ${project} → ${route}`);
  if (status.openWeights.openrouterSpent)
    lines.push(`  OpenRouter credits exhausted at ${status.openWeights.openrouterSpent.at}`);
  lines.push("Grok request windows");
  for (const w of status.grokWindows)
    lines.push(`  ${w.model} | ${w.used}/${w.limit} in ${w.windowHours}h`);
  if (!status.grokWindows.length) lines.push("  None configured");
  lines.push("Open asks");
  for (const q of status.questions) {
    lines.push(`  ${q.id} from ${q.from} at ${q.at} | ${q.text}`);
    q.options.forEach((option, i) => lines.push(`    ${i + 1}. ${option}`));
  }
  if (!status.questions.length) lines.push(status.daemonRunning ? "  None" : "  Unavailable");
  return lines.join("\n");
}

export async function statusMain(args: string[], out = console.log, err = console.error): Promise<number> {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  if (positional.length > 1 || positional.some((arg) => arg.startsWith("-")) ||
      args.length - positional.length > 1) {
    err("usage: kmalu status [dir] [--json]");
    return 2;
  }
  try {
    const status = await collectStatus(resolve(positional[0] ?? "."));
    out(json ? JSON.stringify(status, null, 2) : formatStatus(status));
    return 0;
  } catch (error) {
    err(`kmalu status: ${(error as Error).message}`);
    return 1;
  }
}
