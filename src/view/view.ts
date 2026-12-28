// `kmalu view <agent>`: connect to the daemon socket, follow one agent, let the user type. No I/O of its own besides
// the socket and the `ScreenOut` / key feed it is given, so tests can drive it with a fake daemon.
import { join } from "node:path";
import { watchUpdates, type UpdateCheck } from "../upgrade-check";
import { encode, LineDecoder, PROTOCOL_VERSION, SOCKET_NAME, type ClientMessage, type DaemonMessage } from "../daemon/protocol";
import { chatCommand } from "../daemon/chat-commands";
import type { ProjectRepos } from "../daemon/protocol";
import { agentEvents, entryEvents, findAgent, headerEvent, isOrchestrator, questionEvent } from "./adapter";
import { agentRepo } from "./links";
import { LineEditor } from "./input";
import { initialState, oneLine, reduce, type ViewEvent, type ViewState } from "./model";
import { Screen, type ScreenOut } from "./screen";
import { nextLine } from "../queue/queue";

export interface ViewOptions {
  dir: string;
  agent: string;
  out: ScreenOut;
  checkUpdate?: UpdateCheck;
  /** Lines of text printed before anything else (e.g. the logo). */
  banner?: string | null;
  tail?: number;
  /** How long a lost daemon connection is retried before the view ends. Default 30 s. */
  reconnectMs?: number;
  /** Pause between reconnect attempts. Default 500 ms. */
  retryMs?: number;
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
  let updateAvailable = false;
  /** The work queue's "Next: ..." line, or null. */
  let queueLine: string | null = null;
  /** The projects' repos from the last status, and the agent's own repo when kmalu knows it. */
  let projects: ProjectRepos[] = [];
  let repo: string | null = null;
  let stopUpdates: (() => void) | undefined;
  let sock: Awaited<ReturnType<typeof Bun.connect>> | null = null;
  /** Counts connections, so a late event of a dead socket is ignored. */
  let generation = 0;
  let reconnecting = false;
  let needSubscribe = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while a reconnect attempt waits for its welcome (true) or for its socket to close (false). */
  let attempt: ((welcomed: boolean) => void) | null = null;
  /** When the last transcript data arrived. After a reconnect only newer entries are shown. */
  let lastReceived = "";
  let cutoff: string | null = null;
  /** Ids of inputs sent while the agent worked that have not started a turn yet. */
  const queued = new Set<string>();
  editor.isQueued = (id) => queued.has(id);

