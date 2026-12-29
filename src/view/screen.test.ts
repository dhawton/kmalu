import { describe, expect, jest, test } from "bun:test";
import { animateIdle, interactiveView } from "./command";
import { LineEditor } from "./input";

import { markdown, table } from "./markdown";
import { diff, inputRows, Screen } from "./screen";

describe("markdown", () => {
  test("headings, emphasis, code and links", () => {
    const format = (s: string) => markdown(s, 80, true, false).rows[0];
    expect(format("## Example")).toBe("\x1b[1;36mExample\x1b[0m");
    expect(format("**bold** *italic* `a b`.")).toBe("\x1b[1mbold\x1b[0m \x1b[3mitalic\x1b[0m \x1b[33ma b\x1b[0m.");
    expect(format("## `cmd` usage")).toBe("\x1b[33mcmd\x1b[0m \x1b[1;36musage\x1b[0m");
    expect(format("[docs](https://example.org)")).toBe("\x1b[4mdocs\x1b[0m \x1b[2mhttps://example.org\x1b[0m");
  });

  test("links underline internal spaces on each row and leave the URL separator plain", () => {
    expect(markdown("See [release notes](https://example.org)", 80, true, false).rows).toEqual([
      "See \x1b[4mrelease notes\x1b[0m \x1b[2mhttps://example.org\x1b[0m",
    ]);
    const wrapped = "See [release  notes for v2](https://example.org)";
    expect(markdown(wrapped, 19, true, false).rows).toEqual([
      "See \x1b[4mrelease  notes\x1b[0m", "\x1b[4mfor v2\x1b[0m", "\x1b[2mhttps://example.org\x1b[0m",
    ]);
    expect(markdown(wrapped, 19, false, false).rows).toEqual(["See release  notes", "for v2", "https://example.org"]);
  });

  test("hanging indents, quotes, inline code and wide characters without color", () => {
    const format = (s: string) => markdown(s, 10, false, false).rows;
    expect(format("- one three")).toEqual(["• one", "  three"]);
    expect(format("1. one three")).toEqual(["1. one", "   three"]);
    expect(format("> one three")).toEqual(["│ one", "│ three"]);
    expect(format("abcde `a b c`")).toEqual(["abcde", "a b c"]);
    expect(format("界界界 hello")).toEqual(["界界界", "hello"]);
    expect(format("hello\x1b[2J")).toEqual(["hello"]);
  });

  test("separates adjacent Markdown blocks without splitting versions or literal code", () => {
    const format = (s: string) => markdown(s, 80, false, false).rows;
    expect(format("Checking.## Summary")).toEqual(["Checking.", "Summary"]);
    expect(format("Checking.- Done")).toEqual(["Checking.", "• Done"]);
    expect(format("Version 1.2. Ready")).toEqual(["Version 1.2. Ready"]);
    expect(format("`test.- literal`")).toEqual(["test.- literal"]);
    expect(markdown("test.- literal", 20, false, true).rows).toEqual(["test.- literal"]);
  });

  test("fenced blocks preserve literal markup, have dim rules and no side borders, and wrap", () => {
    const open = markdown("```ts", 12, true, false);
    expect(open.fenced).toBe(true);
    expect(open.rows).toEqual(["\x1b[2m────────────\x1b[0m"]);
    const code = markdown("  **x** test", 8, false, open.fenced);
    // No box and no padding: the rows hold the code alone. The wrapped row joins the row above when copied.
    expect(code.rows).toEqual(["  **x**", "test"]);
    expect(code.soft).toEqual([null, { join: " ", skip: 0 }]);
    expect(markdown("gh repo list", 40, true, true).rows).toEqual(["\x1b[33mgh repo list\x1b[0m"]);
    expect(markdown("```", 12, false, code.fenced)).toEqual({ rows: ["────────────"], fenced: false, soft: [null] });
  });
});

