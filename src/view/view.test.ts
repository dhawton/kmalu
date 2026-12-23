import { describe, expect, test } from "bun:test";
import { LineEditor } from "./input";
import { initialState, reduce } from "./model";
import { headerLine, questionBox, wrap } from "./render";
import { Screen } from "./screen";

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

describe("screen", () => {
  test("print erases and redraws the footer", () => {
    let buf = "";
    const s = new Screen({ write: (x) => (buf += x), columns: 80, color: false });
    s.update({ header: { agent: "a", role: "worker", model: "m", state: "idle" } });
    buf = "";
    s.print([{ text: "hi", style: "text" }]);
    expect(buf).toContain("hi\n");
    expect(buf).toContain("a | worker | m | idle");
    expect(buf.startsWith("\r\x1b[1A\x1b[J")).toBe(true);
  });
});
