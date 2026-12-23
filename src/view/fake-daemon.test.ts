import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode, LineDecoder, PROTOCOL_VERSION, type AgentStatus, type ClientMessage, type DaemonMessage, type OpenQuestion } from "../daemon/protocol";
import { parseViewArgs } from "./command";
import { startView, socketPath, type RunningView } from "./view";

const dirs: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach((f) => f());
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
});

const orch: AgentStatus = { id: "orch", role: "orchestrator", state: "idle", model: { key: "sol", name: "Sol" }, pending: 0 };
const worker: AgentStatus = { id: "w1", role: "worker", state: "working", model: { key: "sonnet", name: "Sonnet", effort: "high" }, pending: 0 };

/** A fake daemon: records what the client sends, answers like the real one, and lets the test push messages. */
function fakeDaemon(opts: { questions?: OpenQuestion[]; history?: DaemonMessage["type"] extends never ? never : any[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kmalu-view-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".kmalu"));
  const got: ClientMessage[] = [];
  let sock: any;
  const server = Bun.listen({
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
  const push = (m: DaemonMessage) => sock.write(encode(m));
  const dec = new LineDecoder<ClientMessage>((m) => {
    got.push(m);
    if (m.type === "hello") push({ type: "welcome", v: PROTOCOL_VERSION, workspace: dir, profile: "p", pid: 1, owner: "me" });
    if (m.type === "status") push({ type: "status", agents: [orch, worker], questions: opts.questions ?? [] });
    if (m.type === "subscribe") push({ type: "history", agent: m.agent, entries: opts.history ?? [] });
  });
  stops.push(() => server.stop(true));
  return { dir, got, push };
}

function screen() {
  let text = "";
  return { out: { write: (s: string) => void (text += s), columns: 80, color: false }, text: () => text };
}
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(10);
  expect(f()).toBe(true);
};
async function open(d: ReturnType<typeof fakeDaemon>, agent: string, s = screen()) {
  const v = await startView({ dir: d.dir, agent, out: s.out });
  if ("error" in v) throw new Error(v.error);
  stops.push(() => v.close());
  return { v: v as RunningView, s };
}

describe("kmalu view against a fake daemon", () => {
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
    expect(frame).toContain("\x1b[23;1H\x1b[2Kw1 | worker");
    for (const [i, line] of ["First", "Second", "Checking the workspace.", "• First item", "> list {}", "Result"].entries()) {
      expect(frame).toContain(`\x1b[${i + 1};1H\x1b[2K${line}`);
    }
    expect(s.text().slice(before)).not.toContain("workspace.-");
  });

  test("typing restores live history after Page Up", async () => {
    const d = fakeDaemon({ history: [{ ts: "t", type: "assistant", text: "row\n".repeat(50) }] });
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("row"));
    v.key("\x1b[5~");
    await until(() => s.text().includes("Scrolled back"));
    d.push({ type: "event", agent: "w1", event: { type: "text", text: "newest row\n" } });
    await until(() => s.text().includes("1 new line"));
    expect(s.text()).not.toContain("newest row");
    v.key("x");
    await until(() => s.text().includes("newest row"));
    expect(s.text()).toContain("you> x");
  });

  test("typing sends input; Ctrl-C sends interrupt; Ctrl-D leaves", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "w1");
    await until(() => s.text().includes("w1 | worker"));
    v.key("hello there\r");
    v.key("\x03");
    await until(() => d.got.some((m) => m.type === "interrupt"));
    expect(d.got).toContainEqual({ type: "input", agent: "w1", text: "hello there" });
    expect(d.got).toContainEqual({ type: "interrupt", agent: "w1" });
    v.key("\x04");
    expect(await v.done).toBe(0);
    expect(s.text()).toContain("The agent keeps running");
  });

  test("orchestrator: ask_user options 1/2/3 and free text go back as user_reply", async () => {
    const q: OpenQuestion = { id: "m1", from: "orch", at: "t", text: "Which way?", options: ["left", "right"] };
    const d = fakeDaemon({ questions: [q] });
    const { v, s } = await open(d, "orchestrator");
    await until(() => s.text().includes("1) left"));
    expect(d.got.at(-1)).toMatchObject({ type: "subscribe", agent: "orch" });
    v.key("2");
    await until(() => d.got.some((m) => m.type === "user_reply"));
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "m1", text: "right" });

    d.push({ type: "questions", questions: [{ ...q, id: "m2", text: "Name?", options: [] }] });
    await until(() => s.text().includes("Name?"));
    v.key("Ada\r");
    await until(() => d.got.filter((m) => m.type === "user_reply").length === 2);
    expect(d.got.at(-1)).toEqual({ type: "user_reply", re: "m2", text: "Ada" });
  });

  test("outward-action approval is yes/no", async () => {
    const q: OpenQuestion = { id: "g1", from: "orch", at: "t", text: 'Allow the outward action "gh_comment"?', options: ["yes", "no"] };
    const d = fakeDaemon({ questions: [q] });
    const { v, s } = await open(d, "orch");
    await until(() => s.text().includes("y = yes, n = no"));
    v.key("y");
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

  test("unknown agent exits 1 and lists agents; daemon closing ends the view", async () => {
    const d = fakeDaemon();
    const { v, s } = await open(d, "nope");
    expect(await v.done).toBe(1);
    expect(s.text()).toContain("orch, w1");
  });

  test("parseViewArgs", () => {
    expect(parseViewArgs(["w1", "--dir", "/x"])).toEqual({ agent: "w1", dir: "/x" });
    expect(parseViewArgs([])).toBeNull();
    expect(parseViewArgs(["a", "b"])).toBeNull();
  });
});
