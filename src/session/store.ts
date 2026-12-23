import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BackendEvent } from "../backend/types";

/** One line of an agent's transcript. */
export type Entry =
  | { ts: string; type: "user"; text: string }
  | { ts: string; type: "assistant"; text: string; model?: string }
  | { ts: string; type: "tool_call"; id: string; name: string; input: unknown }
  | { ts: string; type: "tool_result"; id: string; output: string; isError?: boolean }
  | { ts: string; type: "model_switch"; from: string | null; to: string | null; reason: string; text: string }
  | { ts: string; type: "turn_end"; stopReason: "done" | "interrupted" | "error"; error?: string };

type NoTs<T> = T extends unknown ? Omit<T, "ts"> : never;
export type NewEntry = NoTs<Entry>;

/** Agent names become file names: keep them plain. */
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Append-only JSONL transcript for one agent: `<dir>/<agent>.jsonl`.
 * kmalu owns this transcript; a backend session is only a cache of it.
 */
export class SessionStore {
  readonly path: string;

  constructor(dir: string, readonly agent: string, private readonly now: () => number = Date.now) {
    if (!AGENT_NAME.test(agent)) throw new Error(`bad agent name "${agent}"`);
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${agent}.jsonl`);
  }

  append(entry: NewEntry): Entry {
    const full = { ts: new Date(this.now()).toISOString(), ...entry } as Entry;
    appendFileSync(this.path, `${JSON.stringify(full)}\n`);
    return full;
  }

  /** All entries. A torn last line (crash mid-write) is skipped. */
  read(): Entry[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const out: Entry[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as Entry);
      } catch {
        // skip a partial line
      }
    }
    return out;
  }
}

/**
 * Turns a backend's event stream into transcript entries. Text pieces are joined into one
 * assistant entry, written when a tool call, the turn end or an error closes it.
 */
export class TurnRecorder {
  private text = "";

  constructor(private readonly store: SessionStore, private readonly model?: string) {}

  user(text: string) {
    this.store.append({ type: "user", text });
  }

  event(e: BackendEvent) {
    switch (e.type) {
      case "text":
        this.text += e.text;
        return;
      case "tool_call":
        this.flush();
        this.store.append({ type: "tool_call", id: e.id, name: e.name, input: e.input });
        return;
      case "tool_result":
        this.flush();
        this.store.append({ type: "tool_result", id: e.id, output: e.output, ...(e.isError ? { isError: true } : {}) });
        return;
      case "turn_end":
        this.flush();
        this.store.append({ type: "turn_end", stopReason: e.stopReason });
        return;
      case "error":
        if (e.willRetry) return;
        this.flush();
        this.store.append({ type: "turn_end", stopReason: "error", error: `${e.reason}: ${e.message}` });
        return;
      case "warning":
        return;
    }
  }

  private flush() {
    if (!this.text) return;
    this.store.append({ type: "assistant", text: this.text, ...(this.model ? { model: this.model } : {}) });
    this.text = "";
  }
}
