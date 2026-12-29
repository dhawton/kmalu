// The web page server, run inside the daemon. HTTP for the page and /api, one WebSocket (/ws) that speaks the
// daemon protocol as a `view` client. See docs/web.md.
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import type { WebListenerConfig } from "../config/schema";
import type { ClientMessage, GroupMember, WebCertificate } from "../daemon/protocol";
import type { Conn } from "../daemon/server";
import type { issueCertificate } from "./acme";
import { assets as builtAssets } from "./assets.generated";
import { readCookie, sessionCookie, SESSION_TTL_MS, WebAuth } from "./auth";
import { allowedClients, canonicalIP, isLoopback } from "./ip";
import { acceptsHost, bracket, linuxPortFix, MACOS_LOW_PORT, webNames, type ListenPlan } from "./listen";
import { Renewal } from "./renew";
import { certificateInfo, webTLS, type TlsPair } from "./tls";
import { spkiPin, type PairContext, type PairReply } from "../phone/pair";
import type { PhoneSession, TlsIdentity, Transport } from "../phone/session";
import { MAX_WIRE_FRAME, pemChain } from "../phone/session";
import { usageRange } from "../usage/log";

/** The daemon side of the WebSocket bridge: the same handler the unix socket uses. */
export interface WebBridge {
  /** A new browser connection. The bridge does the protocol `hello` as a `view` client (it sends `welcome`). */
  open(conn: Conn): void;
  message(conn: Conn, msg: ClientMessage): void;
  closed(conn: Conn): void;
}

/** `/api/info`. */
export interface WebInfo {
  workspace: string;
  profile: string;
  owner: string;
  machine: string;
  version: string;
  pid: number;
  /** Every workspace of the page, the own one first (docs/web.md, "Grouped pages"). */
  workspaces: GroupMember[];
}

export interface WebOptions {
  plan: ListenPlan;
  web?: WebListenerConfig;
  /** Tests can simulate a remote peer without trusting any forwarding headers. */
  clientAddress?: (peer: string) => string;
  issue?: typeof issueCertificate;
  /** The workspace's `.kmalu` folder (for `web-sessions.json`). */
  dir: string;
  bridge: WebBridge;
  info: () => WebInfo;
  log: (line: string) => void;
  assets?: Record<string, { file: string; type: string }>;
  now?: () => number;
  /** Phone pairing (`[phone] enabled`). Its routes exist only on a LAN (HTTPS) listener. */
  phone?: PhoneRoutes;
  /** Phone sessions on `/phone` (docs/phone.md). Absent or undefined: `/phone` is off. */
  phoneSessions?: () => PhoneEndpoint | undefined;
}

/** Where `/phone` WebSockets go: the phone hub. */
export interface PhoneEndpoint {
  accept(transport: Transport, viaPipe: boolean): PhoneSession;
  ended(session: PhoneSession): void;
}

/** `POST /phone/pair/start` and `/phone/pair/finish` (docs/phone.md). */
export interface PhoneRoutes {
  start(body: unknown, ctx: PairContext): Promise<PairReply>;
  finish(body: unknown, ctx: PairContext): Promise<PairReply>;
}

/** Max size of a pairing request body. */
const MAX_PAIR_BODY = 64 * 1024;

/** Message types a browser may send. Everything else gets an error and is not passed on. */
export const WEB_ALLOWED = new Set(["status", "subscribe", "unsubscribe", "input", "interrupt", "user_reply", "intake_refresh", "queue_add", "queue_move", "plan_start", "plan_done", "history_before", "usage", "workers", "worker", "worker_history", "limits", "burn", "machine"]);

/** Max size of one incoming WebSocket frame. */
export const MAX_FRAME = 1024 * 1024;

const FALLBACK_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>kmalu</title></head>
<body style="font-family: system-ui, sans-serif; margin: 3rem">
<p>The kmalu page is not built. Run <code>bun run build:web</code>.</p>
</body></html>
`;

const USED_LINK_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>kmalu</title></head>
<body style="font-family: system-ui, sans-serif; margin: 3rem">
<p>This login link is used or old. Run <code>kmalu web</code> again.</p>
</body></html>
`;

