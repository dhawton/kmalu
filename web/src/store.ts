import { computed, markRaw, reactive, ref } from "vue";
import type {
  AgentEvent, AgentStatus, BackendHealth, BurnReport, ClientMessage, Cooldown, DaemonMessage, DemandRow, ForWorkspace, GroupMember,
  IntakeItem, LimitsReport, MachineReport, Metrics, OpenQuestion, PlanningStatus, ProjectRepos, QueueItem, TranscriptEntry, UsageReport,
  WorkerDetail, WorkersReport,
} from "../../src/daemon/protocol";
import { pastHours, type PastHour } from "./usage";
import { sparkline } from "./workers";
import { incomingItems, pullRequests } from "./flow";
import { findAgent, modelName } from "../../src/view/adapter";

export interface Info {
  workspace: string;
  profile: string;
  machine: string;
  version: string;
  workspaces: GroupMember[];
}

/** An item with the label of the workspace it belongs to. */
export type Tagged<T> = T & { workspace: string };

/** What the page knows of one workspace. Workspaces never share data: each has its own. */
export interface Space {
  name: string;
  /** The daemon of this workspace answers (welcome seen, not gone since). */
  live: boolean;
  /** A status reply came. */
  ready: boolean;
  refreshing: boolean;
  agents: Tagged<AgentStatus>[];
  projects: ProjectRepos[];
  queue: Tagged<QueueItem>[];
  intake: { fetched?: string; error?: string; items: Tagged<IntakeItem>[] };
  metrics?: Metrics;
  usage: Record<number, UsageReport>;
  usageError: string;
  limits?: LimitsReport;
  burn?: BurnReport;
  machine?: MachineReport;
  reportErrors: Partial<Record<"limits" | "burn" | "machine", string>>;
  past: PastHour[];
  workers?: WorkersReport;
  workersError: string;
  sparks: Record<string, { turns: number; points: string }>;
  run?: {
    key: string;
    detail?: WorkerDetail;
    error?: string;
    chat?: TranscriptEntry[];
    more?: boolean;
    loading?: boolean;
    chatError?: string;
  };
  questions: Tagged<OpenQuestion>[];
  planning: PlanningStatus | null;
  /** The last refusal of plan_start or plan_done, shown next to the planning buttons. */
  planError: string;
  backends: BackendHealth[];
  cooldowns: Cooldown[];
}

export type Line = TranscriptEntry
  | { ts: string; type: "warning"; message: string }
  | { ts: string; type: "info"; text: string };

function emptySpace(name: string): Space {
  return {
    name, live: false, ready: false, refreshing: false, agents: [], projects: [], queue: [], intake: { items: [] },
    metrics: undefined, usage: {}, usageError: "", past: [],
    limits: undefined, burn: undefined, machine: undefined, reportErrors: {},
    workers: undefined, workersError: "", sparks: {}, run: undefined,
    questions: [], planning: null, planError: "", backends: [], cooldowns: [],
  };
}

export const store = reactive({
  info: null as Info | null,
  login: false,
  /** The WebSocket to the page's server is open. */
  live: false,
  spaces: {} as Record<string, Space>,
  /** The workspace filter: "" = All. */
  filter: "",
  notices: [] as { text: string; at: string }[],
  toast: "",
  lines: [] as Line[],
  agentId: "",
  /** The workspace of the followed agent. */
  agentWorkspace: "",
});

/** The page's own workspace (the daemon that serves it). */
export const own = computed(() => store.info?.workspace ?? "");
export const members = computed<GroupMember[]>(() => store.info?.workspaces?.length ? store.info.workspaces
  : [{ name: own.value, machine: store.info?.machine ?? "", local: true, own: true, dir: "", state: "online", online: true, grouped: true }]);
/** More than one workspace on the page: show workspace labels. */
export const grouped = computed(() => members.value.length > 1);

/** The state of a workspace, made on first use. */
export function space(name = own.value): Space {
  return store.spaces[name] ??= emptySpace(name);
}

