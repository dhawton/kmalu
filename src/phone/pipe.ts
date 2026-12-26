// The relay pipe: one outbound WebSocket from the daemon to `<relay url>/pipe/daemon` that carries phone sessions
// when the phone is away from the LAN (docs/phone.md, "Relay pipe"; contract section 5).
//
// Frames: type (1 byte) || session (16 bytes) || payload. 0x01 open, 0x02 data, 0x03 close, 0x10 notify.
// The relay passes session frames unchanged; it never sees the keys. The pipe token is read lazily, held in memory,
// sent only in the Authorization header, and never logged.
import { createHash, randomBytes } from "node:crypto";
import type { TokenSource } from "../relay/client";
import type { PhoneSession, Transport } from "./session";

export const OPEN = 0x01;
export const DATA = 0x02;
export const CLOSE = 0x03;
export const NOTIFY = 0x10;

export const PING_MS = 25_000;
export const IDLE_MS = 120_000;
/** At most one notify per this many ms. */
export const NOTIFY_MS = 30_000;

const ZERO_SESSION = Buffer.alloc(16);

/** The pipe id: the first 22 characters of b64u(SHA-384(token)). The relay derives the same id. */
export function pipeId(token: string): string {
  return createHash("sha384").update(token, "utf8").digest("base64url").slice(0, 22);
}

export function frame(type: number, session: Uint8Array, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([type]), session, payload]);
}

/** The phone hub, as the pipe uses it. */
export interface PipeHub {
  accept(transport: Transport, viaPipe: boolean): PhoneSession;
  ended(session: PhoneSession): void;
}

/** The WebSocket the pipe uses. Tests pass a fake. */
export interface PipeSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  ping?(): void;
  close(code?: number): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  addEventListener?(type: "pong", fn: () => void): void;
}

export interface PipeOptions {
  /** The relay base URL (`https://...`; `http` only for localhost). */
  url: string;
  token: TokenSource;
  hub: PipeHub;
  log: (line: string) => void;
  /** Retry delays in ms. Default 1 s up to 60 s. */
  backoff?: { base: number; max: number };
  socket?: (url: string, headers: Record<string, string>) => PipeSocket;
  now?: () => number;
  pingMs?: number;
  idleMs?: number;
}

export class Pipe {
  private ws?: PipeSocket;
  private sessions = new Map<string, PhoneSession>();
  private stopped = false;
  private delay: number;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private lastSeen = 0;
  private lastNotify = -Infinity;
  private count = 0;
  private pending = false;
  private token: string | null = null;
  /** The pipe id, once the token is known. */
  id?: string;
  readonly url: string;