test("multiline editing, recall, drafts, split sequences and control keys", () => {
  const e = new LineEditor();
  e.feed("one\x1b");
  e.feed("\rtwo\x1b[13;2uthree!\x7f");
  expect(e.feed("\r")).toEqual([{ kind: "submit", text: "one\ntwo\nthree", id: expect.any(String) }]);
  e.feed("second\r\x1b[A\x1b[A");
  expect(e.text).toBe("one\ntwo\nthree");
  e.feed("\x1b[B");
  expect(e.text).toBe("second");
  e.feed("\x1b[B");
  expect(e.text).toBe("");
  e.feed("draft\x1b[A");
  expect(e.text).toBe("second");
  e.feed("\x1b[B");
  expect(e.text).toBe("draft");
  expect(e.feed("\x1b[5")).toEqual([]);
  expect(e.feed("~\x1b[6~\x1b[1;5F\x1b[<64;2;3M\x1b[?2026;2$y\x04")).toEqual([
    { kind: "scroll", direction: -1 }, { kind: "scroll", direction: 1 },
    { kind: "scroll", direction: 0 }, { kind: "scroll", direction: -1, wheel: true },
    { kind: "sync" }, { kind: "quit" },
  ]);
});

const panel = {
  header: { agent: "orch", role: "orchestrator", model: "model-a", state: "idle" as const },
  question: null, input: "", partial: "",
};

test("the update notice aligns to the last column and yields to priority status", () => {
  const out = { columns: 80, rows: 24, color: true, write() {} };
  const screen = new Screen(out);
  const pending = {
    ...panel, reconnecting: true,
    header: { ...panel.header, model: "界".repeat(30) },
    question: { q: { id: "q", text: "Which?", options: [], approval: false }, more: 11 },
  };
  try {
    for (let columns = 1; columns <= 110; columns++) {
      out.columns = columns;
      screen.update(pending);
      const original = screen.frame().at(-3)!;
      screen.update({ ...pending, updateAvailable: true });
      const title = Bun.stripANSI(screen.frame().at(-3)!);
      if (columns >= Bun.stringWidth("kmalu | ready | 12 open | reconnecting  Update available")) {
        expect(title).toMatch(/ \| ready \| 12 open \| reconnecting {2,}Update available$/);
        expect(Bun.stringWidth(title)).toBe(columns);
      } else {
        expect(screen.frame().at(-3)).toBe(original);
      }
    }
  } finally {
    screen.close();
  }
});

test("idle pulses at a fixed width, repaints only the header, pauses on reconnect and stops on close", () => {
  jest.useFakeTimers();
  const writes: string[] = [];
  const screen = new Screen({ columns: 80, rows: 24, color: true, animateIdle: true, write: s => writes.push(s) });
  try {
    screen.update({ ...panel, input: "draft" });
    jest.advanceTimersByTime(33);
    const header = (state: string) => `\x1b[0;94;49mkmalu | orchestrator | model-a | ${state} | 0 open\x1b[0m`;
    expect(screen.frame().slice(-4)).toEqual(["", header("✧"), "", "you> draft"]);
    for (const glyph of ["✦", "✷", "✦", "✧"]) {
      writes.length = 0;
      jest.advanceTimersByTime(750);
      expect(Bun.stringWidth(glyph)).toBe(1);
      expect(writes).toEqual([`\x1b[?25l\x1b[22;1H\x1b[2K${header(glyph)}\x1b[24;11H\x1b[?25h`]);
    }
    screen.update({ ...panel, reconnecting: true });
    jest.advanceTimersByTime(33);
    expect(screen.frame().at(-3)).toContain("reconnecting");
    expect(jest.getTimerCount()).toBe(0);
    screen.update(panel);
    expect(screen.frame().at(-3)).toBe(header("✧"));
    screen.update({ ...panel, header: { ...panel.header, state: "working" } });
    jest.advanceTimersByTime(33);
    expect(screen.frame().at(-3)).toBe(header("working"));
    expect(jest.getTimerCount()).toBe(0);
    screen.update(panel);
    screen.close();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    screen.close();
    jest.useRealTimers();
  }
});

test("update checks require interactive input and output and skip plain terminals", () => {
  expect(interactiveView(true, true, { TERM: "xterm" })).toBe(true);
  expect(interactiveView(true, true, { REDUCE_MOTION: "1" })).toBe(true);
  expect(interactiveView(false, true, {})).toBe(false);
  expect(interactiveView(true, false, {})).toBe(false);
  expect(interactiveView(true, true, { TERM: "dumb" })).toBe(false);
  expect(interactiveView(true, true, { NO_COLOR: "1" })).toBe(false);
});

