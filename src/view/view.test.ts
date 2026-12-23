import { describe, expect, test } from "bun:test";
import { LineEditor } from "./input";
import { initialState, reduce } from "./model";
import { headerLine, questionBox, wrap } from "./render";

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
  test("digits pick only on an empty line", () => {
    const e = new LineEditor();
    e.options = 3;
    expect(e.feed("2")).toEqual([{ kind: "pick", index: 1 }]);
    e.feed("x");
    expect(e.feed("2")).toEqual([{ kind: "edit" }]);
    expect(e.feed("\r")).toEqual([{ kind: "submit", text: "x2" }]);
  });
  test("y/n in approval mode, Ctrl-C and Ctrl-D", () => {
    const e = new LineEditor();
    e.approval = true;
    expect(e.feed("Y")).toEqual([{ kind: "submit", text: "yes" }]);
    expect(e.feed("\x03")).toEqual([{ kind: "interrupt" }]);
    expect(e.feed("\x04")).toEqual([{ kind: "quit" }]);
  });
  test("arrow keys are ignored, backspace works", () => {
    const e = new LineEditor();
    e.feed("ab\x1b[Dc\x7f");
    expect(e.text).toBe("ab");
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
