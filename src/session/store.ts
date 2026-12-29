import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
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

/** A stored summary of the first `covers` turns of a transcript (turns as in `turns()`; the transcript only grows, so they stay the same). */
export interface StoredSummary {
  /** How many turns, counted from the start, the summary covers. */
  covers: number;
  text: string;
  /** Roster key of the model that wrote it. */
  model: string;
  ts: string;
  /** Tool outputs left out because they looked like keys or tokens. */
  dropped: number;
}

/** How much `tail` reads at first. */
const TAIL_BYTES = 64 * 1024;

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

  /** Where the summary lives: `<dir>/<agent>.summary.json`. */
  get summaryPath() {
    return this.path.replace(/\.jsonl$/, ".summary.json");
  }

  readSummary(): StoredSummary | undefined {
    try {
      const v = JSON.parse(readFileSync(this.summaryPath, "utf8")) as StoredSummary;
      return typeof v.text === "string" && Number.isInteger(v.covers) ? v : undefined;
    } catch {
      return undefined;
    }
  }

  writeSummary(summary: StoredSummary) {
    const tmp = `${this.summaryPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(summary));
    renameSync(tmp, this.summaryPath);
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
    return parseEntries(text);
  }

  /**
   * The newest entries, read from the end of the file, so a long transcript costs little. Reads further back until
   * `want` accepts one of them (default: any entry) or the whole file is read.
   */
  tail(want: (e: Entry) => boolean = () => true): Entry[] {
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    try {
      const size = fstatSync(fd).size;
      for (let bytes = Math.min(TAIL_BYTES, size); ; bytes = Math.min(bytes * 4, size)) {
        const buf = Buffer.alloc(bytes);
        const got = buf.subarray(0, readSync(fd, buf, 0, bytes, size - bytes));
        // The first line is cut, unless this is the whole file.
        const entries = parseEntries(got.subarray(bytes < size ? got.indexOf(0x0a) + 1 : 0).toString("utf8"));
        if (bytes === size || entries.some(want)) return entries;
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Gives `line` each whole line from byte `offset` on. Returns the offset for the next call. No file: nothing. */
  readLines(offset: number, line: (text: string) => void): number {
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw e;
    }
    try {
      const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - offset));
      const got = buf.subarray(0, buf.length ? readSync(fd, buf, 0, buf.length, offset) : 0);
      // A line still being written stays for the next call.
      const end = got.lastIndexOf(0x0a) + 1;
      for (const text of got.subarray(0, end).toString("utf8").split("\n")) if (text) line(text);
      return offset + end;
    } finally {
      closeSync(fd);
    }
  }
}

function parseEntries(text: string): Entry[] {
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
