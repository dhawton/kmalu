import type { FailReason, Health, ModelSpec } from "../backend/types";
import type { ChainName, Config, Route } from "../config";
import { effectiveRoute, resolveChain, resolveItems, type Candidate } from "./resolve";
import { MemoryState, type RouterState, type StateStore } from "./state";

/** What an agent runs: a chain for a project, or one named model (`--model`). */
export interface Assignment {
  chain: ChainName;
  project?: string;
  /** Roster key (optionally "key:effort") that the user named. Overrides the chain. */
  model?: string;
  /** Used when every model of `chain` is out (planning mode falls back to the orchestrator chain). */
  fallback?: ChainName;
}

export type SwitchReason = FailReason | "cooldown_over" | "unhealthy" | "window_full" | "route" | "planning" | "planning_done";

/** One log record per switch. `text` is the one line shown to the user. */
export interface SwitchRecord {
  ts: string;
  kind: "model_switch" | "route_switch";
  agent: string;
  from: string;
  to: string | null;
  reason: SwitchReason;
  text: string;
}

export type TurnPlan =
  | { ok: true; candidate: Candidate; notice?: SwitchRecord }
  | { ok: false; notice: SwitchRecord; why: string[] };

export interface FailInfo {
  reason: FailReason;
  message?: string;
  retryAfterMs?: number;
  willRetry?: boolean;
  /** Shown in the notice instead of the reason. */
  label?: SwitchReason;
  /** When the vendor says the limit resets. */
  resetsAt?: Date;
}

export interface RouterOptions {
  state?: StateStore;
  now?: () => number;
  log?: (record: SwitchRecord) => void;
}

const REASON_TEXT: Record<SwitchReason, string> = {
  rate_limit: "rate-limited",
  quota: "out of quota",
  out_of_credits: "out of credits",
  auth: "login failed",
  crash: "crashed",
  timeout: "timed out",
  refused: "refused",
  other: "failed",
  cooldown_over: "cooldown over",
  unhealthy: "unhealthy",
  window_full: "request window full",
  route: "route changed",
  planning: "planning mode on",
  planning_done: "planning mode off",
};

interface Block {
  until: number;
  reason: SwitchReason;
  /** The backend's own words, short (see `brief`). */
  detail?: string;
}

const DETAIL_MAX = 120;

/**
 * One short line from a backend error for a switch notice: no escape codes, one line, at most DETAIL_MAX characters.
 * Undefined when it adds nothing to the reason (empty, or only the reason code or its notice text).
 */