/** The workspaces the filter shows, in page order, with a status reply. */
export const shown = computed(() => members.value
  .filter(m => !store.filter || m.name === store.filter)
  .map(m => store.spaces[m.name])
  .filter((s): s is Space => !!s?.ready));
/** The own workspace has its first status: the page can show. */
export const ready = computed(() => !!store.spaces[own.value]?.ready);

export const agents = computed(() => shown.value.flatMap(s => s.agents));
export const questions = computed(() => shown.value.flatMap(s => s.questions));
/** Needs me: approvals (a tool call waits for yes or no) apart from questions. */
export const isApproval = (q: OpenQuestion) => q.kind === "approval";
export const approvals = computed(() => questions.value.filter(isApproval));
export const asks = computed(() => questions.value.filter(q => !isApproval(q)));
/** Questions and approvals waiting in every workspace of the page (the filter does not hide them from the tab title). */
export const waiting = computed(() => Object.values(store.spaces).reduce((n, s) => n + s.questions.length, 0));

/** The tab title: a count first when questions or approvals wait for the user. */
export const pageTitle = (title: string, count: number) => (count ? `(${count}) ` : "") + title;
export const demand = computed<Tagged<DemandRow>[]>(() => shown.value.flatMap(s =>
  (s.metrics?.demand ?? []).map(row => ({ ...row, workspace: s.name }))));
export const incoming = computed(() => incomingItems(shown.value.flatMap(s => incomingItems(s.intake.items, s.queue)), []));
export const prs = computed(() => pullRequests(shown.value.flatMap(s => s.intake.items)));
export const current = computed(() => findAgent(store.spaces[store.agentWorkspace]?.agents ?? [], store.agentId) as Tagged<AgentStatus> | undefined);

/** Page links. The own workspace keeps the short form; another workspace's links start with `#/w/<name>/`. */
function link(kind: string, name: string, workspace?: string) {
  const prefix = !workspace || workspace === own.value ? "#/" : "#/w/" + encodeURIComponent(workspace) + "/";
  return prefix + kind + "/" + encodeURIComponent(name);
}
export const agentUrl = (id: string, workspace?: string) => link("agent", id, workspace);
export const workerUrl = (key: string, workspace?: string) => link("worker", key, workspace);
export const projectUrl = (name: string, workspace?: string) => link("project", name, workspace);

export const now = ref(Date.now());

export function age(at?: string) {
  if (!at) return "—";
  const seconds = (now.value - Date.parse(at)) / 1000;
  if (seconds < 60) return "now";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h";
  return Math.floor(seconds / 86400) + "d";
}

export const colors = {
  working: "blue", waiting_ask: "amber", waiting_dialog: "purple", idle: "sub", failed: "red",
};
export const stateName = (state: AgentStatus["state"]) =>
  (state[0]!.toUpperCase() + state.slice(1)).replace("_", " ");
export const memberStates = { online: "Online", offline: "Offline", not_grouped: "Not grouped", connecting: "Connecting" };

let socket: WebSocket | undefined;
let delay = 1000;
let toastTimer: number;

type Request = Extract<ClientMessage, { type: "status" | "subscribe" | "unsubscribe" | "interrupt" | "input" | "user_reply"
  | "limits" | "burn" | "machine" | "usage" | "workers" | "worker" | "worker_history"
  | "queue_add" | "queue_move" | "intake_refresh" | "plan_start" | "plan_done" }>;

/** The workspace's daemon answers and the socket is open. */
export function live(workspace = own.value) {
  return store.live && !!store.spaces[workspace]?.live;
}

/** Sends to one workspace's daemon (default: the own one). False when it cannot be sent now. */
export function send(message: Request, workspace = own.value) {
  if (!live(workspace) || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ ...message, workspace } satisfies ForWorkspace<Request>));
  return true;
}

export function enqueue({ project, title, kind, url, repo, number, workspace }: Tagged<IntakeItem>) {
  send({ type: "queue_add", project, title: title.slice(0, 200), source: { kind, url, repo, number } }, workspace);
}