test("a plain or reduced-motion terminal shows a static ready label", () => {
  expect(animateIdle(true, { TERM: "xterm" })).toBe(true);
  expect(animateIdle(false, {})).toBe(false);
  for (const env of [{ TERM: "dumb" }, { NO_COLOR: "1" }, { KMALU_REDUCE_MOTION: "1" }, { REDUCE_MOTION: "true" }, { NO_ANIMATION: "1" }]) {
    expect(animateIdle(true, env)).toBe(false);
  }
  const screen = new Screen({ columns: 80, color: false, animateIdle: animateIdle(true, { NO_COLOR: "1" }), write() {} });
  screen.update(panel);
  expect(screen.frame().slice(-4)).toEqual(["", "kmalu | orchestrator | model-a | ready | 0 open", "", "you> "]);
  screen.close();
});

test("narrow questions, history and input stay within the pane across resizes", () => {
  const out = { columns: 80, rows: 24, color: false, write() {} };
  const screen = new Screen(out);
  screen.print(["Earlier", "```", "界界", "```"].map(text => ({ style: "text", text })));
  screen.update({ ...panel, input: "draft", question: {
    more: 2, q: { id: "q", text: "Pick one?", options: ["first", "界界界界"], approval: false },
  } });
  for (const [columns, rows] of [[22, 6], [12, 4], [8, 3], [5, 2], [1, 1], [80, 24]] as const) {
    out.columns = columns;
    out.rows = rows;
    const frame = screen.frame();
    expect(frame).toHaveLength(rows);
    expect(frame.every(line => Bun.stringWidth(line) <= columns)).toBe(true);
    expect(frame.at(-1)).toEndWith("t");
    if (columns === 22) {
      expect(frame.at(-2)).toEndWith("3 open");
      expect(frame.at(-1)).toBe("answer> draft");
      let history = "";
      for (let i = 0; i < 20; i++) {
        screen.scroll(-1);
        history += screen.frame().join("\n");
      }
      expect(history).toContain("Pick one?");
      expect(history).toContain("1) first");
      expect(history).toContain("Earlier");
      screen.scroll(0);
    }
  }
  expect(screen.frame().slice(-4)).toEqual(["", "kmalu | orchestrator | model-a | ready | 3 open", "", "answer> draft"]);
  screen.close();
});

test("a two-row pane scrolls the question hint away, a single row keeps the answer prompt", () => {
  const out = { columns: 32, rows: 2, color: false, write() {} };
  const screen = new Screen(out);
  screen.update({ ...panel, question: { more: 0, q: { id: "q", text: "Why?", options: [], approval: false } } });
  expect(screen.frame()).toEqual(["↑ Page Up for question", "answer> "]);
  for (let i = 0; i < 4; i++) screen.scroll(-1);
  expect(screen.frame()[0]).toContain("Why?");
  out.rows = 1;
  expect(screen.frame()).toEqual(["answer> "]);
  out.rows = 2;
  screen.print([{ style: "text", text: "Earlier" }, { style: "text", text: "Latest" }]);
  screen.update(panel);
  expect(screen.frame()).toEqual(["Latest", "you> "]);
  screen.scroll(-1);
  expect(screen.frame()).toEqual(["Earlier", "you> "]);
  screen.scroll(0);
  expect(screen.frame()).toEqual(["Latest", "you> "]);
  screen.update({ ...panel, partial: "Streaming" });
  expect(screen.frame()).toEqual(["Streaming", "you> "]);
  screen.close();
});

test("one wheel step scrolls one line", () => {
  const screen = new Screen({ columns: 80, rows: 24, color: false, write() {} });
  screen.update(panel);
  screen.print(Array.from({ length: 60 }, (_, i) => ({ style: "text", text: String(i) })));
  expect(screen.frame()[0]).toBe("40");
  screen.scroll(-1, true);
  expect(screen.frame()[0]).toBe("39");
  screen.scroll(-1, true);
  expect(screen.frame()[0]).toBe("38");
  screen.scroll(1, true);
  expect(screen.frame()[0]).toBe("39");
  screen.close();
});

