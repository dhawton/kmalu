import { describe, expect, test } from "bun:test";
import { LineEditor } from "./input";
import { initialState, reduce } from "./model";
import { answerText, headerLine, questionBox, wrap } from "./render";

describe("model", () => {
  test("text joins into whole lines and flushes before a tool line", () => {
    let s = initialState("a");
    let r = reduce(s, { kind: "text", text: "hel" });
    expect(r.lines).toEqual([]);
    r = reduce(r.state, { kind: "text", text: "lo\nwor" });
    expect(r.lines.map((l) => l.text)).toEqual(["hello"]);
    r = reduce(r.state, { kind: "tool_call", name: "ls", input: { path: "." } });
    expect(r.lines.map((l) => l.text)).toEqual(["wor", '> ls {"path":"."}']);
  });
  test("questions queue and close", () => {
    let s = initialState("orch");
    s = reduce(s, { kind: "question", id: "1", text: "q", options: ["a"], approval: false }).state;
    s = reduce(s, { kind: "question", id: "1", text: "q", options: ["a"], approval: false }).state;
    expect(s.questions.length).toBe(1);
    s = reduce(s, { kind: "question_closed", id: "1" }).state;
    expect(s.questions.length).toBe(0);
  });
  test("answers in a row print under one 'You answered questions' line", () => {
    let s = initialState("orch");
    const texts: string[] = [];
    const feed = (ev: Parameters<typeof reduce>[1]) => {
      const r = reduce(s, ev);
      s = r.state;
      texts.push(...r.lines.map((l) => l.text));
    };
    feed({ kind: "answered", question: "Send the mail?", answer: "Send as written" });
    feed({ kind: "turn_end" });
    feed({ kind: "answered", question: "Which\nrepo?", answer: "kmalu" });
    feed({ kind: "text", text: "ok\n" });
    feed({ kind: "answered", question: "Merge?", answer: "yes" });
    expect(texts).toEqual([
      "You answered questions",
      "    Send the mail? -> Send as written",
      "    Which repo? -> kmalu",
      "ok",
      "You answered questions",
      "    Merge? -> yes",
    ]);
  });
});

describe("render", () => {
  test("wrap keeps lines within width", () => {
    const out = wrap("word ".repeat(40), 30);
    expect(out.every((l) => l.length <= 30)).toBe(true);
    expect(wrap("x".repeat(100), 80).map((l) => l.length)).toEqual([80, 20]);
  });
  test("header fits 80 columns", () => {
    const h = headerLine({ agent: "a".repeat(100), role: "worker", model: "m", state: "working" }, 80);
    expect([...h].length).toBeLessThanOrEqual(80);
  });
  test("keeps status and open questions readable while clipping the model", () => {
    const h = { agent: "orch", role: "orchestrator", model: "界".repeat(60), state: "waiting_ask" as const };
    const line = headerLine(h, 48, 12);
    expect(line).toStartWith("kmalu | orchestrator | 界");
    expect(line).toEndWith("… | waiting | 12 open");
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(48);
    expect(headerLine(h, 12, 1)).toBe("kmalu 1 open");
    expect(headerLine(h, 12, 1, true)).toBe("reconnecting");
    for (const state of ["failed", "working", "waiting_ask"] as const) {
      expect(headerLine({ ...h, state }, 18)).toBe(`kmalu ${state === "waiting_ask" ? "waiting" : state}`);
    }
    const worker = { ...h, agent: "w1", role: "worker", model: "model", state: "waiting_dialog" as const };
    expect(headerLine(worker, 80)).toBe("w1 | worker | model | waiting");
    for (let width = 1; width <= 64; width++) {
      expect(Bun.stringWidth(headerLine(h, width, 12, true))).toBeLessThanOrEqual(width);
    }
  });
  test("question box is 80 wide at most", () => {
    const box = questionBox({ id: "1", text: "Pick one. ".repeat(20), options: ["alpha", "beta ".repeat(30)], approval: false }, 80, 1);
    expect(box.every((l) => [...l].length === 80)).toBe(true);
    expect(box.join("\n")).toContain("1) alpha");
  });
});