/** Asks for GitHub data now, in each shown workspace. */
export function refresh() {
  for (const s of shown.value) if (send({ type: "intake_refresh" }, s.name)) s.refreshing = true;
}

export function follow(id: string, workspace = own.value) {
  if (store.agentId === id && store.agentWorkspace === workspace) return;
  if (store.agentId) send({ type: "unsubscribe", agent: store.agentId }, store.agentWorkspace);
  store.agentId = id;
  store.agentWorkspace = workspace;
  store.lines = [];
  if (id) send({ type: "subscribe", agent: id }, workspace);
}

function notify(text: string, at: string, workspace?: string) {
  if (grouped.value && workspace) text = workspace + ": " + text;
  store.notices.unshift({ text, at });
  store.notices.length = Math.min(store.notices.length, 10);
  store.toast = text;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => store.toast = "", 5000);
}

function append(event: AgentEvent) {
  const agent = current.value;
  const ts = new Date().toISOString();
  if (agent && event.type !== "state" && event.type !== "model") agent.lastActivity = ts;
  switch (event.type) {
    case "turn_start":
      store.lines.push(event.source === "user"
        ? { ts, type: "user", text: event.input }
        : { ts, type: "info", text: `[${event.source}] ${event.input}` });
      break;
    case "text": {
      const last = store.lines.at(-1);
      if (last?.type === "assistant") last.text += event.text;
      else store.lines.push({ ts, type: "assistant", text: event.text, model: modelName(agent?.model) ?? undefined });
      break;
    }
    case "model":
      if (agent) agent.model = event.model ?? undefined;
      if (event.text) store.lines.push({ ts, type: "info", text: event.text });
      break;
    case "state":
      if (agent) Object.assign(agent, { state: event.state, detail: event.detail });
      break;
    case "warning":
    case "tool_call":
    case "tool_result":
    case "turn_end":
      store.lines.push({ ...event, ts });
  }
}

const tag = <T extends object>(items: T[] | undefined, workspace: string) => (items ?? []).map(i => ({ ...i, workspace }));

