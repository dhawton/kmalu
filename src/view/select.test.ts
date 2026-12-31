import { afterEach, describe, expect, jest, test } from "bun:test";
import { LineEditor, mouseEvent } from "./input";
import { hyperlink } from "./markdown";
import { Screen } from "./screen";
import { characters, columns, highlight, osc52, wordAt } from "./select";

const panel = {
  header: { agent: "orch", role: "orchestrator", model: "model-a", state: "idle" as const },
  question: null, input: "", partial: "",
};
const text = (t: string) => ({ text: t, style: "text" as const });

/** A 20x10 screen: six transcript rows (screen rows 1-6), then a spacer, the status line, a spacer and the input. */
function screen(lines: string[], o: { columns?: number; rows?: number; color?: boolean } = {}) {
  const writes: string[] = [];
  const s = new Screen({ columns: o.columns ?? 20, rows: o.rows ?? 10, color: o.color ?? false, write: w => void writes.push(w) });
  s.update(panel);
  s.print(lines.map(text));
  s.frame();
  return { s, writes };
}

const open: Screen[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  jest.useRealTimers();
});
const plain = (s: Screen) => s.frame().map(r => Bun.stripANSI(r));
function drag(s: Screen, from: [number, number], ...to: [number, number][]) {
  open.push(s);
  s.pointer("press", ...from);
  for (const p of to) s.pointer("drag", ...p);
  s.pointer("release", ...(to.at(-1) ?? from));
}

describe("mouse input", () => {
  test("SGR press, drag and release of the left button; other buttons and modifiers are ignored", () => {
    expect(mouseEvent("[<0;5;3M")).toEqual({ type: "press", x: 5, y: 3 });
    expect(mouseEvent("[<32;6;3M")).toEqual({ type: "drag", x: 6, y: 3 });
    expect(mouseEvent("[<0;6;3m")).toEqual({ type: "release", x: 6, y: 3 });
    expect(mouseEvent("[<3;6;3m")).toEqual({ type: "release", x: 6, y: 3 });
    for (const key of ["[<2;1;1M", "[<1;1;1M", "[<34;1;1M", "[<4;1;1M", "[<16;1;1M", "[<36;1;1M", "[<2;1;1m", "[A"]) {
      expect(mouseEvent(key)).toBeNull();
    }
  });

  test("the editor turns mouse reports into actions, even split across chunks, and keeps the wheel", () => {
    const e = new LineEditor();
    expect(e.feed("\x1b[<0;5;3M\x1b[<32;9;4M")).toEqual([
      { kind: "mouse", type: "press", x: 5, y: 3 },
      { kind: "mouse", type: "drag", x: 9, y: 4 },
    ]);
    expect(e.feed("\x1b[<0;9")).toEqual([]);
    expect(e.feed(";4m")).toEqual([{ kind: "mouse", type: "release", x: 9, y: 4 }]);
    expect(e.feed("\x1b[<64;1;1M\x1b[<65;1;1M")).toEqual([
      { kind: "scroll", direction: -1, wheel: true },
      { kind: "scroll", direction: 1, wheel: true },
    ]);
    expect(e.feed("\x1b[<2;1;1M\x1b[<8;1;1M")).toEqual([]);
    expect(e.text).toBe("");
  });
});