  const send = (m: ClientMessage) => sock?.write(encode(m));
  const finish = (code: number, line?: string) => {
    if (finished) return;
    finished = true;
    stopUpdates?.();
    clearTimeout(retryTimer);
    attempt?.(false);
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
      // Display the orchestrator identity even before the first status arrives.
      header: state.header.role === "?" && isOrchestrator(agentId)
        ? { ...state.header, role: "orchestrator" } : state.header,
      question: q ? { q, more: state.questions.length - 1 } : null,
      input: editor.text,
      cursor: editor.cursor,
      partial: state.partial,
      updateAvailable,
      reconnecting,
      queue: queueLine,
      repo,
    });
  };
  /** The last notice shown, so the same notice from two sources (agent event and daemon) shows once. */
  let lastNotice = { text: "", at: 0 };
  const apply = (evs: ViewEvent[]) => {
    for (const ev of evs) {
      if (ev.kind === "notice") {
        const text = ev.text.replace(/^(kmalu:\s*)+/, "");
        if (text === lastNotice.text && Date.now() - lastNotice.at < 5000) continue;
        lastNotice = { text, at: Date.now() };
      }
      // A user turn starts with every waiting input; an idle agent has nothing waiting.
      if (ev.kind === "user_input" || (ev.kind === "state" && ev.state === "idle")) queued.clear();
      const r = reduce(state, ev);
      state = r.state;
      screen.print(r.lines);
    }
    refresh();
  };

  let gotWelcome = false;
  let firstAnswer = true;
  const handle = (m: DaemonMessage) => {
    switch (m.type) {
      case "welcome":
        gotWelcome = true;
        if (attempt) attempt(true);
        send({ type: "status" });
        break;
      case "status": {
        const a = findAgent(m.agents, o.agent);
        if (!a) {
          finish(1, `kmalu: no agent "${o.agent}". Agents: ${m.agents.map((x) => x.id).join(", ") || "(none)"}`);
          return;
        }
        agentId = a.id;
        if (m.queue) queueLine = nextLine(m.queue);
        if (m.projects) projects = m.projects;
        repo = agentRepo(a, projects);
        const first = !state.header.role || state.header.role === "?";
        const ids = new Set(m.questions.map((q) => q.id));
        const closed: ViewEvent[] = state.questions.filter((q) => !ids.has(q.id)).map((q) => ({ kind: "question_closed", id: q.id }));
        apply([headerEvent(a), ...closed, ...m.questions.map(questionEvent)]);
        if (first || needSubscribe) {
          needSubscribe = false;
          send({ type: "subscribe", agent: a.id, tail: o.tail });
        }
        break;
      }
      case "agents": {
        const a = findAgent(m.agents, o.agent);
        if (a) {
          repo = agentRepo(a, projects);
          apply([headerEvent(a)]);
        }
        break;
      }
      case "queue":
        queueLine = nextLine(m.items);
        refresh();
        break;
      case "questions": {
        const ids = new Set(m.questions.map((q) => q.id));
        const evs: ViewEvent[] = state.questions.filter((q) => !ids.has(q.id)).map((q) => ({ kind: "question_closed", id: q.id }));
        apply([...evs, ...m.questions.map(questionEvent)]);
        break;
      }
      case "history":
        if (m.agent === agentId) {
          // After a reconnect the daemon sends the whole tail again. Show only what this view has not shown yet.
          const fresh = cutoff === null ? m.entries : m.entries.filter((e) => e.ts > cutoff!);
          cutoff = null;
          lastReceived = new Date().toISOString();
          apply(fresh.flatMap(entryEvents));
          if (!fresh.length) screen.repaint();
        }
        break;
      case "event":
        if (m.agent === agentId) {
          lastReceived = new Date().toISOString();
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
  };

  /** Open the socket and say hello. False when nobody listens. */
  const attach = async (): Promise<boolean> => {
    const mine = ++generation;
    const decoder = new LineDecoder<DaemonMessage>((m) => {
      if (mine === generation && !finished) handle(m);
    });
    try {
      sock = await Bun.connect({
        unix: socketPath(o.dir),
        socket: {
          data: (_s, d) => decoder.push(d),
          close: () => {
            if (finished || mine !== generation) return;
            if (!gotWelcome) return finish(1, notRunningMessage(o.dir));
            if (attempt) return attempt(false);
            void reconnect();
          },
          error: () => {},
        },
      });
    } catch {
      return false;
    }
    if (finished) {
      sock?.end();
      return false;
    }
    send({ type: "hello", v: PROTOCOL_VERSION, client: "view" });
    return true;
  };

  /** The socket was lost. Retry until it works or `reconnectMs` pass. Terminal cleanup stays in `finish`. */
  const reconnect = async () => {
    if (reconnecting || finished) return;
    reconnecting = true;
    cutoff = lastReceived || null;
    refresh();
    const deadline = Date.now() + (o.reconnectMs ?? 30_000);
    while (!finished && Date.now() < deadline) {
      if (await attach()) {
        const welcomed = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), Math.max(1, deadline - Date.now()));
          attempt = (ok) => {
            clearTimeout(timer);
            resolve(ok);
          };
        });
        attempt = null;
        if (finished) return;
        if (welcomed) {
          reconnecting = false;
          needSubscribe = true;
          // Text the old daemon was still streaming will not finish: the notice flushes it as a line.
          apply([{ kind: "notice", text: "reconnected" }]);
          screen.repaint();
          return;
        }
        sock?.end();
      }
      if (finished) return;
      await new Promise<void>((resolve) => {
        retryTimer = setTimeout(resolve, o.retryMs ?? 500);
      });
    }
    finish(1, "kmalu: could not reconnect to the daemon in time. Run `kmalu view` again when it is back.");
  };

  if (!(await attach())) return { error: notRunningMessage(o.dir) };
  refresh();
  if (o.checkUpdate) {
    stopUpdates = watchUpdates(o.checkUpdate, available => {
      updateAvailable = available;
      refresh();
    });
  }

  const submit = (text: string, id?: string, replace = false) => {
    if (reconnecting) {
      apply([{ kind: "notice", text: "reconnecting: your input was not sent" }]);
      return;
    }
    const q = isOrchestrator(agentId) ? state.questions[0] : undefined;
    if (q) {
      if (q.approval && text !== "yes" && text !== "no") {
        apply([{ kind: "notice", text: "answer y or n" }]);
        return;
      }
      send({ type: "user_reply", re: q.id, text });
      apply([{ kind: "answered", question: q.text, answer: text }, { kind: "question_closed", id: q.id }]);
      return;
    }
    send({ type: "input", agent: agentId, text, ...(id ? { id } : {}), ...(replace ? { replace } : {}) });
    if (replace) {
      apply([{ kind: "queued", text: `${oneLine(text, 300)} (edited)` }]);
      return;
    }
    if (state.header.state !== "working" || (isOrchestrator(agentId) && chatCommand(text))) return;
    const first = queued.size === 0;
    if (id) queued.add(id);
    apply([
      { kind: "queued", text: oneLine(text, 300) },
      ...(first ? [{ kind: "info" as const, text: "(runs when this turn ends; Ctrl-C stops the turn and sends it now)" }] : []),
    ]);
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
        if (a.kind === "mouse") {
          screen.pointer(a.type, a.x, a.y);
          continue;
        }
        // A key press ends the selection. The wheel keeps it: it points at the text, not at the screen.
        if (!(a.kind === "scroll" && a.wheel)) screen.unselect();
        if (a.kind === "scroll") {
          screen.scroll(a.direction, a.wheel);
          continue;
        }
        // Typing and sending keep the scrollback position. Ctrl-End or the wheel returns to the newest output.
        if (a.kind === "submit") submit(a.text, a.id, a.replace);
        else if (a.kind === "pick") {
          const q = state.questions[0];
          if (q) submit(q.options[a.index] ?? "");
        } else if (a.kind === "interrupt") {
          if (reconnecting) {
            apply([{ kind: "notice", text: "reconnecting: the interrupt was not sent" }]);
            continue;
          }
          send({ type: "interrupt", agent: agentId });
          apply([{
            kind: "info",
            text: queued.size
              ? "(interrupt sent; your queued input runs next)"
              : "(interrupt sent; Ctrl-D leaves the view, the agent keeps running)",
          }]);
        } else if (a.kind === "quit") finish(0, "kmalu: view closed. The agent keeps running.");
      }
      refresh();
    },
  };
}
