import summaryPrompt from "./summary-prompt.md" with { type: "text" };
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend, ModelSpec, TurnUsage } from "../backend/types";
import type { Config } from "../config";
import { resolveItems } from "../router/resolve";
import { runTurn, type RetryPolicy } from "../router/retry";
import { renderEntry, turns } from "./handover";
import { maskSecrets, redactEntries } from "./redact";
import type { Entry, SessionStore, StoredSummary } from "./store";

/** The fixed headings of every summary, in order. */
export const SUMMARY_SECTIONS = ["Goal", "Decisions", "Open questions", "Files touched", "Pending messages", "Next step"] as const;

export const SUMMARY_PROMPT: string = summaryPrompt;

/** Summarize when a transcript passes this many estimated tokens and the roster gives the model no limit of its own. */
export const DEFAULT_SUMMARY_AT_TOKENS = 60_000;

/** Rough token count: 4 characters to a token. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export const entriesTokens = (entries: Entry[]) => estimateTokens(entries.map((e) => renderEntry(e, Infinity)).join("\n"));

/** The summary in the fixed shape (all six headings, in order), or undefined if the model's reply does not fit. */
export function normalizeSummary(reply: string): string | undefined {
  const start = reply.search(/^##\s+Goal\s*$/im);
  if (start < 0) return undefined;
  const text = reply.slice(start).trim();
  let from = 0;
  for (const name of SUMMARY_SECTIONS) {
    const m = new RegExp(`^##\\s+${name}\\s*$`, "im").exec(text.slice(from));
    if (!m) return undefined;
    from += m.index + m[0].length;
  }
  return text;
}

export interface ModelSummarizerOptions {
  config: Config;
  /** Starts the CLI for one model. The same factory the agents use. */
  makeBackend: (spec: ModelSpec) => Backend;
  /** Project of the agent: its deny list applies to the summary chain too. */
  project?: string;
  /** Last N turns kept word for word. Default 6. */
  keepTurns?: number;
  /** Folder the summary model runs in. Default: the system temp folder. */
  cwd?: string;
  retry?: Partial<RetryPolicy>;
  now?: () => number;
  /** Called after each summary model turn (also a failed one), for the usage log. `agent`: whose transcript it is. */
  onUsage?: (agent: string, turn: { spec: ModelSpec; usage?: TurnUsage; stop: "done" | "interrupted" | "error"; ms: number }) => void;
}

/**
 * Writes the stored summary of an agent's older turns. The summary model comes from the `summary` chain
 * (providers and project deny list apply); a model that fails or answers in the wrong shape hands over to the next.
 */
export class ModelSummarizer {
  readonly keepTurns: number;

  constructor(private readonly o: ModelSummarizerOptions) {
    this.keepTurns = o.keepTurns ?? 6;
  }

  /** Transcript size where the summary starts, for the model the agent runs on. */
  limitTokens(modelKey?: string): number {
    return (modelKey && this.o.config.models.roster[modelKey]?.summary_at_tokens) || DEFAULT_SUMMARY_AT_TOKENS;
  }

  /**
   * Summarize if the part not yet summarized is over the limit. Returns the stored summary (new or old),
   * or undefined if there is none: nothing to summarize, under the limit, or every summary model failed.
   */
  async ensure(store: SessionStore, opts: { modelKey?: string; force?: boolean } = {}): Promise<StoredSummary | undefined> {
    const all = turns(store.read());
    const cut = all.length - this.keepTurns;
    const prior = store.readSummary();
    if (cut <= 0 || (prior && prior.covers >= cut)) return prior;

    const from = Math.min(prior?.covers ?? 0, cut);
    const fresh = all.slice(from, cut).flat();
    const size = entriesTokens(all.slice(from).flat()) + (prior ? estimateTokens(prior.text) : 0);
    if (!opts.force && size <= this.limitTokens(opts.modelKey)) return prior;

    const { entries, dropped } = redactEntries(fresh);
    const input = [
      prior ? `## Earlier summary\n${prior.text}\n` : "",
      "## Log to summarize",
      entries.map((e) => renderEntry(e, 1500)).filter(Boolean).join("\n"),
    ].join("\n");

    const { candidates } = resolveItems(this.o.config, this.o.config.models.chains.summary, { route: undefined, openrouterSpent: undefined }, this.o.project);
    for (const c of candidates) {
      const reply = await this.ask(c.spec, input, store.agent).catch(() => undefined);
      const text = reply && normalizeSummary(reply);
      if (!text) continue;
      const total = dropped + (prior?.dropped ?? 0);
      const note = dropped ? `\n\nNote: ${dropped} tool output(s) were left out of this summary because they looked like keys or tokens.` : "";
      const summary: StoredSummary = {
        covers: cut,
        text: maskSecrets(text) + note,
        model: c.spec.key,
        ts: new Date((this.o.now ?? Date.now)()).toISOString(),
        dropped: total,
      };
      store.writeSummary(summary);
      return summary;
    }
    return prior;
  }

  /** One turn on one model. Throws on an error event; the caller tries the next model. */
  private async ask(spec: ModelSpec, input: string, agent: string): Promise<string> {
    const backend = this.o.makeBackend(spec);
    const started = Date.now();
    const report = (stop: "done" | "interrupted" | "error", usage?: TurnUsage) =>
      this.o.onUsage?.(agent, { spec, stop, ms: Date.now() - started, ...(usage ? { usage } : {}) });
    try {
      await backend.start({ role: "reviewer", cwd: this.o.cwd ?? tmpdir(), systemPrompt: SUMMARY_PROMPT, mcpServers: [] });
      let text = "";
      for await (const e of runTurn(backend, input, { policy: this.o.retry, label: spec.key })) {
        if (e.type === "text") text += e.text;
        if (e.type === "turn_end") report(e.stopReason, e.usage);
        if (e.type === "error" && !e.willRetry) report("error");
        if (e.type === "error") throw new Error(`${e.reason}: ${e.message}`);
      }
      return text;
    } finally {
      await backend.stop().catch(() => {});
    }
  }
}