describe("selection helpers", () => {
  test("columns count display cells: a wide character takes two and is picked by either half", () => {
    expect(columns("ab界cd", 2, 2)).toBe("界");
    expect(columns("ab界cd", 3, 4)).toBe("界c");
    expect(columns("\x1b[1mab\x1b[0m界", 0, 1)).toBe("ab");
    expect(columns(hyperlink("#12", "https://example.org/pull/12") + " x", 0, Infinity)).toBe("#12 x");
  });

  test("reverse video wraps the selected cells and comes back after a reset inside them", () => {
    expect(highlight("hello world", 2, 4)).toBe("he\x1b[7mllo\x1b[27m world");
    expect(highlight("hello", 3, Infinity)).toBe("hel\x1b[7mlo\x1b[27m");
    expect(highlight("a\x1b[1mbold\x1b[0m z", 0, 3)).toBe("\x1b[7ma\x1b[1m\x1b[7mbol\x1b[27md\x1b[0m z");
    expect(highlight("ab界cd", 3, 3)).toBe("ab\x1b[7m界\x1b[27mcd");
    const link = hyperlink("#12", "https://example.org/pull/12");
    expect(highlight(link, 0, 2)).toBe("\x1b]8;;https://example.org/pull/12\x1b\\\x1b[7m#12\x1b]8;;\x1b\\\x1b[27m");
    expect(highlight("abc", 5, 9)).toBe("abc");
  });

  test("words, OSC 52 and character counts", () => {
    expect(wordAt("see src/view/screen.ts now", 6)).toEqual([4, 21]);
    expect(wordAt("see  now", 3)).toBeNull();
    expect(wordAt("界界 x", 1)).toEqual([0, 3]);
    expect(osc52("héllo 界")).toBe(`\x1b]52;c;${Buffer.from("héllo 界").toString("base64")}\x07`);
    expect(characters("a界👍🏽")).toBe(3);
  });
});