interface WsData {
  conn?: Conn;
  /** A `/phone` socket: binary frames go to this session. */
  phone?: PhoneSession;
  wantsPhone?: boolean;
}

let connSeq = 1_000_000;

export class WebServer {
  readonly auth: WebAuth;
  private server?: Server<WsData>;
  private hosts: string[] = [];
  private allows?: (ip: string) => boolean;
  private refused = new Set<string>();
  private nextPrune = 0;
  private failures = new Map<string, { count: number; until: number }>();
  private renewal?: Renewal;
  private active?: TlsPair & { source: WebCertificate["source"] };
  private activationError?: string;
  alternatives?: string[];
  wildcard?: string;

  get certificate() {
    return this.active && certificateInfo(this.active.x509, this.active.source, this.activationError ?? this.renewal?.error);
  }

  private assets: Record<string, { file: string; type: string }>;
  /** The URL to open, e.g. `http://localhost:3860`. Set while the server runs. */
  url?: string;
  port?: number;

  constructor(private opts: WebOptions) {
    this.auth = new WebAuth(join(opts.dir, "web-sessions.json"), opts.now);
    this.assets = opts.assets ?? builtAssets;
  }

  /** Opens the port. Returns false (after one log line) when the page cannot run; the daemon goes on without it. */
  start(): boolean {
    const { host, ports, fallback } = this.opts.plan;
    const { web = {}, dir, log } = this.opts;
    let names, tls;
    try {
      names = webNames(host, web.acme?.names);
      if (!isLoopback(host)) {
        this.allows = allowedClients(web.allow ?? []);
        let saved;
        if (web.acme) {
          this.renewal = new Renewal(dir, web.acme, log, this.opts.issue);
          try {
            saved = this.renewal.saved();
          } catch (e) {
            log(`kmalu web: cannot load ACME certificate: ${(e as Error).message}`);
          }
          if (!saved) log("kmalu web: using a self-signed certificate until an ACME certificate is available.");
        }
        const pair = saved ?? webTLS(dir, web, names.sans, log);
        tls = pair.tls;
        this.active = { ...pair, source: saved ? "acme" : web.tls_cert ? "own" : "self-signed" };
      }
    } catch (e) {
      log(`kmalu web: ${(e as Error).message}. Running without the web page.`);
      return false;
    }
    for (const [i, port] of ports.entries()) {
      try {
        this.server = this.serve(host, port, tls);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EADDRINUSE" && i < ports.length - 1) continue;
        if (code === "EADDRINUSE") {
          this.opts.log(fallback
            ? `kmalu web: ports ${ports[0]}-${port} on ${host} are in use. Running without the web page.`
            : `kmalu web: port ${port} on ${host} is in use. Running without the web page. Set another port in [web] listen.`);
        } else if (code === "EACCES" && process.platform === "darwin") {
          this.opts.log(`kmalu web: cannot open port ${port}: ${MACOS_LOW_PORT}. Running without the web page.`);
        } else if (code === "EACCES" && process.platform === "linux") {
          this.opts.log(`kmalu web: Linux lets only root open port ${port}. Running without the web page. To allow it, run: ${linuxPortFix(port)}`);
        } else {
          this.opts.log(`kmalu web: cannot listen on ${host}:${port}: ${(e as Error).message}. Running without the web page.`);
        }
        return false;
      }
      break;
    }
    const port = this.server!.port!;
    this.port = port;
    this.hosts = names.hosts;
    this.url = `${tls ? "https" : "http"}://${bracket(names.primary)}:${port}`;
    if (tls) {
      this.alternatives = names.sans
        .filter((name) => name !== names.primary && !name.startsWith("*."))
        .filter((name) => host !== "0.0.0.0" || !name.includes(":"))
        .filter((name) => !canonicalIP(name) || host === "::" || host === "0.0.0.0" || name === host)
        .map((name) => `https://${bracket(name)}:${port}`);
      if (web.acme?.names[0]?.startsWith("*.")) this.wildcard = web.acme.names[0];
      this.renewal?.start((pair) => this.activate(pair));
    }
    return true;
  }