test("page movement, frozen scrollback, incoming lines and return to live", () => {
  const out = { columns: 80, rows: 24, color: false, write() {} };
  const screen = new Screen(out);
  screen.update(panel);
  screen.print(Array.from({ length: 60 }, (_, i) => ({ style: "text", text: String(i) })));
  expect(screen.frame()[0]).toBe("40");
  screen.scroll(-1);
  expect(screen.frame()[0]).toBe("21");
  screen.print([{ style: "text", text: "60" }, { style: "text", text: "61" }]);
  expect(screen.frame()[0]).toBe("21");
  expect(screen.frame().at(-5)).toContain("2 new lines below");
  screen.scroll(-1);
  expect(screen.frame()[0]).toBe("3");
  screen.scroll(-1);
  expect(screen.frame()[0]).toBe("0");
  screen.scroll(1);
  expect(screen.frame()[0]).toBe("18");
  screen.scroll(1);
  expect(screen.frame()[0]).toBe("36");
  screen.scroll(1);
  expect(screen.frame().at(-5)).toBe("61");
  screen.scroll(-1);
  screen.scroll(0);
  expect(screen.frame().at(-5)).toBe("61");
  out.columns = 120;
  out.rows = 40;
  expect(screen.frame()[0]).toBe("26");
  screen.close();
});

test("scroll notice and question stay above the status line as the pane shrinks", () => {
  const out = { columns: 80, rows: 10, color: true, write() {} };
  const screen = new Screen(out);
  screen.print(Array.from({ length: 10 }, (_, i) => ({ style: "text", text: String(i) })));
  screen.update({ ...panel, question: { more: 0, q: { id: "q", text: "Continue?", options: [], approval: true } } });
  screen.scroll(-1);
  const status = "\x1b[0;94;49mkmalu | orchestrator | model-a | ready | 1 open\x1b[0m";
  const frame = screen.frame();
  expect(frame).toHaveLength(10);
  expect(frame[2]).toContain("Scrolled back");
  expect(frame[4]).toContain("Continue?");
  expect(frame[7]).toStartWith("+---");
  expect(frame.slice(-2)).toEqual([status, "y/n> "]);

  screen.scroll(0);
  out.rows = 9;
  const smaller = screen.frame();
  expect(smaller).toHaveLength(9);
  expect(smaller.slice(-3)).toEqual(["↑ Full question above · Page Up to read", status, "y/n> "]);
  screen.close();
});

test("only changed lines written, one write per frame, cleanup cancels pending frame", async () => {
  expect(diff(["a", "b"], ["a", ""])).toBe("\x1b[2;1H\x1b[2K");
  expect(diff(["a"], ["a"])).toBe("");
  const writes: string[] = [];
  const screen = new Screen({ write: s => writes.push(s), columns: 80, color: false });
  screen.update(panel);
  await Bun.sleep(55);
  expect(writes[0]).toContain("\x1b[?2004h");
  expect(writes[0]).toStartWith("\x1b[?1049h\x1b[2J\x1b[H\x1b[2 q");
  expect(writes[0]).not.toContain("you>");
  expect(writes[1]).toContain("kmalu | orchestrator");
  expect(writes[1]).toContain("you>");
  screen.synced = true;
  screen.update({ ...panel, partial: "h" });
  screen.update({ ...panel, partial: "hello" });
  await Bun.sleep(55);
  expect(writes[2]).toBe("\x1b[?2026h\x1b[?25l\x1b[1;1H\x1b[2Khello\x1b[24;6H\x1b[?25h\x1b[?2026l");
  screen.update(panel);
  screen.close();
  await Bun.sleep(55);
  expect(writes).toHaveLength(4);
  expect(writes[3]).toContain("\x1b[?2004l");
  expect(writes[3]).toEndWith("\x1b[0 q\x1b[?25h\x1b[?1049l");
});