describe("screen selection", () => {
  test("a drag selects across soft-wrapped rows and copies them as one line", () => {
    // "alpha beta gamma delta epsilon" at 20 columns: "alpha beta gamma" / "delta epsilon".
    const { s, writes } = screen(["first", "alpha beta gamma delta epsilon", "last"]);
    const rows = s.frame();
    const at = rows.indexOf("alpha beta gamma");
    expect(rows[at + 1]).toBe("delta epsilon");
    drag(s, [7, at + 1], [5, at + 2]);
    expect(s.selected()).toBe("beta gamma delta");
    expect(writes.at(-1)).toBe(osc52("beta gamma delta"));
  });

  test("hard lines get a newline, list indent and trailing spaces go, a cut word joins without a space", () => {
    const { s } = screen(["one", "- item that wraps here", "abcdefghijklmnopqrstuvwxyz"], { rows: 12 });
    const rows = s.frame();
    expect(rows.slice(0, 5)).toEqual(["one", "• item that wraps", "  here", "abcdefghijklmnopqrst", "uvwxyz"]);
    drag(s, [1, 1], [6, 5]);
    expect(s.selected()).toBe("one\n• item that wraps here\nabcdefghijklmnopqrstuvwxyz");
  });

  test("a plain click selects nothing and clears the selection; so does a key press", () => {
    const { s, writes } = screen(["hello world"]);
    drag(s, [1, 1], [5, 1]);
    expect(s.selected()).toBe("hello");
    const copies = writes.length;
    drag(s, [3, 1]);
    expect(s.selected()).toBe("");
    expect(writes.length).toBe(copies);
    drag(s, [1, 1], [5, 1]);
    s.unselect();
    expect(s.selected()).toBe("");
  });

  test("the selection shows in reverse video and stays on its text when the view scrolls", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const { s } = screen(lines);
    expect(s.frame()[0]).toBe("line 24");
    drag(s, [1, 2], [6, 3]);
    expect(s.selected()).toBe("line 25\nline 2");
    expect(s.frame().slice(1, 3)).toEqual(["\x1b[7mline 25\x1b[27m", "\x1b[7mline 2\x1b[27m6"]);
    s.scroll(-1, true);
    s.scroll(-1, true);
    const rows = s.frame();
    expect(rows.slice(2, 5)).toEqual(["line 24", "\x1b[7mline 25\x1b[27m", "\x1b[7mline 2\x1b[27m6"]);
    expect(s.selected()).toBe("line 25\nline 2");
  });

  test("dragging above or below the transcript scrolls one line per motion event", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const { s } = screen(lines);
    open.push(s);
    // Six transcript rows: line 24 on row 1 up to line 29 on row 6.
    s.pointer("press", 1, 4);
    s.pointer("drag", 3, 1);
    s.pointer("drag", 3, 1);
    s.pointer("drag", 3, 1);
    expect(plain(s)[0]).toBe("line 21");
    s.pointer("release", 3, 1);
    expect(s.selected()).toBe("ne 21\nline 22\nline 23\nline 24\nline 25\nline 26\nl");
    // A drag that starts on the first row moves along it without scrolling.
    s.pointer("press", 1, 1);
    s.pointer("drag", 7, 1);
    s.pointer("release", 7, 1);
    expect(s.selected()).toBe("line 21");
    expect(plain(s)[0]).toBe("line 21");
    // Below the transcript (the status and input rows) scrolls down.
    s.pointer("press", 1, 2);
    s.pointer("drag", 7, 9);
    s.pointer("drag", 7, 9);
    s.pointer("release", 7, 9);
    expect(plain(s)[0]).toBe("line 23");
    expect(s.selected()).toBe("line 22\nline 23\nline 24\nline 25\nline 26\nline 27");
  });

  test("selection by display column with wide characters", () => {
    const { s, writes } = screen(["ab界界cd"]);
    drag(s, [4, 1], [6, 1]);
    expect(s.selected()).toBe("界界");
    expect(s.frame()[0]).toBe("ab\x1b[7m界界\x1b[27mcd");
    expect(writes.at(-1)).toBe(osc52("界界"));
  });

  test("a double click selects a word, a triple click the whole wrapped line", () => {
    const { s } = screen(["x", "alpha beta gamma delta epsilon"]);
    open.push(s);
    for (let i = 0; i < 2; i++) {
      s.pointer("press", 8, 2);
      s.pointer("release", 8, 2);
    }
    expect(s.selected()).toBe("beta");
    s.pointer("press", 8, 2);
    s.pointer("release", 8, 2);
    expect(s.selected()).toBe("alpha beta gamma delta epsilon");
  });

  test("the release copies with OSC 52 and shows a short note for two seconds", () => {
    jest.useFakeTimers();
    const { s, writes } = screen(["hello world"]);
    drag(s, [1, 1], [11, 1]);
    expect(writes.at(-1)).toBe(`\x1b]52;c;${Buffer.from("hello world").toString("base64")}\x07`);
    expect(s.frame()).toContain("Copied 11 characters");
    jest.advanceTimersByTime(2000);
    expect(s.frame()).not.toContain("Copied 11 characters");
    // The highlight stays after the copy.
    expect(s.frame()[0]).toBe("\x1b[7mhello world\x1b[27m");
  });

  describe("in a question box", () => {
    const q = { id: "q1", text: "Post the review with this long text that wraps over rows?", options: ["Post as shown: the review goes out now", "Do not post"], approval: false };
    /**
     * 40x20: the transcript is screen rows 1-5 and the box rows 6-16. Row 7-8: the question. Row 10-11: option 1.
     * Row 12: option 2. Row 14-15: the hint. 40x8: the box is too tall and is the end of the transcript.
     */
    function asked(rows = 20, question = q) {
      const writes: string[] = [];
      const s = new Screen({ columns: 40, rows, color: false, write: w => void writes.push(w) });
      s.update({ ...panel, question: { q: question, more: 0 } });
      s.print(["alpha beta", "gamma"].map(text));
      s.frame();
      return { s, writes };
    }

    test("a drag in the box selects its text; the copy has no frame and joins wrapped rows", () => {
      const { s, writes } = asked();
      expect(plain(s)[6]).toBe("| Post the review with this long text  |");
      drag(s, [3, 7], [30, 8]);
      expect(s.selected()).toBe("Post the review with this long text that wraps over rows?");
      expect(writes.at(-1)).toBe(osc52("Post the review with this long text that wraps over rows?"));
      // Only the text is in reverse video, not the frame.
      expect(s.frame()[6]).toBe("| \x1b[7mPost the review with this long text \x1b[27m |");
      // The drag ended at column 30: the highlight goes that far, the copy drops the spaces.
      expect(s.frame()[7]).toBe("| \x1b[7mthat wraps over rows?       \x1b[27m         |");
      // A drag from the left frame bar to the right one takes the row's text only.
      drag(s, [1, 7], [40, 7]);
      expect(s.selected()).toBe("Post the review with this long text");
      // An option that wraps: the indent of its second row is not text.
      drag(s, [3, 10], [20, 11]);
      expect(s.selected()).toBe("1) Post as shown: the review goes out now");
      drag(s, [3, 12], [40, 14]);
      expect(s.selected()).toBe("2) Do not post\n\nType 1-2 or your own answer, then");
    });

    test("the selection stays in the box, and the transcript still selects by itself", () => {
      const { s } = asked();
      // Up and out of the box: the selection ends on the first text row of the box and the view does not scroll.
      drag(s, [10, 8], [3, 1]);
      expect(s.selected()).toBe("Post the review with this long text that wra");
      expect(plain(s)[0]).toBe("alpha beta");
      // Down and out of the box: it ends on the last text row.
      drag(s, [3, 14], [40, 20]);
      expect(s.selected()).toBe("Type 1-2 or your own answer, then Enter.");
      drag(s, [1, 1], [10, 1]);
      expect(s.selected()).toBe("alpha beta");
      expect(s.frame()[0]).toBe("\x1b[7malpha beta\x1b[27m");
    });

    test("a double click takes a word and a triple click the whole wrapped line", () => {
      const { s } = asked();
      open.push(s);
      for (let i = 0; i < 2; i++) {
        s.pointer("press", 7, 12);
        s.pointer("release", 7, 12);
      }
      expect(s.selected()).toBe("Do");
      s.pointer("press", 7, 12);
      s.pointer("release", 7, 12);
      expect(s.selected()).toBe("2) Do not post");
      for (let i = 0; i < 3; i++) {
        s.pointer("press", 9, 11);
        s.pointer("release", 9, 11);
      }
      expect(s.selected()).toBe("1) Post as shown: the review goes out now");
    });

    test("the selection goes when the question changes or closes", () => {
      const { s } = asked();
      drag(s, [3, 7], [30, 8]);
      s.update({ ...panel, question: { q: { ...q, text: "Another question?" }, more: 0 } });
      s.frame();
      expect(s.selected()).toBe("");
      drag(s, [3, 7], [12, 7]);
      expect(s.selected()).toBe("Another qu");
      s.update(panel);
      s.frame();
      expect(s.selected()).toBe("");
      expect(s.frame().join("\n")).not.toContain("\x1b[7m");
    });

    test("a box too tall for the screen is the end of the transcript: its copy has no frame", () => {
      const { s } = asked(8);
      expect(plain(s).slice(0, 5)).toEqual([
        "| 2) Do not post                       |",
        "|                                      |",
        "| Type 1-2 or your own answer, then    |",
        "| Enter.                               |",
        "+--------------------------------------+",
      ]);
      drag(s, [1, 1], [40, 4]);
      expect(s.selected()).toBe("2) Do not post\n\nType 1-2 or your own answer, then Enter.");
      expect(s.frame()[0]!.startsWith("| \x1b[7m2) Do not post")).toBe(true);
      expect(s.frame()[0]!.endsWith("\x1b[27m |")).toBe(true);
      expect(s.frame()[1]).toBe("|                                      |");
    });

    test("a narrow box has no frame", () => {
      const s = new Screen({ columns: 7, rows: 30, color: false, write() {} });
      s.update({ ...panel, question: { q: { id: "q", text: "ab cd", options: [], approval: false }, more: 0 } });
      const at = s.frame().findIndex(r => r === "ab cd");
      expect(at).toBeGreaterThan(0);
      drag(s, [1, at + 1], [5, at + 1]);
      expect(s.selected()).toBe("ab cd");
    });
  });

  test("KMALU_MOUSE=0: no button-event tracking and no selection", () => {
    const before = process.env.KMALU_MOUSE;
    try {
      process.env.KMALU_MOUSE = "0";
      const off = screen(["hello world"]);
      drag(off.s, [1, 1], [5, 1]);
      expect(off.s.selected()).toBe("");
      off.s.close();
      expect(off.writes.join("")).not.toMatch(/\?100[026][hl]/);
      delete process.env.KMALU_MOUSE;
      const on = screen(["hello"]);
      on.s.close();
      expect(on.writes[0]).toContain("\x1b[?1000h\x1b[?1002h\x1b[?1006h");
      expect(on.writes.at(-1)).toContain("\x1b[?1006l\x1b[?1002l\x1b[?1000l");
    } finally {
      if (before === undefined) delete process.env.KMALU_MOUSE;
      else process.env.KMALU_MOUSE = before;
    }
  });
});
