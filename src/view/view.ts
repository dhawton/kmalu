// `kmalu view <agent>`: connect to the daemon socket, follow one agent, let the user type. No I/O of its own besides
// the socket and the `ScreenOut` / key feed it is given, so tests can drive it with a fake daemon.
import { join } from "node:path";
import { encode, LineDecoder, PROTOCOL_VERSION, SOCKET_NAME, type ClientMessage, type DaemonMessage } from "../daemon/protocol";
import { agentEvents, entryEvents, findAgent, headerEvent, isOrchestrator, questionEvent } from "./adapter";
import { LineEditor } from "./input";
import { initialState, reduce, type ViewEvent, type ViewState } from "./model";
import { Screen, type ScreenOut } from "./screen";

export interface ViewOptions {
  dir: string;
  agent: string;
  out: ScreenOut;
  /** Lines of text printed before anything else (e.g. the logo). */
  banner?: string | null;
  tail?: number;
}

export interface RunningView {
  /** Feed raw stdin text here. */
  key(chunk: string): void;
  /** Resolves with the exit code when the view ends. */
  done: Promise<number>;
  resize(): void;
  close(): void;
}

export function socketPath(dir: string): string {
  return join(dir, ".kmalu", SOCKET_NAME);
}

export function notRunningMessage(dir: string): string {
  return `kmalu: the daemon is not running for ${dir}.\nStart it there with: kmalu start`;
}

export async function startView(o: ViewOptions): Promise<RunningView | { error: string }> {
  const screen = new Screen(o.out, o.banner ?? "");
  const editor = new LineEditor();
  let state: ViewState = initialState(o.agent);
  let agentId = o.agent;
  let exit!: (code: number) => void;
  const done = new Promise<number>((r) => (exit = r));
  let finished = false;
  let sock: Awaited<ReturnType<typeof Bun.connect>> | null = null;

  const send = (m: ClientMessage) => sock?.write(encode(m));
  const finish = (code: number, line?: string) => {
    if (finished) return;
    finished = true;
    screen.close();
    if (line) o.out.write(`${line}\n`);
    sock?.end();
    exit(code);
  };

  const refresh = () => {
    const q = isOrchestrator(agentId) ? state.questions[0] : undefined;
    editor.options = q && !q.approval ? q.options.length : 0;
    editor.approval = !!q?.approval;
    screen.update({
      header: state.header,
      question: q ? { q, more: state.questions.length - 1 } : null,
      input: editor.text,
      partial: state.partial,
    });
  };
  const apply = (evs: ViewEvent[]) => {
    for (const ev of evs) {
      const r = reduce(state, ev);
      state = r.state;
      screen.print(r.lines);
    }
    refresh();
  };

  let gotWelcome = false;
  let firstAnswer = true;
  const decoder = new LineDecoder<DaemonMessage>((m) => {
    switch (m.type) {
      case "welcome":
        gotWelcome = true;
        send({ type: "status" });
        break;
      case "status": {
        const a = findAgent(m.agents, o.agent);
        if (!a) {
          finish(1, `kmalu: no agent "${o.agent}". Agents: ${m.agents.map((x) => x.id).join(", ") || "(none)"}`);
          return;
        }
        agentId = a.id;
        const first = !state.header.role || state.header.role === "?";
        apply([headerEvent(a), ...m.questions.map(questionEvent)]);
        if (first) send({ type: "subscribe", agent: a.id, tail: o.tail });
        break;
      }
      case "agents": {
        const a = findAgent(m.agents, o.agent);
        if (a) apply([headerEvent(a)]);
        break;
      }
      case "questions": {
        const ids = new Set(m.questions.map((q) => q.id));
        const evs: ViewEvent[] = state.questions.filter((q) => !ids.has(q.id)).map((q) => ({ kind: "question_closed", id: q.id }));
        apply([...evs, ...m.questions.map(questionEvent)]);
        break;
      }
      case "history":
        if (m.agent === agentId) apply(m.entries.flatMap(entryEvents));
        break;
      case "event":
        if (m.agent === agentId) {
          apply(agentEvents(m.event));
          if (firstAnswer && m.event.type === "turn_end") {
            firstAnswer = false;
            screen.repaint();
          }
        }
        break;
      case "notice":
        apply([{ kind: "notice", text: m.text }]);
        break;
      case "error":
        apply([{ kind: "error", text: m.message }]);
        break;
      default:
        break; // unknown or not for a view: ignore
    }
  });

  try {
    sock = await Bun.connect({
      unix: socketPath(o.dir),
      socket: {
        data: (_s, d) => decoder.push(d),
        close: () => {
          if (finished) return;
          finish(1, gotWelcome ? "kmalu: the daemon closed the connection. Run `kmalu view` again when it is back." : notRunningMessage(o.dir));
        },
        error: () => {},
      },
    });
  } catch {
    return { error: notRunningMessage(o.dir) };
  }
  send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
  refresh();

  const submit = (text: string) => {
    const q = isOrchestrator(agentId) ? state.questions[0] : undefined;
    if (q) {
      if (q.approval && text !== "yes" && text !== "no") {
        apply([{ kind: "notice", text: "answer y or n" }]);
        return;
      }
      send({ type: "user_reply", re: q.id, text });
      apply([{ kind: "user_input", text: `(answer) ${text}` }, { kind: "question_closed", id: q.id }]);
      return;
    }
    send({ type: "input", agent: agentId, text });
    if (state.header.state === "working") apply([{ kind: "info", text: "(queued for the next turn edge)" }]);
  };

  return {
    done,
    resize: () => screen.repaint(),
    close: () => finish(0),
    key(chunk) {
      for (const a of editor.feed(chunk)) {
        if (a.kind === "sync") {
          screen.synced = true;
          continue;
        }
        if (a.kind === "scroll") {
          screen.scroll(a.direction, a.wheel);
          continue;
        }
        if (a.kind !== "interrupt") screen.scroll(0);
        if (a.kind === "submit") submit(a.text);
        else if (a.kind === "pick") {
          const q = state.questions[0];
          if (q) submit(q.options[a.index] ?? "");
        } else if (a.kind === "interrupt") {
          send({ type: "interrupt", agent: agentId });
          apply([{ kind: "info", text: "(interrupt sent; Ctrl-D leaves the view, the agent keeps running)" }]);
        } else if (a.kind === "quit") finish(0, "kmalu: view closed. The agent keeps running.");
      }
      refresh();
    },
  };
}