for (const [columns, rows] of [[80, 24], [120, 40]] as const) {
  test(`screen at ${columns}x${rows}`, () => {
    const screen = new Screen({ columns, rows, color: false, write() {} }, "kmalu dev\n");
    screen.print([
      { style: "text", text: "# Plan" },
      { style: "text", text: "- Review the **first** change and run `bun test` before continuing with the next change." },
      { style: "tool", text: "> list " + "x".repeat(130) },
    ]);
    screen.update({ ...panel, input: "Check\nagain", partial: "> Ready",
      question: { more: 1, q: { id: "q", text: "Continue?", options: ["Now", "Later"], approval: false } } });
    const frame = screen.frame();
    expect(frame).toHaveLength(rows);
    expect(frame.every(l => Bun.stringWidth(l) <= columns)).toBe(true);
    expect(frame.join("\n")).toMatchSnapshot();

    screen.print(Array.from({ length: rows }, (_, i) => ({ style: "text", text: String(i) })));
    screen.scroll(-1);
    const scrolled = screen.frame();
    const boxStart = frame.findIndex(line => line.startsWith("+---"));
    expect(scrolled).toHaveLength(rows);
    expect(scrolled[boxStart - 1]).toBe("Scrolled back · 0 new lines below · Ctrl-End to resume");
    expect(scrolled.slice(boxStart)).toEqual(frame.slice(boxStart));
    screen.close();
  });
}

