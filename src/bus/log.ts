// Append-only, hash-chained JSONL log. Every bus message goes in with its full text.
//
// The record format is the same as the old orchestrator's `state/messages.jsonl`, so old logs still verify:
//   { seq, at, kind, from, to, text, file, [ref], [re], prev, hash }
// hash = sha256(JSON.stringify(record without hash)); prev = hash of the line before ("" for the first).
// New records may carry extra fields (`id`, `thread`, `meta`); they sit inside the hashed part.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withLock } from "./lock";

export interface LogEntry {
  seq: number;
  at: string;
  /** Old kinds: order, peer, outbox, event, ask, answer, reply, note. New kinds: see `MessageType` in types.ts. */
  kind: string;
  from: string;
  to: string;
  text: string;
  file?: string;
  /** Message id (new records). */
  id?: string;
  /** Thread id (new records). */
  thread?: string;
  /** Type specific fields (urgent, ask kind, paths, ...). */
  meta?: Record<string, unknown>;
  ref?: string;
  re?: number | string;
  prev: string;
  hash: string;
}

/** What a caller gives to `append`. The log adds `seq`, `prev` and `hash`. */
export type NewEntry = Omit<LogEntry, "seq" | "prev" | "hash">;

export interface VerifyResult {
  ok: boolean;
  /** Seq of the first bad record. */
  bad?: number;
  count: number;
  /** Byte-identical repeats of the line before (old write race; warning only). */
  doubles: number[];
  /** Same seq and prev as the line before, own hash valid (old write race; warning if a note names it). */
  siblings: number[];
}

function hashOf(e: Omit<LogEntry, "hash">): string {
  return createHash("sha256").update(JSON.stringify(e)).digest("hex");
}

export class HashLog {
  readonly lockPath: string;

  constructor(readonly path: string, lockPath?: string) {
    this.lockPath = lockPath ?? `${path}.lock`;
  }

  private lines(): string[] {
    return existsSync(this.path) ? readFileSync(this.path, "utf8").split("\n").filter(Boolean) : [];
  }

  read(): LogEntry[] {
    return this.lines().map((l) => JSON.parse(l) as LogEntry);
  }

  /** Read the last record and append under the lock: two writers at once would break the chain. */
  append(e: NewEntry): LogEntry {
    return withLock(this.lockPath, () => {
      const last = this.lines().at(-1);
      const prevEntry = last ? (JSON.parse(last) as LogEntry) : undefined;
      const base = { seq: (prevEntry?.seq ?? 0) + 1, ...e, prev: prevEntry?.hash ?? "" };
      const entry: LogEntry = { ...base, hash: hashOf(base) };
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, JSON.stringify(entry) + "\n");
      return entry;
    });
  }

  /**
   * Checks the hash chain. Two known write races of the old log are warnings, not breaks (the log is never edited):
   * - double line: byte-identical to the line before it;
   * - sibling: same seq and prev as the line before, with a valid own hash. The chain goes on from the last sibling.
   *   The other siblings ("orphans") are covered only when a later "note" entry names their hashes.
   */
  verify(): VerifyResult {
    const lines = this.lines();
    const doubles: number[] = [];
    const siblings: number[] = [];
    const orphans: LogEntry[] = [];
    const notes: string[] = [];
    let prev = "";
    let prevLine = "";
    let prevEntry: LogEntry | undefined;
    let count = 0;
    for (const line of lines) {
      let e: LogEntry;
      try {
        e = JSON.parse(line) as LogEntry;
      } catch {
        return { ok: false, bad: (prevEntry?.seq ?? 0) + 1, count, doubles, siblings };
      }
      if (line === prevLine) {
        doubles.push(e.seq);
        continue;
      }
      const { hash, ...rest } = e;
      const sibling = prevEntry !== undefined && e.seq === prevEntry.seq && e.prev === prevEntry.prev;
      if (sibling) {
        if (hashOf(rest) !== hash) return { ok: false, bad: e.seq, count, doubles, siblings };
        siblings.push(e.seq);
        orphans.push(prevEntry!);
      } else if (e.prev !== prev || hashOf(rest) !== hash) {
        return { ok: false, bad: e.seq, count, doubles, siblings };
      }
      if (e.kind === "note") notes.push(e.text);
      count++;
      prev = hash;
      prevLine = line;
      prevEntry = e;
    }
    const loose = orphans.find((o) => !notes.some((t) => t.includes(o.hash)));
    if (loose) return { ok: false, bad: loose.seq, count, doubles, siblings };
    return { ok: true, count, doubles, siblings };
  }
}