describe("input", () => {
  test("a digit, y and n are plain characters: nothing is sent before Enter", () => {
    const e = new LineEditor();
    expect(e.feed("2")).toEqual([{ kind: "edit" }]);
    for (const ch of " but x") e.feed(ch);
    expect(e.feed("\r")).toEqual([{ kind: "submit", text: "2 but x", id: expect.any(String) }]);
    expect(e.feed("y")).toEqual([{ kind: "edit" }]);
    expect(e.feed("\r")).toEqual([{ kind: "submit", text: "y", id: expect.any(String) }]);
  });
  test("an answer: a number alone is that option, y and n are yes and no, other text goes as typed", () => {
    const pick = { options: ["alpha: first", "beta"], approval: false };
    expect(answerText(pick, "2")).toBe("beta");
    expect(answerText(pick, " 1 ")).toBe("alpha: first");
    expect(answerText(pick, "1 but keep the old name")).toBe("1 but keep the old name");
    expect(answerText(pick, "3")).toBe("3");
    expect(answerText(pick, "  ")).toBeNull();
    const approval = { options: [], approval: true };
    expect(answerText(approval, "Y")).toBe("yes");
    expect(answerText(approval, "no")).toBe("no");
    expect(answerText(approval, "maybe")).toBeNull();
    expect(answerText({ options: [], approval: false }, "free text")).toBe("free text");
  });
  test("Ctrl-C and Ctrl-D", () => {
    const e = new LineEditor();
    expect(e.feed("\x03")).toEqual([{ kind: "interrupt" }]);
    expect(e.feed("\x04")).toEqual([{ kind: "quit" }]);
  });
  test("left, right, Home, End, Delete and word keys edit at the cursor", () => {
    const e = new LineEditor();
    e.feed("ab\x1b[Dc");
    expect([e.text, e.cursor]).toEqual(["acb", 2]);
    e.feed("\x7f");
    expect([e.text, e.cursor]).toEqual(["ab", 1]);
    e.feed("\x1b[HX\x1b[FY");
    expect(e.text).toBe("XabY");
    e.feed("\x1b[H\x1b[3~");
    expect([e.text, e.cursor]).toEqual(["abY", 0]);
    e.feed("\x1bOF\x1b[D\x1b[D\x1b[C");
    expect(e.cursor).toBe(2);
    e.feed("\x01\x05\x15one two three\x1b[1;5D\x1b[1;5D");
    expect(e.cursor).toBe(4);
    e.feed("\x0b");
    expect(e.text).toBe("one ");
    e.feed("\x17");
    expect([e.text, e.cursor]).toEqual(["", 0]);
    e.feed("👍🏽x\x1b[D\x1b[D");
    expect(e.cursor).toBe(0);
  });
  test("Up and Down move between lines first, then through the history, keeping the draft", () => {
    const e = new LineEditor();
    e.feed("old\r");
    e.feed("ab\x1b\rcdef");
    e.feed("\x1b[A");
    expect([e.text, e.cursor]).toEqual(["ab\ncdef", 2]);
    e.feed("\x1b[A");
    expect([e.text, e.cursor]).toEqual(["old", 3]);
    e.feed("\x1b[B");
    expect([e.text, e.cursor]).toEqual(["ab\ncdef", 7]);
  });
  test("Enter on a recalled queued input replaces it; on a sent one it sends a new input", () => {
    const e = new LineEditor();
    const first = e.feed("first\r").at(-1) as { id: string };
    const queued = new Set([first!.id]);
    e.isQueued = (id) => queued.has(id);
    expect(e.feed("\x1b[A!\r").at(-1)).toEqual({ kind: "submit", text: "first!", id: first!.id, replace: true });
    e.feed("\x1b[A");
    expect(e.text).toBe("first!");
    queued.clear();
    const again = e.feed(" again\r").at(-1) as { id: string; replace?: boolean };
    expect(again).toMatchObject({ kind: "submit", text: "first! again" });
    expect(again!.id).not.toBe(first!.id);
    expect(again!.replace).toBeUndefined();
  });
});

import { logoText } from "./logo";

describe("logo", () => {
  const ok = { isTTY: true, columns: 80, rows: 40, noColor: false };
  test("printed on a roomy TTY, with the version under it", () => {
    const t = logoText(ok, "1.2.3")!;
    expect(t).toContain("\x1b[38;2;");
    expect(t.trimEnd().split("\n").pop()).toBe("kmalu 1.2.3");
  });
  test("skipped: no TTY, NO_COLOR, narrow, short", () => {
    expect(logoText({ ...ok, isTTY: false })).toBeNull();
    expect(logoText({ ...ok, noColor: true })).toBeNull();
    expect(logoText({ ...ok, columns: 30 })).toBeNull();
    expect(logoText({ ...ok, rows: 20 })).toBeNull();
  });
});

import { modelName } from "./adapter";

describe("header model name", () => {
  test("planning mode shows next to the model", () => {
    expect(modelName({ key: "opus", name: "Opus" })).toBe("Opus");
    expect(modelName({ key: "opus", name: "Opus", effort: "high", mode: "planning" })).toBe("Opus (high) · planning");
    expect(modelName(null)).toBeNull();
  });
});
