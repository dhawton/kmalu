import type { ModelSpec, Provider } from "../backend/types";
import type { ChainName, Config, Effort, Route } from "../config";
import type { RouterState } from "./state";

/** One model of a chain, made concrete for one project and the current route. */
export interface Candidate {
  /** Position in the chain (0 = first choice). */
  index: number;
  /** Display name, e.g. "Sonnet". */
  name: string;
  spec: ModelSpec;
  /** Request window, if the model has one. */
  limit?: { max: number; windowMs: number };
}

export interface Skipped {
  index: number;
  key: string;
  why: string;
}

export interface Resolved {
  candidates: Candidate[];
  /** Models dropped by the static filters (provider, project deny list, missing route). */
  skipped: Skipped[];
}

/** The open-weights route a project uses right now. */
export function effectiveRoute(config: Config, state: Pick<RouterState, "route" | "openrouterSpent">, project?: string): Route {
  if (state.route) return state.route;
  const ow = config.workspace.open_weights;
  const route = (project && ow?.projects[project]) || ow?.route || "opencode-go";
  if (route === "openrouter" && state.openrouterSpent) return ow?.when_openrouter_spent ?? "opencode-go";
  return route;
}

export function parseItem(item: string): { key: string; effort?: Effort } {
  const [key, effort] = item.split(":") as [string, Effort | undefined];
  return effort ? { key, effort } : { key };
}

/** A chain for a project, with the static filters applied: (a) allowed provider, (b) not denied for the project. */
export function resolveChain(
  config: Config,
  chain: ChainName,
  state: Pick<RouterState, "route" | "openrouterSpent">,
  project?: string,
): Resolved {
  return resolveItems(config, config.models.chains[chain], state, project);
}

export function resolveItems(
  config: Config,
  items: readonly string[],
  state: Pick<RouterState, "route" | "openrouterSpent">,
  project?: string,
): Resolved {
  const { workspace, models } = config;
  if (project !== undefined && !(project in workspace.projects)) throw new Error(`unknown project "${project}"`);
  const deny = new Set(project ? workspace.projects[project]!.deny_models : []);
  const route = effectiveRoute(config, state, project);
  const candidates: Candidate[] = [];
  const skipped: Skipped[] = [];

  items.forEach((item, index) => {
    const { key, effort } = parseItem(item);
    const entry = models.roster[key];
    if (!entry) return void skipped.push({ index, key, why: "unknown model" });
    if (deny.has(key)) return void skipped.push({ index, key, why: `denied for ${project}` });

    let provider: Provider;
    let model: string;
    if (entry.routes) {
      // A model with only an OpenCode Go route (Grok) goes through Go on either route.
      const r: Route | undefined = entry.routes[route] ? route : entry.routes["opencode-go"] ? "opencode-go" : undefined;
      if (!r) return void skipped.push({ index, key, why: `no ${route} route` });
      provider = r;
      model = entry.routes[r]!;
    } else {
      provider = entry.provider!;
      model = entry.model!;
    }
    if (!workspace.providers.includes(provider)) return void skipped.push({ index, key, why: `provider ${provider} not allowed` });

    const spec: ModelSpec = {
      key,
      provider,
      backend: entry.backend,
      model,
      auth: provider === "openrouter" ? { kind: "api_key", env: models.openrouter_key_env } : { kind: "login" },
    };
    const e = effort ?? entry.effort;
    if (e) spec.effort = e;

    const candidate: Candidate = { index, name: entry.name, spec };
    if (entry.limit) {
      const [, name] = entry.limit.split(".") as [string, string];
      const hours = Number(/_per_(\d+)h$/.exec(name)![1]);
      candidate.limit = { max: models.opencode_go[name]!, windowMs: hours * 3_600_000 };
    }
    candidates.push(candidate);
  });
  return { candidates, skipped };
}

/** "sonnet", "grok-4.7:high (opencode-go)" — for `kmalu check`. */
export function describe(c: Candidate): string {
  const effort = c.spec.effort ? `:${c.spec.effort}` : "";
  const via = c.spec.backend === "opencode" ? ` (${c.spec.provider})` : "";
  return `${c.spec.key}${effort}${via}`;
}