  /** Bun reloads handlers only. Rebind the actual port so existing links and cookies still work. */
  private async activate(pair: TlsPair) {
    const previous = this.active;
    const server = this.server;
    if (!server || !previous || previous.x509.fingerprint256 === pair.x509.fingerprint256) return;
    const { plan: { host }, log } = this.opts;
    const port = server.port!;
    try {
      await server.stop(true);
      if (this.server !== server) return; // the daemon stopped during the swap
      this.server = this.serve(host, port, pair.tls);
      this.active = { ...pair, source: "acme" };
      this.activationError = undefined;
      log(`kmalu web: serving the new ACME certificate on ${bracket(host)}:${port}.`);
    } catch (e) {
      if (this.server !== server) return;
      this.activationError = `cannot serve the new ACME certificate: ${(e as Error).message}`;
      try {
        this.server = this.serve(host, port, previous.tls);
        log(`kmalu web: ${this.activationError}. Restored the previous certificate.`);
      } catch (fallback) {
        this.server = undefined;
        this.url = undefined;
        this.active = undefined;
        log(`kmalu web: ${this.activationError}. Could not restore the previous listener: ${(fallback as Error).message}. Running without the web page.`);
      }
    }
  }

  stop() {
    this.server?.stop(true);
    this.server = undefined;
    this.url = undefined;
    this.active = undefined;
    return this.renewal?.stop();
  }

  /** The TLS chain (leaf first) and key now, for the phone handshake. Undefined on a loopback (HTTP) listener. */
  tlsIdentity(): TlsIdentity | undefined {
    const a = this.active;
    if (!a) return undefined;
    return { chain: pemChain(a.tls.cert), key: createPrivateKey(a.tls.key) };
  }

  /** A one-time login link. */
  loginUrl(): string {
    if (!this.url) throw new Error("the web page is off");
    return `${this.url}/login?token=${this.auth.newToken()}`;
  }

  private serve(host: string, port: number, tls?: { cert: string; key: string }): Server<WsData> {
    return Bun.serve<WsData>({
      hostname: host,
      tls,
      port,
      fetch: (req, server) => this.fetch(req, server),
      websocket: {
        // A sealed phone frame may be a little over 1 MiB. Browser frames are checked against MAX_FRAME below.
        maxPayloadLength: MAX_WIRE_FRAME,
        open: (ws) => this.wsOpen(ws),
        message: (ws, raw) => this.wsMessage(ws, raw),
        close: (ws) => {
          if (ws.data.conn) this.opts.bridge.closed(ws.data.conn);
          if (ws.data.phone) this.opts.phoneSessions?.()?.ended(ws.data.phone);
        },
      },
    });
  }

  /** b64u SHA-256 of the active TLS leaf's SPKI (the phone's `certPin`). */
  get certPin(): string | undefined {
    return this.active && spkiPin(this.active.x509.publicKey.export({ type: "spki", format: "der" }));
  }