export function receive(message: ForWorkspace<DaemonMessage>) {
  const workspace = message.workspace ?? own.value;
  const s = space(workspace);
  switch (message.type) {
    case "welcome":
      s.live = true;
      delay = 1000;
      send({ type: "status" }, workspace);
      if (store.agentId && store.agentWorkspace === workspace) send({ type: "subscribe", agent: store.agentId }, workspace);
      break;
    case "peer": {
      const { peer } = message;
      const member = store.info?.workspaces?.find(m => m.name === peer.name);
      if (member) Object.assign(member, peer);
      if (peer.reason === undefined && member) delete member.reason;
      // Not online: its data goes away. Its own daemon sends it all again when it is back.
      if (!peer.online) Object.assign(space(peer.name), emptySpace(peer.name));
      break;
    }
    case "status":
      Object.assign(s, {
        ready: true,
        agents: tag(message.agents, workspace),
        projects: message.projects ?? [],
        queue: tag(message.queue, workspace),
        metrics: message.metrics,
        intake: { ...message.intake, items: tag(message.intake?.items, workspace) },
        questions: tag(message.questions, workspace),
        backends: message.backends ?? [],
        cooldowns: message.cooldowns ?? [],
        planning: message.planning ?? null,
      });
      break;
    case "planning":
      s.planning = message.planning;
      s.planError = "";
      break;
    case "usage":
      // Replies for different ranges can arrive out of order. Reports are immutable snapshots.
      if (message.usage.unit === "hour" && s.usage[24]) {
        s.past = markRaw(pastHours(s.past, s.usage[24], message.usage));
      }
      s.usage[message.usage.unit === "hour" ? 24 : message.usage.days.length] = markRaw(message.usage);
      break;
    case "limits":
      s.limits = markRaw(message.limits);
      delete s.reportErrors.limits;
      break;
    case "burn":
      s.burn = markRaw(message.burn);
      delete s.reportErrors.burn;
      break;
    case "machine":
      s.machine = markRaw(message.machine);
      delete s.reportErrors.machine;
      break;
    case "workers": {
      s.workers = markRaw(message.workers);
      s.workersError = "";
      const open = new Set(s.workers.open.map(w => w.key));
      for (const key of Object.keys(s.sparks)) if (!open.has(key)) delete s.sparks[key];
      break;
    }
    case "worker": {
      const { worker, turns } = message.worker;
      if (s.run?.key === worker.key) {
        s.run.detail = markRaw(message.worker);
        s.run.error = "";
      } else if (s.workers?.open.some(w => w.key === worker.key)) {
        s.sparks[worker.key] = { turns: worker.turns, points: sparkline(turns) };
      }
      break;
    }
    case "worker_history": {
      const run = s.run;
      if (!run || run.key !== message.key) break;
      run.loading = false;
      run.chatError = "";
      const entries = message.entries;
      if (message.before) {
        if (run.chat?.[0]?.ts !== message.before) break;
        run.chat = markRaw([...entries, ...run.chat]);
        run.more = message.more;
      } else {
        // Preserve older pages when the newest page overlaps them. A gap requires paging back again.
        const first = entries[0]?.ts;
        const overlap = first && run.chat?.findIndex(line => line.ts === first);
        if (typeof overlap === "number" && overlap > 0) {
          run.chat = markRaw([...run.chat!.slice(0, overlap), ...entries]);
        } else {
          run.chat = markRaw(entries);
          run.more = message.more;
        }
      }
      break;
    }
    case "metrics": s.metrics = message.metrics; break;
    case "queue": s.queue = tag(message.items, workspace); break;
    case "intake": s.intake = { ...message.intake, items: tag(message.intake.items, workspace) }; break;
    case "ok":
      if (message.re === "intake_refresh") s.refreshing = false;
      if (message.re === "plan_start" || message.re === "plan_done") s.planError = "";
      break;
    case "agents": s.agents = tag(message.agents, workspace); break;
    case "questions": s.questions = tag(message.questions, workspace); break;
    case "notice": notify(message.text, message.at, workspace); break;
    case "error":
      if (message.re === "limits" || message.re === "burn" || message.re === "machine") {
        s.reportErrors[message.re] = message.message;
        break;
      }
      if (message.re === "workers") {
        s.workersError = message.message;
        break;
      }
      if (message.re === "worker" || message.re === "worker_history") {
        if (s.run && message.re === "worker") s.run.error = message.message;
        if (s.run && message.re === "worker_history") {
          s.run.chatError = message.message;
          s.run.loading = false;
        }
        break;
      }
      if (message.re === "usage") {
        s.usageError = message.message;
        break;
      }
      if (!message.re || message.re === "intake_refresh") s.refreshing = false;
      if (message.re === "plan_start" || message.re === "plan_done") s.planError = message.message;
      notify(message.message, new Date().toISOString(), workspace);
      break;
    case "history":
      if (workspace === store.agentWorkspace && message.agent === (current.value?.id ?? store.agentId)) store.lines = message.entries;
      break;
    case "event":
      if (workspace === store.agentWorkspace && message.agent === (current.value?.id ?? store.agentId)) append(message.event);
  }
}

function retry() {
  window.setTimeout(() => connect(), delay);
  delay = Math.min(15000, delay * 2);
}

export async function connect() {
  try {
    const response = await fetch("/api/info");
    if (response.status === 401) {
      store.login = true;
      return;
    }
    if (!response.ok) return retry();
    store.info = await response.json();
    const ws = new WebSocket("/ws");
    socket = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      store.live = true;
    };
    ws.onmessage = ({ data }) => receive(JSON.parse(data));
    ws.onclose = async () => {
      store.live = false;
      for (const s of Object.values(store.spaces)) Object.assign(s, { live: false, refreshing: false });
      // Browsers hide the handshake status. Distinguish a refusal from an unreachable daemon.
      if (!opened) {
        try {
          const check = await fetch("/api/info");
          if (check.ok || check.status === 401) {
            store.login = true;
            return;
          }
        } catch { /* offline */ }
      }
      retry();
    };
  } catch {
    retry();
  }
}