test("first frame and resize repaint every row even after layout or an unchanged size", async () => {
  const writes: string[] = [];
  const out = { columns: 80, rows: 24, color: false, write: (s: string) => writes.push(s) };
  const screen = new Screen(out);
  screen.update({ ...panel, partial: "First answer" });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain("\x1b[?1049h");
  for (const width of [80, 120, 120]) {
    out.columns = width;
    if (width === 120) screen.repaint();
    screen.frame(); // A layout pass before paint must not consume invalidation.
    await Bun.sleep(55);
    const frame = writes.pop()!;
    expect(frame).toContain("\x1b[2J\x1b[H");
    expect(frame.match(/\x1b\[2K/g)).toHaveLength(24);
    expect(frame).toContain("\x1b[22;1H\x1b[2Kkmalu | orchestrator");
    expect(frame).toContain("\x1b[1;1H\x1b[2KFirst answer");
    expect(frame).toContain("\x1b[24;1H\x1b[2Kyou> ");
    expect(frame).not.toContain("?1049h");
  }
  screen.close();
});

test("mouse reporting is on unless KMALU_MOUSE=0", () => {
  const run = (mouse?: string) => {
    const before = process.env.KMALU_MOUSE;
    if (mouse === undefined) delete process.env.KMALU_MOUSE;
    else process.env.KMALU_MOUSE = mouse;
    try {
      let written = "";
      const screen = new Screen({ columns: 80, rows: 24, write: (s: string) => void (written += s) } as never);
      screen.update({ lines: [], input: "" } as never);
      screen.close();
      return written;
    } finally {
      if (before === undefined) delete process.env.KMALU_MOUSE;
      else process.env.KMALU_MOUSE = before;
    }
  };
  expect(run()).toContain("\x1b[?1000h");
  expect(run()).toContain("\x1b[?1006h");
  expect(run()).toContain("\x1b[?1000l");
  expect(run("1")).toContain("\x1b[?1000h");
  expect(run("0")).not.toContain("\x1b[?1000h");
  expect(run("0")).not.toContain("\x1b[?1006h");
});

test("queued input is gray, not faint like tool lines", () => {
  const screen = new Screen({ columns: 80, rows: 10, color: true, write() {} });
  screen.update(panel);
  screen.print([{ text: "queued you> hi", style: "queued" }, { text: "> tool", style: "tool" }]);
  const rows = screen.frame();
  expect(rows).toContain("\x1b[90mqueued you> hi\x1b[0m");
  expect(rows).toContain("\x1b[2m> tool\x1b[0m");
});

test("the input box wraps by columns and puts the cursor where the editor has it", () => {
  expect(inputRows("you> abcdef", 6, 11)).toEqual({ rows: ["you> a", "bcdef"], row: 1, column: 5 });
  expect(inputRows("you> abcdef", 6, 6)).toEqual({ rows: ["you> a", "bcdef"], row: 1, column: 0 });
  expect(inputRows("you> a\nb", 20, 6)).toEqual({ rows: ["you> a", "b"], row: 0, column: 6 });
  expect(inputRows("you> 界界", 6, 5)).toEqual({ rows: ["you> ", "界界"], row: 1, column: 0 });
  expect(inputRows("you> 界界", 6, 6)).toEqual({ rows: ["you> ", "界界"], row: 1, column: 2 });
  jest.useFakeTimers();
  const writes: string[] = [];
  const screen = new Screen({ columns: 20, rows: 10, color: false, write: s => writes.push(s) });
  try {
    screen.update({ ...panel, input: "one\ntwo", cursor: 1 });
    jest.advanceTimersByTime(33);
    // The cursor sits on the first input row (one row above the last), after "you> o".
    expect(writes.join("")).toEndWith("\x1b[9;7H\x1b[?25h");
  } finally {
    screen.close();
    jest.useRealTimers();
  }
});

test("moving the cursor alone moves the terminal cursor", () => {
  jest.useFakeTimers();
  const writes: string[] = [];
  const screen = new Screen({ columns: 20, rows: 10, color: false, write: s => writes.push(s) });
  try {
    screen.update({ ...panel, input: "abc" });
    jest.advanceTimersByTime(33);
    expect(writes.join("")).toEndWith("\x1b[10;9H\x1b[?25h");
    writes.length = 0;
    screen.update({ ...panel, input: "abc", cursor: 1 });
    jest.advanceTimersByTime(33);
    expect(writes).toEqual(["\x1b[?25l\x1b[10;7H\x1b[?25h"]);
    writes.length = 0;
    screen.update({ ...panel, input: "abc", cursor: 1 });
    jest.advanceTimersByTime(33);
    expect(writes).toEqual([]);
  } finally {
    screen.close();
    jest.useRealTimers();
  }
});

describe("tables", () => {
  const lines = ["id | note", "---|:--:", "a-1 | short", "b-2 | a much longer note that wraps", "c\\|3 | `x | y`"];

  test("a Markdown table draws in a box; long cells wrap in their column", () => {
    expect(table(lines, 30, false)).toEqual([
      "┌─────┬──────────────────────┐",
      "│ id  │ note                 │",
      "├─────┼──────────────────────┤",
      "│ a-1 │ short                │",
      "├─────┼──────────────────────┤",
      "│ b-2 │ a much longer note   │",
      "│     │ that wraps           │",
      "├─────┼──────────────────────┤",
      "│ c|3 │ x | y                │",
      "└─────┴──────────────────────┘",
    ]);
    for (const w of [12, 20, 30, 80]) for (const row of table(lines, w, true)) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(w);
    // Too narrow for a box: "header: value" lines.
    expect(table(lines.slice(0, 3), 10, false)).toEqual(["id: a-1", "note:", "short"]);
  });

  test("the screen draws a streaming table live, then keeps it; tables in code blocks stay literal", () => {
    const out = { columns: 40, rows: 30, color: false, write() {} };
    const screen = new Screen(out);
    const text = (t: string) => ({ text: t, style: "text" as const });
    try {
      screen.update(panel);
      screen.print([text("Status:"), text(lines[0]!), text(lines[1]!), text(lines[2]!)]);
      let shown = screen.frame().join("\n");
      expect(shown).toContain("│ a-1 │ short │");
      expect(shown).not.toContain("---|");
      screen.print([text(lines[3]!), text("Done.")]);
      shown = screen.frame().join("\n");
      expect(shown).toContain("│ b-2 │ a much longer note that wraps │");
      expect(shown).toContain("Done.");
      screen.print([text("```"), text(lines[0]!), text(lines[1]!), text("```")]);
      expect(screen.frame().join("\n")).toContain("\nid | note\n---|:--:\n");
    } finally {
      screen.close();
    }
  });
});

test("the work queue line shows under the status line when there is room", () => {
  const out = { columns: 40, rows: 24, color: false, write() {} };
  const screen = new Screen(out);
  screen.update({ ...panel, queue: "Next: q2 Fix the login page (demo) · q3 Add docs" });
  expect(screen.frame().slice(-5)).toEqual(["", "kmalu | orchestrator |… | ready | 0 open", "Next: q2 Fix the login page (demo) · q3…", "", "you> "]);
  // A short pane drops the line first.
  out.rows = 5;
  expect(screen.frame()).not.toContain("Next: q2 Fix the login page (demo) · q3…");
  expect(screen.frame().at(-1)).toBe("you> ");
  screen.close();
});
