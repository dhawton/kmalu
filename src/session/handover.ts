import type { Entry, StoredSummary } from "./store";

/**
 * Builds a summary of the older part of a transcript. A later step plugs in a model call
 * (compaction); for now kmalu ships `plainSummary`, which needs no model.
 */
export interface Summarizer {
  summarize(older: Entry[]): Promise<string>;
}

export interface Handover {
  /** Unchanged system prompt for the new backend session. */
  systemPrompt: string;
  /** Summary of everything before the recent turns ("" if nothing is older). */
  summary: string;
  /** The last N turns, each starting at a user entry. */
  recent: Entry[][];
  /** The text to send as the first input of the new session. */
  context: string;
}

/** Split a transcript into turns: each turn starts at a "user" entry. Entries before the first user entry form turn 0. */
export function turns(entries: Entry[]): Entry[][] {
  const out: Entry[][] = [];
  for (const e of entries) {
    if (e.type === "user" || out.length === 0) out.push([]);
    out[out.length - 1]!.push(e);
  }
  return out;
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}… [${s.length - max} more chars]` : s);

export function renderEntry(e: Entry, max = 2000): string {
  switch (e.type) {
    case "user":
      return `User: ${clip(e.text, max)}`;
    case "assistant":
      return `Assistant: ${clip(e.text, max)}`;
    case "tool_call":
      return `Tool call ${e.name} (${e.id}): ${clip(JSON.stringify(e.input), max)}`;
    case "tool_result":
      return `Tool result (${e.id})${e.isError ? " [error]" : ""}: ${clip(e.output, max)}`;
    case "model_switch":
      return `[${e.text}]`;
    case "turn_end":
      return e.stopReason === "done" ? "" : `[turn ${e.stopReason}${e.error ? `: ${e.error}` : ""}]`;
  }
}

/** Summary without a model: the user requests of the older turns, one line each. */
export const plainSummary: Summarizer = {
  async summarize(older) {
    const asks = older.filter((e) => e.type === "user").map((e) => `- ${clip(e.text.replace(/\s+/g, " "), 200)}`);
    return asks.length ? `Earlier requests in this session:\n${asks.join("\n")}` : "";
  },
};

/** Over this many estimated tokens a transcript is no longer sent as is. */
const SMALL_TOKENS = 60_000;

/**
 * Hand-over for a new backend session (after a model switch or a restart): system prompt + summary + last N turns.
 * - With a stored summary: the summary, then every turn after the ones it covers (at least the last N), word for word.
 * - Without one, and a small transcript: the whole transcript as is.
 * - Otherwise the `summarizer` hook (or the plain list of requests) covers the older turns.
 */
export async function buildHandover(opts: {
  systemPrompt: string;
  entries: Entry[];
  lastTurns?: number;
  summarizer?: Summarizer;
  stored?: StoredSummary;
  /** Size under which a transcript without a summary goes as is. Default 60000 estimated tokens. */
  smallTokens?: number;
}): Promise<Handover> {
  const all = turns(opts.entries);
  let summary = "";
  let recent: Entry[][];

  if (opts.stored && opts.stored.covers <= all.length) {
    const n = opts.lastTurns ?? 6;
    const firstRecent = Math.max(0, all.length - Math.max(0, n));
    summary = opts.stored.text;
    recent = all.slice(Math.min(opts.stored.covers, firstRecent));
  } else if (opts.lastTurns === undefined && !opts.summarizer && estimate(opts.entries) <= (opts.smallTokens ?? SMALL_TOKENS)) {
    recent = all;
  } else {
    const n = opts.lastTurns ?? 6;
    recent = n > 0 ? all.slice(-n) : [];
    const older = all.slice(0, all.length - recent.length).flat();
    summary = older.length ? await (opts.summarizer ?? plainSummary).summarize(older) : "";
  }

  const parts = ["[kmalu: this session continues earlier work on another model. Context follows.]"];
  if (summary) parts.push(`## Summary\n${summary}`);
  if (recent.length) {
    const body = recent.map((t) => t.map((e) => renderEntry(e)).filter(Boolean).join("\n")).join("\n\n");
    parts.push(`## ${summary ? "Last" : "All"} ${recent.length} turn(s)\n${body}`);
  }
  return { systemPrompt: opts.systemPrompt, summary, recent, context: parts.join("\n\n") };
}

const estimate = (entries: Entry[]) => Math.ceil(entries.map((e) => renderEntry(e, Infinity)).join("\n").length / 4);
