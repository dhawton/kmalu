import { describe, expect, test } from "bun:test";
import { LineEditor } from "./input";
import { markdown } from "./markdown";
import { diff, Screen } from "./screen";

describe("markdown", () => {
  test("headings, emphasis, code and links", () => {
    const format = (s: string) => markdown(s, 80, true, false).rows[0];
    expect(format("## Example")).toBe("\x1b[1;36mExample\x1b[0m");
    expect(format("**bold** *italic* `a b`")).toBe("\x1b[1mbold\x1b[0m \x1b[3mitalic\x1b[0m \x1b[7ma b\x1b[0m");
    expect(format("[docs](https://example.org)")).toBe("\x1b[4mdocs\x1b[0m \x1b[2mhttps://example.org\x1b[0m");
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

  test("fenced blocks preserve literal markup, dim borders and wrap", () => {
    const open = markdown("```ts", 12, true, false);
    expect(open.fenced).toBe(true);
    expect(open.rows).toEqual(["\x1b[2m┌──────────┐\x1b[0m"]);
    const code = markdown("  **x** test", 12, false, open.fenced);
    expect(code.rows).toEqual(["│   **x**  │", "│ test     │"]);
    expect(markdown("```", 12, false, code.fenced)).toEqual({ rows: ["└──────────┘"], fenced: false });
  });
});

test("multiline editing, recall, drafts, split sequences and control keys", () => {
  const e = new LineEditor();
  e.feed("one\x1b");
  e.feed("\rtwo\x1b[13;2uthree!\x7f");
  expect(e.feed("\r")).toEqual([{ kind: "submit", text: "one\ntwo\nthree" }]);
  e.feed("second\r\x1b[A\x1b[A");
  expect(e.text).toBe("one\ntwo\nthree");
  e.feed("\x1b[B");
  expect(e.text).toBe("second");
  e.feed("\x1b[B");
  expect(e.text).toBe("");
  e.feed("draft\x1b[A");
  expect(e.text).toBe("draft");
  expect(e.feed("\x1b[5")).toEqual([]);
  expect(e.feed("~\x1b[6~\x1b[F\x1b[<64;2;3M\x1b[?2026;2$y\x04")).toEqual([
    { kind: "scroll", direction: -1 }, { kind: "scroll", direction: 1 },
    { kind: "scroll", direction: 0 }, { kind: "scroll", direction: -1, wheel: true },
    { kind: "sync" }, { kind: "quit" },
  ]);
});

const panel = {
  header: { agent: "orch", role: "orchestrator", model: "model-a", state: "idle" as const },
  question: null, input: "", partial: "",
};

test("page movement, frozen scrollback, incoming lines and return to live", () => {
  const out = { columns: 80, rows: 24, color: false, write() {} };
  const screen = new Screen(out);
  screen.update(panel);
  screen.print(Array.from({ length: 60 }, (_, i) => ({ style: "text", text: String(i) })));
  expect(screen.frame()[1]).toBe("38");
  screen.scroll(-1);
  expect(screen.frame()[1]).toBe("17");
  screen.print([{ style: "text", text: "60" }, { style: "text", text: "61" }]);
  expect(screen.frame()[1]).toBe("17");
  expect(screen.frame().at(-2)).toContain("2 new lines below");
  screen.scroll(-1);
  expect(screen.frame()[1]).toBe("0");
  screen.scroll(1);
  expect(screen.frame()[1]).toBe("20");
  screen.scroll(1);
  expect(screen.frame().at(-2)).toBe("61");
  screen.scroll(-1);
  screen.scroll(0);
  expect(screen.frame().at(-2)).toBe("61");
  out.columns = 120;
  out.rows = 40;
  expect(screen.frame()[1]).toBe("24");
  screen.close();
});

test("only changed lines written, one write per frame, cleanup cancels pending frame", async () => {
  expect(diff(["a", "b"], ["a", ""])).toBe("\x1b[2;1H\x1b[2K");
  expect(diff(["a"], ["a"])).toBe("");
  const writes: string[] = [];
  const screen = new Screen({ write: s => writes.push(s), columns: 80, color: false });
  screen.update(panel);
  await Bun.sleep(55);
  expect(writes[0]).toStartWith("\x1b[?1049h\x1b[?2026$p");
  expect(writes[0]).not.toContain("?2026h");
  screen.synced = true;
  screen.update({ ...panel, partial: "h" });
  screen.update({ ...panel, partial: "hello" });
  await Bun.sleep(55);
  expect(writes[1]).toBe("\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[2Khello\x1b[24;6H\x1b[?25h\x1b[?2026l");
  screen.update(panel);
  screen.close();
  await Bun.sleep(55);
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEndWith("\x1b[?25h\x1b[?1049l");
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
    screen.close();
  });
}
