import { computed, reactive, ref } from "vue";
import type {
  AgentEvent, AgentStatus, BackendHealth, ClientMessage, Cooldown, DaemonMessage, IntakeItem, IntakeState,
  Metrics, OpenQuestion, PlanningStatus, ProjectRepos, QueueItem, TranscriptEntry,
} from "../../src/daemon/protocol";
import { incomingItems, pullRequests } from "./flow";
import { findAgent, modelName } from "../../src/view/adapter";

export interface Info {
  workspace: string;
  profile: string;
  machine: string;
  version: string;
  workspaces: { name: string; machine: string; local: boolean }[];
}

type Line = TranscriptEntry
  | { ts: string; type: "warning"; message: string }
  | { ts: string; type: "info"; text: string };

export const store = reactive({
  info: null as Info | null,
  login: false,
  live: false,
  ready: false,
  agents: [] as AgentStatus[],
  projects: [] as ProjectRepos[],
  queue: [] as QueueItem[],
  intake: { items: [] } as IntakeState,
  metrics: undefined as Metrics | undefined,
  refreshing: false,
  questions: [] as OpenQuestion[],
  planning: null as PlanningStatus | null,
  /** The last refusal of plan_start or plan_done, shown next to the planning buttons. */
  planError: "",
  backends: [] as BackendHealth[],
  cooldowns: [] as Cooldown[],
  notices: [] as { text: string; at: string }[],
  toast: "",
  lines: [] as Line[],
  agentId: "",
});

export const current = computed(() => findAgent(store.agents, store.agentId));
export const agentUrl = (id: string) => "#/agent/" + encodeURIComponent(id);

/** Needs me: approvals (a tool call waits for yes or no) apart from questions. */
export const isApproval = (q: OpenQuestion) => q.kind === "approval";
export const approvals = computed(() => store.questions.filter(isApproval));
export const asks = computed(() => store.questions.filter(q => !isApproval(q)));

/** The tab title: a count first when questions or approvals wait for the user. */
export const pageTitle = (title: string, waiting: number) => (waiting ? `(${waiting}) ` : "") + title;

export const projectUrl = (name: string) => "#/project/" + encodeURIComponent(name);
export const incoming = computed(() => incomingItems(store.intake.items, store.queue));
export const prs = computed(() => pullRequests(store.intake.items));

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

let socket: WebSocket | undefined;
let delay = 1000;
let toastTimer: number;

type Request = Extract<ClientMessage, { type: "status" | "subscribe" | "unsubscribe" | "interrupt" | "input" | "user_reply"
  | "queue_add" | "queue_move" | "intake_refresh" | "plan_start" | "plan_done" }>;

export function send(message: Request) {
  if (!store.live || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

export function enqueue({ project, title, kind, url, repo, number }: IntakeItem) {
  send({ type: "queue_add", project, title: title.slice(0, 200), source: { kind, url, repo, number } });
}

export function follow(id: string) {
  if (store.agentId === id) return;
  if (store.agentId) send({ type: "unsubscribe", agent: store.agentId });
  store.agentId = id;
  store.lines = [];
  if (id) send({ type: "subscribe", agent: id });
}

function notify(text: string, at: string) {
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

export function receive(message: DaemonMessage) {
  switch (message.type) {
    case "welcome":
      store.live = true;
      delay = 1000;
      send({ type: "status" });
      if (store.agentId) send({ type: "subscribe", agent: store.agentId });
      break;
    case "status":
      store.ready = true;
      store.agents = message.agents;
      store.projects = message.projects ?? [];
      store.queue = message.queue ?? [];
      store.metrics = message.metrics;
      store.intake = message.intake ?? { items: [] };
      store.questions = message.questions;
      store.backends = message.backends ?? [];
      store.cooldowns = message.cooldowns ?? [];
      store.planning = message.planning ?? null;
      break;
    case "planning":
      store.planning = message.planning;
      store.planError = "";
      break;
    case "metrics": store.metrics = message.metrics; break;
    case "queue": store.queue = message.items; break;
    case "intake": store.intake = message.intake; break;
    case "ok":
      if (message.re === "intake_refresh") store.refreshing = false;
      if (message.re === "plan_start" || message.re === "plan_done") store.planError = "";
      break;
    case "agents": store.agents = message.agents; break;
    case "questions": store.questions = message.questions; break;
    case "notice": notify(message.text, message.at); break;
    case "error":
      if (!message.re || message.re === "intake_refresh") store.refreshing = false;
      if (message.re === "plan_start" || message.re === "plan_done") store.planError = message.message;
      notify(message.message, new Date().toISOString());
      break;
    case "history":
      if (message.agent === (current.value?.id ?? store.agentId)) store.lines = message.entries;
      break;
    case "event":
      if (message.agent === (current.value?.id ?? store.agentId)) append(message.event);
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
    ws.onopen = () => opened = true;
    ws.onmessage = ({ data }) => receive(JSON.parse(data));
    ws.onclose = async () => {
      store.live = false;
      store.refreshing = false;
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
