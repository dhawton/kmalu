import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode, LineDecoder, PROTOCOL_VERSION, type AgentStatus, type ClientMessage, type DaemonMessage, type OpenQuestion, type ProjectRepos } from "../daemon/protocol";
import { parseViewArgs } from "./command";
import type { ScreenOut } from "./screen";
import { startView, socketPath, type RunningView, type ViewOptions } from "./view";

const dirs: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((f) => f());
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

const orch: AgentStatus = { id: "orch", role: "orchestrator", state: "idle", model: { key: "sol", name: "Sol" }, pending: 0 };
const worker: AgentStatus = { id: "w1", role: "worker", state: "working", model: { key: "sonnet", name: "Sonnet", effort: "high" }, pending: 0 };

/** A fake daemon: records what the client sends, answers like the real one, and lets the test push messages. */
function fakeDaemon(opts: { questions?: OpenQuestion[]; projects?: ProjectRepos[]; worker?: AgentStatus; history?: DaemonMessage["type"] extends never ? never : any[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-view-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".kmalu"));
  const got: ClientMessage[] = [];
  let sock: any;
  let server: ReturnType<typeof Bun.listen>;
  const up = () => {
    server = Bun.listen({
      unix: socketPath(dir),
      socket: {
        open(s) {
          sock = s;
        },
        data(s, d) {
          dec.push(d);
        },
      },
    });
  };
  /** The daemon goes away: connections end and nobody listens. */
  const down = () => {
    sock?.end();
    server.stop(true);
    rmSync(socketPath(dir), { force: true });
  };
  const push = (m: DaemonMessage) => sock.write(encode(m));
  const dec = new LineDecoder<ClientMessage>((m) => {
    got.push(m);
    if (m.type === "hello") push({ type: "welcome", v: PROTOCOL_VERSION, workspace: dir, profile: "p", pid: 1, owner: "me" });
    if (m.type === "status") push({ type: "status", agents: [orch, opts.worker ?? worker], questions: opts.questions ?? [], ...(opts.projects ? { projects: opts.projects } : {}) });
    if (m.type === "subscribe") push({ type: "history", agent: m.agent, entries: opts.history ?? [] });
  });
  up();
  stops.push(() => server.stop(true));
  return { dir, got, push, up, down };
}

function screen(animateIdle = false) {
  let text = "";
  return { out: { write: (s: string) => void (text += s), columns: 80, color: false, animateIdle }, text: () => text };
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10);
  expect(f()).toBe(true);
};
async function open(d: ReturnType<typeof fakeDaemon>, agent: string, s: { out: ScreenOut; text(): string } = screen(), more: Partial<ViewOptions> = {}) {
  const v = await startView({ dir: d.dir, agent, out: s.out, ...more });
  if ("error" in v) throw new Error(v.error);
  stops.push(() => v.close());
  return { v: v as RunningView, s };
}