  constructor(private opts: PipeOptions) {
    const u = new URL(opts.url);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)))
      throw new Error("the relay URL must use https (http only for localhost)");
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    this.url = `${u.href.replace(/\/+$/, "")}/pipe/daemon`;
    this.delay = this.backoff.base;
  }

  private get backoff() {
    return this.opts.backoff ?? { base: 1000, max: 60_000 };
  }

  private get now() {
    return (this.opts.now ?? Date.now)();
  }

  /** True while the socket to the relay is open. */
  get online() {
    return this.ws?.readyState === 1;
  }

  start() {
    void this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.notifyTimer);
    this.dropSocket();
  }

  /** The number of open questions and approvals now. A rise sends `notify` (at most one per 30 s). */
  openItems(count: number, quiet = false) {
    if (count > this.count && !quiet) this.pending = true;
    this.count = count;
    if (count === 0) this.pending = false;
    this.flushNotify();
  }

  /** Removes the token from a text before it is logged. */
  private scrub(text: string): string {
    return this.token ? text.split(this.token).join("[token]") : text;
  }

  private async connect() {
    if (this.stopped) return;
    let token: string | null;
    try {
      token = (await this.opts.token())?.trim() || null;
    } catch {
      token = null;
    }
    if (this.stopped) return;
    if (!token) {
      this.opts.log("kmalu pipe: no pipe token (check pipe_token_env or pipe_token_command)");
      return this.retry();
    }
    this.token = token;
    this.id = pipeId(token);
    let ws: PipeSocket;
    try {
      const make = this.opts.socket ?? ((url, headers) => new WebSocket(url, { headers } as never) as unknown as PipeSocket);
      ws = make(this.url, { Authorization: `Bearer ${token}` });
    } catch (e) {
      this.opts.log(`kmalu pipe: cannot connect: ${this.scrub((e as Error).message)}`);
      return this.retry();
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.delay = this.backoff.base;
      this.lastSeen = this.now;
      this.opts.log(`kmalu pipe: connected to the relay (pipe ${this.id})`);
      this.pingTimer = setInterval(() => this.tick(), this.opts.pingMs ?? PING_MS);
      this.flushNotify();
    };
    ws.addEventListener?.("pong", () => {
      this.lastSeen = this.now;
    });
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastSeen = this.now;
      this.onFrame(ev.data);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.dropSocket();
      if (this.stopped) return;
      this.opts.log(opened ? "kmalu pipe: the relay closed the pipe" : "kmalu pipe: cannot reach the relay");
      this.retry();
    };
  }

  private retry() {
    if (this.stopped) return;
    const delay = this.delay;
    this.delay = Math.min(this.delay * 2, this.backoff.max);
    this.opts.log(`kmalu pipe: retry in ${delay} ms`);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private tick() {
    const ws = this.ws;
    if (!ws) return;
    if (this.now - this.lastSeen > (this.opts.idleMs ?? IDLE_MS)) {
      this.opts.log("kmalu pipe: no answer from the relay for 2 minutes");
      ws.close(4000);
      ws.onclose?.({});
      return;
    }
    try {
      ws.ping?.();
    } catch {
      // the close handler reconnects
    }
  }

  /** Ends the socket and every phone session on it. */
  private dropSocket() {
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = undefined;
    for (const s of this.sessions.values()) this.opts.hub.ended(s);
    this.sessions.clear();
    if (ws && ws.readyState < 2) {
      try {
        ws.close();
      } catch {
        // gone already
      }
    }
  }

  private send(data: Buffer) {
    if (this.ws?.readyState === 1) this.ws.send(data);
  }

  private onFrame(data: unknown) {
    const buf = data instanceof ArrayBuffer ? Buffer.from(data) : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : undefined;
    if (!buf || buf.length < 17) return;
    const type = buf[0]!;
    const sid = buf.subarray(1, 17);
    const key = sid.toString("hex");
    const payload = buf.subarray(17);
    switch (type) {
      case OPEN: {
        if (this.sessions.has(key)) return;
        const id = Buffer.from(sid);
        let ended = false;
        const session = this.opts.hub.accept({
          send: (b) => {
            if (!ended) this.send(frame(DATA, id, b));
          },
          close: () => {
            if (ended) return;
            ended = true;
            this.sessions.delete(key);
            this.send(frame(CLOSE, id));
          },
        }, true);
        this.sessions.set(key, session);
        return;
      }
      case DATA:
        return this.sessions.get(key)?.onBytes(payload);
      case CLOSE: {
        const s = this.sessions.get(key);
        if (!s) return;
        this.sessions.delete(key);
        this.opts.hub.ended(s);
        return;
      }
      default:
        return; // a type this daemon does not know
    }
  }

  private flushNotify() {
    if (!this.pending || !this.online) return;
    const wait = this.lastNotify + NOTIFY_MS - this.now;
    if (wait > 0) {
      if (!this.notifyTimer) this.notifyTimer = setTimeout(() => {
        this.notifyTimer = undefined;
        this.flushNotify();
      }, wait);
      return;
    }
    this.pending = false;
    this.lastNotify = this.now;
    this.send(frame(NOTIFY, ZERO_SESSION, Buffer.from(JSON.stringify({ ref: randomBytes(9).toString("base64url"), count: this.count }))));
  }
}
