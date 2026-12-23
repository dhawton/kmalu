import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HashLog } from "./log";

const tmpLog = () => new HashLog(join(mkdtempSync(join(tmpdir(), "kmalu-log-")), "state", "messages.jsonl"));
const entry = (text: string) => ({ at: "2026-01-01T00:00:00.000Z", kind: "order", from: "orch", to: "w1", text });

describe("HashLog", () => {
  test("appends a chain that verifies", () => {
    const log = tmpLog();
    expect(log.verify()).toMatchObject({ ok: true, count: 0 });
    const a = log.append(entry("one"));
    const b = log.append(entry("two"));
    expect(a.seq).toBe(1);
    expect(a.prev).toBe("");
    expect(b.prev).toBe(a.hash);
    expect(log.verify()).toMatchObject({ ok: true, count: 2 });
    expect(log.read().map((e) => e.text)).toEqual(["one", "two"]);
  });

  test("a changed text fails verify and names the record", () => {
    const log = tmpLog();
    log.append(entry("one"));
    log.append(entry("two"));
    log.append(entry("three"));
    writeFileSync(log.path, readFileSync(log.path, "utf8").replace("two", "TWO"));
    expect(log.verify()).toMatchObject({ ok: false, bad: 2 });
  });

  test("a removed line fails verify", () => {
    const log = tmpLog();
    log.append(entry("one"));
    log.append(entry("two"));
    log.append(entry("three"));
    const lines = readFileSync(log.path, "utf8").split("\n").filter(Boolean);
    writeFileSync(log.path, [lines[0], lines[2]].join("\n") + "\n");
    expect(log.verify().ok).toBe(false);
  });

  test("a garbage line fails verify", () => {
    const log = tmpLog();
    log.append(entry("one"));
    appendFileSync(log.path, "not json\n");
    expect(log.verify().ok).toBe(false);
  });

  test("an old-format log (written by the old orchestrator code) still verifies, and can be extended", () => {
    const log = tmpLog();
    // Same algorithm as the old bus.ts: hash = sha256(JSON.stringify({seq, ...e, prev})).
    let prev = "";
    const lines: string[] = [];
    for (const [i, kind] of ["order", "peer", "outbox"].entries()) {
      const base = { seq: i + 1, at: "2026-01-01T00:00:00.000Z", kind, from: "orch", to: "t1", text: `old ${i}`, file: "/x/inbox/0001.md", prev };
      const hash = createHash("sha256").update(JSON.stringify(base)).digest("hex");
      lines.push(JSON.stringify({ ...base, hash }));
      prev = hash;
    }
    mkdirSync(dirname(log.path), { recursive: true });
    writeFileSync(log.path, lines.join("\n") + "\n");
    expect(log.verify()).toMatchObject({ ok: true, count: 3 });
    log.append(entry("new"));
    expect(log.verify()).toMatchObject({ ok: true, count: 4 });
  });

  test("a double line is a warning, an unnoted sibling breaks", () => {
    const log = tmpLog();
    const a = log.append(entry("one"));
    appendFileSync(log.path, JSON.stringify(a) + "\n");
    expect(log.verify()).toMatchObject({ ok: true, doubles: [1] });

    const log2 = tmpLog();
    log2.append(entry("one"));
    const base = { seq: 2, ...entry("a"), prev: log2.read()[0]!.hash };
    const mk = (text: string) => {
      const b = { ...base, text };
      return JSON.stringify({ ...b, hash: createHash("sha256").update(JSON.stringify(b)).digest("hex") });
    };
    appendFileSync(log2.path, mk("sib-a") + "\n" + mk("sib-b") + "\n");
    expect(log2.verify().ok).toBe(false);
  });

  test("two writers at once keep one chain", async () => {
    const log = tmpLog();
    const other = new HashLog(log.path);
    for (let i = 0; i < 20; i++) (i % 2 ? log : other).append(entry(`m${i}`));
    expect(log.verify()).toMatchObject({ ok: true, count: 20 });
  });
});