  private fetch(req: Request, server: Server<WsData>): Response | Promise<Response> | undefined {
    const peer = server.requestIP(req)?.address ?? "";
    const ip = canonicalIP(this.opts.clientAddress?.(peer) ?? peer);
    if (!ip || (this.allows && !this.allows(ip))) {
      const address = ip ?? "unknown";
      if (!this.refused.has(address) && this.refused.size < 4096) {
        this.refused.add(address);
        this.opts.log(`kmalu web: refused client ${address}`);
      }
      return secure(new Response(null, { status: 403 }));
    }
    const tls = !!this.active;
    const host = (req.headers.get("host") ?? "").toLowerCase();
    // Only our own host names: a page on another name that resolves to 127.0.0.1 (DNS rebinding) gets nothing.
    if (!acceptsHost(this.hosts, host, this.port!, tls)) return secure(text(403, "Forbidden: unknown host.\n"));
    const respond = (res: Response) => secure(res, host, tls);
    const url = new URL(req.url);
    const path = url.pathname;
    // The phone app is no browser: no cookie and no Origin check. LAN (HTTPS) only; `allow` and the host check apply.
    if (path === "/phone/pair/start" || path === "/phone/pair/finish") {
      if (!tls || !this.opts.phone) return respond(json(404, { error: "not found" }));
      if (req.method !== "POST") return respond(json(405, { error: "method not allowed" }));
      return this.pair(req, path.endsWith("/start") ? "start" : "finish", host, ip).then(respond);
    }
    const isRead = req.method === "GET" || req.method === "HEAD";
    const origin = req.headers.get("origin");
    if (path === "/phone") {
      // The phone app: binary frames, no cookie and no Origin check. The handshake signs with the TLS key.
      if (!tls || !this.opts.phoneSessions?.()) return respond(text(404, "Not found.\n"));
      if (server.upgrade(req, { data: { wantsPhone: true } })) return undefined;
      return respond(text(400, "Expected a WebSocket upgrade.\n"));
    }
    const expected = new URL(`${tls ? "https" : "http"}://${host}`).origin;
    if ((!isRead || path === "/ws" || (tls && origin !== null)) && origin !== expected) {
      return respond(text(403, "Forbidden: bad origin.\n"));
    }
    const signedIn = () => this.auth.check(readCookie(req.headers.get("cookie"), sessionCookie(this.port!)));

    if (path === "/login") {
      if (!isRead) return respond(text(405, "Method not allowed.\n"));
      const now = (this.opts.now ?? Date.now)();
      if (now >= this.nextPrune) {
        for (const [address, entry] of this.failures) if (entry.until <= now) this.failures.delete(address);
        this.nextPrune = now + 60_000;
      }
      const last = this.failures.get(ip);
      if (last && last.until > now && last.count >= 10) return respond(text(429, "Too many attempts. Try again later.\n"));
      if (!this.auth.useToken(url.searchParams.get("token"))) {
        if (last && last.until > now) last.count++;
        else this.failures.set(ip, { count: 1, until: now + 60_000 });
        return respond(new Response(USED_LINK_PAGE, { status: 403, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }));
      }
      const cookie = `${sessionCookie(this.port!)}=${this.auth.newSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${tls ? "; Secure" : ""}`;
      return respond(new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": cookie, "Cache-Control": "no-store" } }));
    }
    if (path === "/ws") {
      if (!signedIn()) return respond(json(401, { error: "login" }));
      if (server.upgrade(req, { data: {} })) return undefined;
      return respond(text(400, "Expected a WebSocket upgrade.\n"));
    }
    if (path === "/api" || path.startsWith("/api/")) {
      if (!signedIn()) return respond(json(401, { error: "login" }));
      if (path === "/api/info" && isRead) return respond(json(200, this.opts.info()));
      return respond(json(404, { error: "not found" }));
    }
    if (!isRead) return respond(text(405, "Method not allowed.\n"));
    return respond(this.asset(path));
  }

  /** A request that reaches this listener never came through the relay pipe: `viaPipe` is false here. */
  private async pair(req: Request, step: "start" | "finish", host: string, address: string): Promise<Response> {
    const phone = this.opts.phone!;
    const bad = json(400, { error: step === "start" ? "bad_code" : "bad_credential" });
    if (Number(req.headers.get("content-length") ?? 0) > MAX_PAIR_BODY) return bad;
    let body: unknown;
    try {
      const raw = await req.text();
      if (raw.length > MAX_PAIR_BODY) return bad;
      body = JSON.parse(raw);
    } catch {
      return bad;
    }
    const ctx: PairContext = { viaPipe: false, host, certPin: this.certPin ?? "", address };
    try {
      const r = await phone[step](body, ctx);
      return json(r.status, r.body);
    } catch (e) {
      this.opts.log(`kmalu phone: pairing failed: ${(e as Error).message}`);
      return json(500, { error: "internal" });
    }
  }

  private asset(path: string): Response {
    // Hashed build files: a missing one is a 404, never the page (a script that gets HTML fails in odd ways).
    if (path.startsWith("/assets/") && !this.assets[path]) return text(404, "Not found.\n");
    let key = path === "/" ? "/index.html" : path;
    let entry = this.assets[key];
    if (!entry) {
      key = "/index.html";
      entry = this.assets[key];
    }
    if (!entry) return new Response(FALLBACK_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    const cache = key.startsWith("/assets/") ? "public, max-age=31536000, immutable" : key === "/index.html" ? "no-store" : "no-cache";
    return new Response(Bun.file(entry.file), { headers: { "Content-Type": entry.type, "Cache-Control": cache } });
  }

  private wsOpen(ws: ServerWebSocket<WsData>) {
    if (ws.data.wantsPhone) {
      const hub = this.opts.phoneSessions?.();
      if (!hub) return ws.close();
      ws.data.phone = hub.accept({ send: (b) => void ws.sendBinary(b), close: () => ws.close() }, false);
      return;
    }
    const conn: Conn = {
      id: ++connSeq,
      state: {},
      send: (msg) => {
        ws.send(JSON.stringify(msg));
      },
      close: () => ws.close(),
    };
    ws.data.conn = conn;
    this.opts.bridge.open(conn);
  }

  private wsMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer) {
    if (ws.data.phone) {
      if (typeof raw === "string") return ws.close();
      return ws.data.phone.onBytes(raw);
    }
    const conn = ws.data.conn;
    if (!conn) return;
    if (raw.length > MAX_FRAME) return ws.close(1009);
    let msg: unknown;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return conn.send({ type: "error", message: "bad JSON" });
    }
    const type = msg && typeof msg === "object" && !Array.isArray(msg) ? (msg as { type?: unknown }).type : undefined;
    if (typeof type !== "string") return conn.send({ type: "error", message: "a message needs a type" });
    if (!WEB_ALLOWED.has(type)) return conn.send({ type: "error", message: "not allowed from the web page", re: type });
    const bad = badFields(msg as Record<string, unknown>);
    if (bad) return conn.send({ type: "error", message: bad, re: type });
    try {
      this.opts.bridge.message(conn, msg as ClientMessage);
    } catch (e) {
      conn.send({ type: "error", message: (e as Error).message, re: type });
    }
  }
}