export function brief(message: string | undefined, reason: SwitchReason): string | undefined {
  // eslint-disable-next-line no-control-regex
  const line = (message ?? "").replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\s+/g, " ").trim();
  if (!line || line === reason || line.toLowerCase() === REASON_TEXT[reason]) return undefined;
  return line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX - 1).trimEnd()}…` : line;
}

interface AgentState {
  assignment: Assignment;
  current?: Candidate;
  /** Why the assignment changed: the reason of the next switch notice. */
  reassigned?: SwitchReason;
}

/** Key for per-model state: the same roster model on another provider is a different target. */
const target = (spec: Pick<ModelSpec, "key" | "provider">) => `${spec.key}@${spec.provider}`;

/**
 * Picks a model for each agent. Rules:
 * - first model of the chain that is (a) from an allowed provider, (b) not denied for the project,
 *   (c) healthy, (d) not cooling down, (e) within its request window;
 * - a failure only marks the model; the agent switches at its next turn edge (`beforeTurn`), never mid-turn;
 * - after the cooldown the agent goes back to the first model;
 * - `out_of_credits` on OpenRouter moves the open-weights route to `when_openrouter_spent` until `setRoute("openrouter")`.
 */
export class Router {
  private readonly store: StateStore;
  private state: RouterState;
  private readonly now: () => number;
  private readonly log: (r: SwitchRecord) => void;
  private readonly cooldowns = new Map<string, Block>();
  private readonly unhealthy = new Map<string, { until?: number; reason: FailReason }>();
  private readonly agents = new Map<string, AgentState>();

  constructor(readonly config: Config, opts: RouterOptions = {}) {
    this.store = opts.state ?? new MemoryState();
    this.state = this.store.load();
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  get cooldownMs() {
    return this.config.models.cooldown_minutes * 60_000;
  }

  route(project?: string): Route {
    return effectiveRoute(this.config, this.state, project);
  }

  /** Candidates for an assignment after the static filters (a) and (b). */
  candidates(a: Assignment): Candidate[] {
    const { candidates } = a.model
      ? resolveItems(this.config, [a.model], this.state, a.project)
      : resolveChain(this.config, a.chain, this.state, a.project);
    if (!a.fallback || a.model) return candidates;
    const seen = new Set(candidates.map((c) => `${target(c.spec)}:${c.spec.effort ?? ""}`));
    const offset = this.config.models.chains[a.chain].length;
    const more = resolveChain(this.config, a.fallback, this.state, a.project).candidates
      .filter((c) => !seen.has(`${target(c.spec)}:${c.spec.effort ?? ""}`))
      .map((c) => ({ ...c, index: c.index + offset }));
    return [...candidates, ...more];
  }

  /** Why a candidate cannot run now, or undefined if it can: (c) health, (d) cooldown, (e) request window. */
  blocked(c: Candidate): SwitchReason | undefined {
    const now = this.now();
    const t = target(c.spec);
    const sick = this.unhealthy.get(t);
    if (sick) {
      if (sick.until === undefined || sick.until > now) return "unhealthy";
      this.unhealthy.delete(t);
    }
    const cool = this.cooldowns.get(t);
    if (cool) {
      if (cool.until > now) return cool.reason;
      this.cooldowns.delete(t);
    }
    if (c.limit && this.requestsInWindow(c) >= c.limit.max) return "window_full";
    return undefined;
  }

  /** " (the backend's words)" when the candidate cools down for this reason and the error said more; else "". */
  private detail(c: Candidate, reason: SwitchReason): string {
    const b = this.cooldowns.get(target(c.spec));
    return b?.detail && b.reason === reason ? ` (${b.detail})` : "";
  }

  /** Models that are cooling down or unhealthy now, with the time they come back (unhealthy with no time: none). */
  activeCooldowns(): { model: string; provider: string; until?: number; reason: SwitchReason | FailReason }[] {
    const now = this.now();
    const out: { model: string; provider: string; until?: number; reason: SwitchReason | FailReason }[] = [];
    const split = (t: string) => {
      const at = t.lastIndexOf("@");
      return { model: t.slice(0, at), provider: t.slice(at + 1) };
    };
    for (const [t, b] of this.cooldowns) if (b.until > now) out.push({ ...split(t), until: b.until, reason: b.reason });
    for (const [t, s] of this.unhealthy) if (s.until === undefined || s.until > now) out.push({ ...split(t), ...(s.until !== undefined ? { until: s.until } : {}), reason: s.reason });
    return out;
  }

  /** The model to use now, without touching any agent. */
  pick(a: Assignment): Candidate | undefined {
    return this.candidates(a).find((c) => !this.blocked(c));
  }

  /**
   * Register an agent. Its first `beforeTurn` picks the model. With `reason`, a registered agent keeps its current
   * model until its next turn edge, and the switch notice there gives that reason.
   */
  assign(agent: string, a: Assignment, reason?: SwitchReason) {
    const prev = reason ? this.agents.get(agent) : undefined;
    this.agents.set(agent, { assignment: a, ...(prev?.current ? { current: prev.current, reassigned: reason } : {}) });
  }

  current(agent: string): Candidate | undefined {
    return this.agents.get(agent)?.current;
  }

  /** Call at every turn edge. Returns the model for the next turn and a notice if it changed. */
  beforeTurn(agent: string): TurnPlan {
    const st = this.agents.get(agent);
    if (!st) throw new Error(`unknown agent "${agent}"`);
    const list = this.candidates(st.assignment);
    const next = list.find((c) => !this.blocked(c));
    const prev = st.current;

    if (!next) {
      const why = list.map((c) => `${c.spec.key}: ${REASON_TEXT[this.blocked(c)!]}`);
      if (!list.length) why.push(`no model in chain "${st.assignment.chain}" is allowed`);
      const reason = prev ? (this.blocked(prev) ?? "other") : "other";
      const from = prev ? prev.name : "-";
      const text = prev
        ? `kmalu: ${agent} ${prev.name} ${REASON_TEXT[reason]}${this.detail(prev, reason)}, no model left`
        : `kmalu: ${agent} no model available for ${st.assignment.model ?? st.assignment.chain}`;
      const notice = this.record({ kind: "model_switch", agent, from, to: null, reason, text });
      st.current = undefined;
      return { ok: false, notice, why };
    }

    st.current = next;
    const reassigned = st.reassigned;
    delete st.reassigned;
    if (!prev || (target(prev.spec) === target(next.spec) && prev.spec.effort === next.spec.effort)) {
      return { ok: true, candidate: next };
    }
    const reason: SwitchReason = reassigned ?? this.blocked(prev) ?? (next.index < prev.index ? "cooldown_over" : "route");
    const text = `kmalu: ${agent} ${prev.name} ${REASON_TEXT[reason]}${this.detail(prev, reason)}, now ${next.name}`;
    return { ok: true, candidate: next, notice: this.record({ kind: "model_switch", agent, from: prev.spec.key, to: next.spec.key, reason, text }) };
  }

  /**
   * A backend error for an agent's current model. Marks the model; the agent switches at its next
   * `beforeTurn`. Returns route-switch records, if any (OpenRouter out of credits).
   */
  fail(agent: string, info: FailInfo): SwitchRecord[] {
    if (info.willRetry) return [];
    const cur = this.agents.get(agent)?.current;
    if (!cur) return [];
    return this.markFailed(cur.spec, info);
  }

  /** Mark a model as failed, from a backend error or a health check. */
  markFailed(spec: Pick<ModelSpec, "key" | "provider">, info: FailInfo): SwitchRecord[] {
    if (info.reason === "out_of_credits" && spec.provider === "openrouter") return this.spendOpenrouter();
    const until = info.resetsAt?.getTime() ?? this.now() + Math.max(this.cooldownMs, info.retryAfterMs ?? 0);
    const reason = info.label ?? info.reason;
    const block: Block = { until, reason, detail: brief(info.message, reason) };
    if (info.reason === "auth") {
      // A login covers every model of the provider.
      for (const key of Object.keys(this.config.models.roster)) this.cooldowns.set(target({ key, provider: spec.provider }), block);
    } else {
      this.cooldowns.set(target(spec), block);
    }
    return [];
  }

  /** Result of a health check (at start and each hour). */
  setHealth(spec: Pick<ModelSpec, "key" | "provider">, h: Health): SwitchRecord[] {
    const t = target(spec);
    if (h.ok) {
      this.unhealthy.delete(t);
      return [];
    }
    if (h.reason === "out_of_credits" && spec.provider === "openrouter") return this.spendOpenrouter();
    this.unhealthy.set(t, { until: h.resetsAt?.getTime(), reason: h.reason ?? "other" });
    return [];
  }

  /** Count one request of the agent's current model (for request windows). Call once per turn sent. */
  recordRequest(agent: string) {
    const cur = this.agents.get(agent)?.current;
    if (!cur?.limit) return;
    const list = this.prune(cur);
    list.push(this.now());
    this.state.requests[cur.spec.key] = list;
    this.store.save(this.state);
  }

  requestsInWindow(c: Candidate): number {
    return this.prune(c).length;
  }

  /** `kmalu route <route>`. "openrouter" clears the spent mark and any forced route. */
  setRoute(route: Route): SwitchRecord {
    const before = this.route();
    if (route === "openrouter") {
      delete this.state.route;
      delete this.state.openrouterSpent;
      if (this.route() !== "openrouter") this.state.route = "openrouter";
    } else {
      this.state.route = route;
    }
    this.store.save(this.state);
    return this.record({ kind: "route_switch", agent: "route", from: before, to: route, reason: "route", text: `kmalu: route ${before}, now ${route} (set by hand)` });
  }

  private spendOpenrouter(): SwitchRecord[] {
    if (this.state.openrouterSpent) return [];
    const before = this.route();
    this.state.openrouterSpent = { at: new Date(this.now()).toISOString() };
    this.store.save(this.state);
    const after = this.route();
    const to = this.config.workspace.open_weights?.when_openrouter_spent ?? "opencode-go";
    const text = `kmalu: route openrouter out of credits, now ${to} (run "kmalu route openrouter" after adding credits)`;
    return [this.record({ kind: "route_switch", agent: "route", from: before === after ? "openrouter" : before, to, reason: "out_of_credits", text })];
  }

  private prune(c: Candidate): number[] {
    const since = this.now() - c.limit!.windowMs;
    return (this.state.requests[c.spec.key] ?? []).filter((t) => t > since);
  }

  private record(r: Omit<SwitchRecord, "ts">): SwitchRecord {
    const rec = { ts: new Date(this.now()).toISOString(), ...r };
    this.log(rec);
    return rec;
  }
}
