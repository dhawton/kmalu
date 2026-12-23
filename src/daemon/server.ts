// NDJSON over a unix socket: the daemon's listener and a small client (used by the tool relay, the CLI and tests).
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { Socket } from "bun";
import { encode, LineDecoder, type ClientMessage, type DaemonMessage } from "./protocol";

/** macOS allows 104 bytes for a unix socket path (Linux 108). */
export const MAX_SOCKET_PATH = 103;

/** One connection, as the daemon sees it. */
export interface Conn {
  readonly id: number;
  send(msg: DaemonMessage): void;
  close(): void;
  /** Free slot for the daemon's per-connection state. */
  state: Record<string, unknown>;
}

interface ConnData {
  conn: Conn;
  out: Buffer[];
  decoder: LineDecoder<ClientMessage>;
}

export interface ServerHandlers {
  message(conn: Conn, msg: ClientMessage): void;
  closed(conn: Conn): void;
}

export class SocketServer {
  private listener?: ReturnType<typeof Bun.listen<ConnData>>;
  private conns = new Set<Socket<ConnData>>();
  private seq = 0;

  constructor(readonly path: string, private handlers: ServerHandlers) {}

  start() {
    if (Buffer.byteLength(this.path) > MAX_SOCKET_PATH) throw new Error(`socket path is too long for a unix socket: ${this.path}`);
    // The caller holds the profile lock, so a socket file left here is from a dead daemon.
    if (existsSync(this.path)) unlinkSync(this.path);
    const flush = (s: Socket<ConnData>) => {
      const d = s.data;
      while (d.out.length) {
        const buf = d.out[0]!;
        const n = s.write(buf);
        if (n < 0) return;
        if (n < buf.length) {
          d.out[0] = buf.subarray(n);
          return;
        }
        d.out.shift();
      }
    };
    this.listener = Bun.listen<ConnData>({
      unix: this.path,
      socket: {
        open: (s) => {
          const conn: Conn = {
            id: ++this.seq,
            state: {},
            send: (msg) => {
              s.data.out.push(Buffer.from(encode(msg)));
              flush(s);
            },
            close: () => s.end(),
          };
          s.data = { conn, out: [], decoder: new LineDecoder<ClientMessage>((m) => this.safe(() => this.handlers.message(conn, m))) };
          this.conns.add(s);
        },
        data: (s, chunk) => s.data.decoder.push(chunk),
        drain: (s) => flush(s),
        close: (s) => {
          this.conns.delete(s);
          this.safe(() => this.handlers.closed(s.data.conn));
        },
        error: () => {},
      },
    });
    chmodSync(this.path, 0o600);
  }

  private safe(fn: () => void) {
    try {
      fn();
    } catch (e) {
      console.error(`kmalu daemon: ${(e as Error).stack ?? e}`);
    }
  }

  stop() {
    for (const s of this.conns) s.end();
    this.listener?.stop(true);
    this.listener = undefined;
    try {
      unlinkSync(this.path);
    } catch {
      // gone already
    }
  }
}

/** A client connection. Messages arrive through `on`; `closed` resolves when the socket ends. */
export interface Client {
  send(msg: ClientMessage): void;
  on(fn: (msg: DaemonMessage) => void): () => void;
  /** The next message that matches. Rejects when the socket closes first or after `timeoutMs`. */
  wait<T extends DaemonMessage>(match: (m: DaemonMessage) => m is T, timeoutMs?: number): Promise<T>;
  wait(match: (m: DaemonMessage) => boolean, timeoutMs?: number): Promise<DaemonMessage>;
  close(): void;
  closed: Promise<void>;
}

export async function connect(path: string): Promise<Client> {
  const listeners = new Set<(m: DaemonMessage) => void>();
  const closed = Promise.withResolvers<void>();
  let isClosed = false;
  const out: Buffer[] = [];
  const decoder = new LineDecoder<DaemonMessage>((m) => {
    for (const l of [...listeners]) l(m);
  });
  const flush = (s: Socket<undefined>) => {
    while (out.length) {
      const buf = out[0]!;
      const n = s.write(buf);
      if (n < 0) return;
      if (n < buf.length) {
        out[0] = buf.subarray(n);
        return;
      }
      out.shift();
    }
  };
  const sock = await Bun.connect({
    unix: path,
    socket: {
      data: (_s, chunk) => decoder.push(chunk),
      drain: (s) => flush(s),
      close: () => {
        isClosed = true;
        closed.resolve();
      },
      error: () => {},
    },
  });
  const on = (fn: (m: DaemonMessage) => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  return {
    send(msg) {
      out.push(Buffer.from(encode(msg)));
      flush(sock);
    },
    on,
    wait(match: (m: DaemonMessage) => boolean, timeoutMs = 10_000) {
      return new Promise<any>((resolve, reject) => {
        if (isClosed) return reject(new Error("socket closed"));
        const timer = setTimeout(() => {
          off();
          reject(new Error("timed out waiting for the daemon"));
        }, timeoutMs);
        const off = on((m) => {
          if (!match(m)) return;
          clearTimeout(timer);
          off();
          resolve(m);
        });
        void closed.promise.then(() => {
          clearTimeout(timer);
          off();
          reject(new Error("socket closed"));
        });
      });
    },
    close() {
      sock.end();
    },
    closed: closed.promise,
  };
}