/** The fields each allowed message needs, with their types. A text for the first wrong one, else null. */
export function badFields(m: Record<string, unknown>): string | null {
  const need: Record<string, string[]> = {
    subscribe: ["agent"],
    unsubscribe: ["agent"],
    input: ["agent", "text"],
    interrupt: ["agent"],
    user_reply: ["re", "text"],
    queue_add: ["project", "title"],
    queue_move: ["id"],
    plan_start: ["topic"],
    history_before: ["agent", "before"],
    worker: ["key"],
    worker_history: ["key"],
  };
  for (const f of need[m.type as string] ?? []) if (typeof m[f] !== "string") return `${f} must be a string`;
  if (m.workspace !== undefined && typeof m.workspace !== "string") return "workspace must be a string";
  if (m.type === "subscribe" && m.tail !== undefined && (typeof m.tail !== "number" || !Number.isInteger(m.tail) || m.tail < 0)) return "tail must be a whole number";
  if (m.type === "input" && m.id !== undefined && typeof m.id !== "string") return "id must be a string";
  if (m.type === "queue_add") {
    if (m.state !== undefined && m.state !== "queued" && m.state !== "next") return 'state must be "queued" or "next"';
    if (m.source !== undefined && (typeof m.source !== "object" || m.source === null || Array.isArray(m.source))) return "source must be an object";
  }
  if (m.type === "queue_move") {
    if (m.state !== undefined && typeof m.state !== "string") return "state must be a string";
    if (m.before !== undefined && typeof m.before !== "string") return "before must be a string";
  }
  if (m.type === "plan_start" && m.file !== undefined && typeof m.file !== "string") return "file must be a string";
  if (m.type === "worker_history" && m.before !== undefined && typeof m.before !== "string") return "before must be a string";
  if ((m.type === "history_before" || m.type === "worker_history") && m.limit !== undefined && (typeof m.limit !== "number" || !Number.isInteger(m.limit) || m.limit < 1)) return "limit must be a whole number above 0";
  if (m.type === "usage") {
    const r = usageRange(m);
    if ("error" in r) return r.error;
  }
  if (m.type === "plan_done" && m.force !== undefined && typeof m.force !== "boolean") return "force must be true or false";
  return null;
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/** Security headers on every response. `host` (already checked) lets the page open its own WebSocket. */
function secure(res: Response, host?: string, tls = false): Response {
  const h = res.headers;
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  // `connect-src 'self'` covers same-origin ws:// in current Chrome and Firefox (CSP 3). Older engines do not: name it.
  const ws = host ? ` ${tls ? "wss" : "ws"}://${host}` : "";
  h.set("Content-Security-Policy", `default-src 'self'; connect-src 'self'${ws}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`);
  return res;
}