describe("kmalu view against a fake daemon", () => {
  test("PR references are OSC 8 links with their URL after them; a bare #N links only to the agent's known repo", async () => {
    const entries = [{ type: "assistant", text: "Opened #12 and owner/other#3.", ts: "2030-01-01T00:00:00.000Z" }];
    const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
    const known = fakeDaemon({ history: entries, worker: { ...worker, project: "app" }, projects: [{ name: "app", repos: ["owner/app"] }] });
    let text = "";
    await open(known, "w1", { out: { write: s => void (text += s), columns: 80, color: false, links: true }, text: () => text });
    await until(() => text.includes("owner/other#3"));
    expect(text).toContain(link("https://github.com/owner/app/pull/12", "#12"));
    expect(text).toContain(link("https://github.com/owner/other/pull/3", "owner/other#3"));
    expect(Bun.stripANSI(text)).toContain("Opened #12 https://github.com/owner/app/pull/12 and owner/other#3");
    expect(Bun.stripANSI(text)).toContain("https://github.com/owner/other/pull/3.");

    // Two repos and no task repo: kmalu does not know which one, so #12 stays text.
    const unknown = fakeDaemon({ history: entries, worker: { ...worker, project: "app" }, projects: [{ name: "app", repos: ["owner/a", "owner/b"] }] });
    let plain = "";
    await open(unknown, "w1", { out: { write: s => void (plain += s), columns: 80, color: false, links: true }, text: () => plain });
    await until(() => plain.includes("owner/other#3"));
    expect(plain).toContain("Opened #12 and ");
    expect(plain).not.toContain("pull/12");
  });

  test("a queue push shows the Next line in the header", async () => {
    const d = fakeDaemon();
    const { s } = await open(d, "orch");
    await until(() => s.text().includes("orchestrator"));
    const at = "2030-01-01T00:00:00.000Z";
    d.push({ type: "queue", items: [
      { id: "q1", project: "demo", title: "Fix login", source: { kind: "asked" }, state: "next", order: 1, addedBy: "user", added: at },
      { id: "q2", project: "", title: "Done one", source: { kind: "asked" }, state: "done", order: 1, addedBy: "user", added: at },
    ] });
    await until(() => s.text().includes("Next: q1 Fix login (demo)"));
    expect(s.text()).not.toContain("Done one");
  });

  test("a pending release lookup does not block input and its notice survives normal refreshes", async () => {
    const d = fakeDaemon();
    const result = Promise.withResolvers<boolean>();
    let active!: AbortSignal;
    const { v, s } = await open(d, "w1", screen(), {
      checkUpdate(signal) {
        active = signal;
        return result.promise;
      },
    });
    await until(() => s.text().includes("working"));
    v.key("hello\r");
    await until(() => d.got.some(m => m.type === "input" && m.text === "hello"));
    expect(s.text()).not.toContain("Update available");
    result.resolve(true);
    await until(() => s.text().includes("Update available"));
    d.push({ type: "event", agent: "w1", event: { type: "state", state: "idle" } });
    await until(() => /ready +Update available/.test(s.text()));
    v.close();
    expect(active.aborted).toBe(true);
  });

  test("says how to start the daemon when there is no socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kmalu-view-"));
    dirs.push(dir);
    const r = await startView({ dir, agent: "orch", out: screen().out });
    expect("error" in r && r.error).toContain("kmalu start");
  });

  test("shows header, history and live events", async () => {
    const d = fakeDaemon({
      history: [
        { ts: "t", type: "user", text: "do it" },
        { ts: "t", type: "assistant", text: "ok, working" },
        { ts: "t", type: "tool_call", id: "1", name: "ls", input: { p: "." } },
      ],
    });
    const { s } = await open(d, "w1");
    await until(() => s.text().includes("ok, working"));
    expect(s.text()).not.toContain("-- history");
    expect(s.text()).not.toContain("-- live --");
    expect(d.got.map((m) => m.type)).toEqual(["hello", "status", "subscribe"]);
    expect(s.text()).toContain("you: do it");
    expect(s.text()).toContain("ok, working");
    expect(s.text()).toContain('> ls {"p":"."}');
    expect(s.text()).toContain("w1 | worker | Sonnet (high) | working");

    d.push({ type: "event", agent: "w1", event: { type: "text", text: "live te" } });
    d.push({ type: "event", agent: "w1", event: { type: "text", text: "xt\n" } });
    d.push({ type: "event", agent: "w1", event: { type: "model", model: { key: "sol", name: "Sol" }, text: "kmalu: w1 Sonnet rate-limited, now Sol" } });
    d.push({ type: "event", agent: "w1", event: { type: "turn_end", stopReason: "error", error: "boom" } });
    d.push({ type: "event", agent: "w1", event: { type: "state", state: "failed" } });
    await until(() => s.text().includes("error: boom"));
    expect(s.text()).toContain("live text");
    expect(s.text()).toContain("kmalu: w1 Sonnet rate-limited, now Sol");
    expect(s.text()).toContain("w1 | worker | Sol | failed");
  });

  test("first answer repaints the header, separate assistant blocks, tools and prompt", async () => {
    const d = fakeDaemon({ history: [
      { ts: "t", type: "assistant", text: "First" },
      { ts: "t", type: "assistant", text: "Second" },
    ] });
    const { s } = await open(d, "w1");
    await until(() => s.text().includes("Second"));
    const before = s.text().length;
    const push = (text: string) => d.push({ type: "event", agent: "w1", event: { type: "text", text } });
    push("Checking the work");
    push("space.");
    push("-");
    push(" First item");
    d.push({ type: "event", agent: "w1", event: { type: "tool_call", id: "1", name: "list", input: {} } });
    d.push({ type: "event", agent: "w1", event: { type: "tool_result", id: "1", output: "ok" } });
    push("Result");
    await until(() => s.text().includes("Result"));
    const streamed = s.text().length;
    d.push({ type: "event", agent: "w1", event: { type: "turn_end", stopReason: "done" } });
    await until(() => s.text().slice(streamed).includes("you> "));
    const frame = s.text().slice(streamed);
    expect(frame).toContain("\x1b[22;1H\x1b[2Kw1 | worker");
    for (const [i, line] of ["First", "Second", "Checking the workspace.", "• First item", "> list {}", "Result"].entries()) {
      expect(frame).toContain(`\x1b[${i + 1};1H\x1b[2K${line}`);
    }
    expect(s.text().slice(before)).not.toContain("workspace.-");
  });

  test("typing and Enter keep the scrollback position; Ctrl-End returns to live history", async () => {
    const d = fakeDaemon({ history: [{ ts: "t", type: "assistant", text: "row\n".repeat(50) }] });
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("row"));
    v.key("\x1b[5~");
    await until(() => s.text().includes("Scrolled back"));
    d.push({ type: "event", agent: "w1", event: { type: "text", text: "newest row\n" } });
    await until(() => s.text().includes("1 new line"));
    expect(s.text()).not.toContain("newest row");
    const mark = s.text().length;
    v.key("x");
    await until(() => s.text().slice(mark).includes("you> x"));
    expect(s.text()).not.toContain("newest row");
    v.key("\x1b[F\r");
    await until(() => d.got.some((m) => m.type === "input" && m.text === "x"));
    expect(s.text()).not.toContain("newest row");
    v.key("\x1b[1;5F");
    await until(() => s.text().includes("newest row"));
  });

  test("a mouse drag selects and copies with OSC 52; a key press clears the highlight", async () => {
    const d = fakeDaemon({ history: [{ ts: "t", type: "assistant", text: "hello world" }] });
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("hello world"));
    v.key("\x1b[<0;1;1M\x1b[<32;5;1M\x1b[<0;5;1m");
    await until(() => s.text().includes("\x1b[7mhello\x1b[27m world"));
    expect(s.text()).toContain(`\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
    expect(s.text()).toContain("Copied 5 characters");
    const mark = s.text().length;
    v.key("x");
    await until(() => s.text().slice(mark).includes("\x1b[1;1H\x1b[2Khello world"));
    expect(d.got.some((m) => m.type === "input")).toBe(false);
  });

  test("typing sends input; Ctrl-C sends interrupt; Ctrl-D leaves", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    v.key("hello there\r");
    v.key("\x03");
    await until(() => d.got.some((m) => m.type === "interrupt"));
    expect(d.got).toContainEqual({ type: "input", agent: "w1", text: "hello there", id: expect.any(String) });
    expect(d.got).toContainEqual({ type: "interrupt", agent: "w1" });
    v.key("\x04");
    expect(await v.done).toBe(0);
    expect(s.text()).toContain("The agent keeps running");
  });

  test("input typed during a turn shows as queued; Ctrl-C sends it now", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    v.key("first\r");
    v.key("second\r");
    await until(() => s.text().includes("queued you> second"));
    expect(s.text()).toContain("queued you> first");
    expect(s.text().split("Ctrl-C stops the turn and sends it now").length).toBe(2);
    v.key("\x03");
    await until(() => s.text().includes("your queued input runs next"));
    d.push({ type: "event", agent: "w1", event: { type: "turn_start", source: "user", input: "first\n\nsecond" } });
    await until(() => s.text().includes("you: first second"));
    v.key("\x03");
    await until(() => s.text().includes("Ctrl-D leaves the view"));
  });

  test("Up and Enter on a queued input edit it in the queue; after it ran, it goes out as new input", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    v.key("fix it\r");
    await until(() => d.got.some((m) => m.type === "input"));
    const sent = d.got.find((m) => m.type === "input") as Extract<ClientMessage, { type: "input" }>;
    v.key("\x1b[A\x1b[D\x1b[Dand test \r");
    await until(() => s.text().includes("queued you> fix and test it (edited)"));
    expect(d.got.at(-1)).toEqual({ type: "input", agent: "w1", text: "fix and test it", id: sent.id, replace: true });
    d.push({ type: "event", agent: "w1", event: { type: "turn_start", source: "user", input: "fix and test it" } });
    await until(() => s.text().includes("you: fix and test it"));
    v.key("\x1b[A!\r");
    await until(() => d.got.filter((m) => m.type === "input").length === 3);
    const last = d.got.at(-1) as Extract<ClientMessage, { type: "input" }>;
    expect(last).toMatchObject({ type: "input", text: "fix and test it!" });
    expect(last.id).not.toBe(sent.id);
    expect(last.replace).toBeUndefined();
  });

  test("a model switch notice from the agent and from the daemon shows once, with one kmalu: prefix", async () => {
    const d = fakeDaemon();
    const { s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    const text = "kmalu: w1 Sonnet rate-limited, now Sol";
    d.push({ type: "notice", text, at: "t" });
    d.push({ type: "event", agent: "w1", event: { type: "model", model: { key: "sol", name: "Sol" }, text } });
    d.push({ type: "notice", text: "kmalu: something else", at: "t" });
    await until(() => s.text().includes("something else"));
    expect(s.text()).not.toContain("kmalu: kmalu:");
    expect(s.text().split("rate-limited, now Sol").length).toBe(2);
  });

  test("a multiline paste never submits an embedded command, including across chunk boundaries", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "orchestrator");
    await until(() => s.text().includes("ready"));
    v.key("\x1b[20");
    v.key("0~/restart\n");
    v.key("what does this do?\n\x1b[20");
    v.key("1~");
    v.key("\r");
    v.key("/reload\nexample\n");
    v.key("\r");
    v.key("/restart\r");
    const inputs = () => d.got.filter((m) => m.type === "input").map((m) => m.text);
    await until(() => inputs().length >= 3);
    expect(inputs()).toEqual(["/restart\nwhat does this do?", "/reload\nexample", "/restart"]);
  });

  test("orchestrator commands go to the daemon as input even while working, except answers", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "orchestrator");
    await until(() => s.text().includes("ready"));
    d.push({ type: "agents", agents: [{ ...orch, state: "working" }] });
    await until(() => s.text().includes("working"));
    v.key("/version\r");
    await until(() => d.got.at(-1)?.type === "input");
    expect(d.got.at(-1)).toMatchObject({ type: "input", agent: "orch", text: "/version" });
    d.push({ type: "event", agent: "orch", event: { type: "warning", message: "kmalu test build" } });
    await until(() => s.text().includes("kmalu test build"));
    expect(s.text()).not.toContain("queued you>");
    d.push({ type: "questions", questions: [{ id: "q", from: "orch", at: "t", text: "Which command?", options: [] }] });
    await until(() => s.text().includes("Which command?"));
    v.key("/restart\r");
    await until(() => d.got.at(-1)?.type === "user_reply");
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "q", text: "/restart" });
  });

  test("orchestrator: ask_user options 1/2/3 and free text go back as user_reply, only on Enter", async () => {
    const q: OpenQuestion = { id: "m1", from: "orch", at: "t", text: "Which way?", options: ["left", "right"] };
    const d = fakeDaemon({ questions: [q] });
    const { v, s } = await open(d, "orchestrator");
    await until(() => s.text().includes("1) left"));
    expect(s.text()).toContain("kmalu | orchestrator | Sol | ready | 1 open");
    expect(d.got.at(-1)).toMatchObject({ type: "subscribe", agent: "orch" });
    // The number alone sends nothing: the answer waits for Enter.
    v.key("2");
    await Bun.sleep(50);
    expect(d.got.some((m) => m.type === "user_reply")).toBe(false);
    v.key("\r");
    await until(() => d.got.some((m) => m.type === "user_reply"));
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "m1", text: "right" });

    d.push({ type: "questions", questions: [{ ...q, id: "m2", text: "Name?", options: [] }] });
    await until(() => s.text().includes("Name?"));
    v.key("Ada\r");
    await until(() => d.got.filter((m) => m.type === "user_reply").length === 2);
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "m2", text: "Ada" });

    // A number with more text goes as typed.
    d.push({ type: "questions", questions: [{ ...q, id: "m3" }] });
    await until(() => s.text().split("1) left").length === 3);
    v.key("1 but slowly\r");
    await until(() => d.got.filter((m) => m.type === "user_reply").length === 3);
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "m3", text: "1 but slowly" });
  });

  test("outward-action approval is yes/no", async () => {
    const q: OpenQuestion = { id: "g1", from: "orch", at: "t", text: 'Allow the outward action "gh_comment"?', options: ["yes", "no"] };
    const d = fakeDaemon({ questions: [q] });
    const { v, s } = await open(d, "orch");
    await until(() => s.text().includes("Type y (yes) or n (no), then Enter."));
    v.key("y");
    await Bun.sleep(50);
    expect(d.got.some((m) => m.type === "user_reply")).toBe(false);
    v.key("\r");
    await until(() => d.got.some((m) => m.type === "user_reply"));
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "g1", text: "yes" });
  });

  test("a worker view does not show orchestrator questions", async () => {
    const q: OpenQuestion = { id: "m1", from: "orch", at: "t", text: "Which way?", options: ["a"] };
    const d = fakeDaemon({ questions: [q] });
    const { s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    expect(s.text()).not.toContain("Which way?");
  });

  test("unknown agent exits 1 and lists agents", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "nope");
    expect(await v.done).toBe(1);
    expect(s.text()).toContain("orch, w1");
  });

  describe("reconnect", () => {
    const history = [{ ts: "2020-01-01T00:00:00.000Z", type: "assistant", text: "first answer" }];

    test("shows reconnecting, resubscribes when the daemon is back, and shows only new transcript", async () => {
      const d = fakeDaemon({ history });
      const { v, s } = await open(d, "w1", screen(), { retryMs: 20 });
      await until(() => s.text().includes("first answer"));
      const subscribes = () => d.got.filter((m) => m.type === "subscribe").length;
      expect(subscribes()).toBe(1);

      d.down();
      await until(() => s.text().includes("reconnecting"));
      // Input typed while the daemon is away is not queued for later.
      v.key("typed while away\r");
      await until(() => s.text().includes("your input was not sent"));

      // The daemon returns; its history holds the old entry and a new one.
      d.got.length = 0;
      history.push({ ts: "2999-01-01T00:00:00.000Z", type: "assistant", text: "answer after restart" });
      d.up();
      await until(() => s.text().includes("answer after restart"));
      expect(d.got.map((m) => m.type)).toEqual(["hello", "status", "subscribe"]);
      expect(d.got.some((m) => m.type === "input")).toBe(false);
      // The reconnect repaints the whole screen, so the raw output holds old text twice. Count rows of the last full frame.
      const lastFrame = s.text().slice(s.text().lastIndexOf("\x1b[2J"));
      expect(lastFrame.match(/first answer/g)).toHaveLength(1);
      expect(s.text()).toContain("reconnected");

      // The view works again.
      v.key("hello again\r");
      await until(() => d.got.some((m) => m.type === "input"));
      expect(d.got.at(-1)).toEqual({ type: "input", agent: "w1", text: "hello again", id: expect.any(String) });
    });

    test("pauses idle animation and refreshes questions on reconnect", async () => {
      const q: OpenQuestion = { id: "m1", from: "orch", at: "t", text: "Which way?", options: ["left"] };
      const questions = [q];
      const d = fakeDaemon({ questions });
      const { s, v } = await open(d, "orchestrator", screen(true), { retryMs: 20 });
      await until(() => s.text().includes("Which way?"));
      expect(s.text()).toMatch(/Sol \| [✧✦✷] \| 1 open/);
      d.down();
      await until(() => s.text().includes("ready | 1 open | reconnecting"));
      const before = s.text().length;
      questions.splice(0, 1, { ...q, id: "m2", text: "Name?", options: [] });
      d.up();
      await until(() => s.text().includes("Name?"));
      expect(s.text().slice(before)).toMatch(/Sol \| [✧✦✷] \| 1 open/);
      v.key("\x04");
      expect(await v.done).toBe(0);
      expect(s.text()).toContain("\x1b[?1049l");
    });

    test("gives up after the reconnect time, restores the terminal and exits 1", async () => {
      const d = fakeDaemon({ history });
      const { v, s } = await open(d, "w1", screen(), { reconnectMs: 250, retryMs: 20 });
      await until(() => s.text().includes("first answer"));
      d.down();
      const started = Date.now();
      expect(await v.done).toBe(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(s.text()).toContain("could not reconnect");
      expect(s.text()).toContain("\x1b[?1049l");
    });

    test("Ctrl-D while reconnecting leaves the view cleanly", async () => {
      const d = fakeDaemon({ history });
      const { v, s } = await open(d, "w1", screen(), { retryMs: 20 });
      await until(() => s.text().includes("first answer"));
      d.down();
      await until(() => s.text().includes("reconnecting"));
      v.key("\x04");
      expect(await v.done).toBe(0);
      expect(s.text()).toContain("\x1b[?1049l");
    });
  });

  test("parseViewArgs", () => {
    expect(parseViewArgs(["w1", "--dir", "/x"])).toEqual({ agent: "w1", dir: "/x" });
    expect(parseViewArgs([])).toBeNull();
    expect(parseViewArgs(["a", "b"])).toBeNull();
  });
});
