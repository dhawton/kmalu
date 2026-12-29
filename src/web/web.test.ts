import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../check";
import { ConfigError } from "../config";
import { Daemon } from "../daemon/daemon";
import { FakeAgents } from "../daemon/fake-agents";
import type { ClientMessage, DaemonMessage } from "../daemon/protocol";
import type { Conn } from "../daemon/server";
import { makeConfig } from "../testing/config";
import { SESSION_TTL_MS, TOKEN_TTL_MS, WebAuth } from "./auth";
import { webMain } from "./command";
import { statusMain } from "../status";
import { linuxPortFix, listenPlan, lowPortHint, parseListen, webNames } from "./listen";
import { selfSigned } from "./tls";
import { badFields, WEB_ALLOWED, WebServer, type WebBridge } from "./server";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "kweb-")));

const servers: WebServer[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.stop();
  await Promise.all(daemons.splice(0).map((d) => d.stop()));
});

describe("[web] listen", () => {
  test("parses loopback addresses and off", () => {
    expect(parseListen("127.0.0.1:386")).toEqual({ host: "127.0.0.1", port: 386 });
    expect(parseListen("[::1]:0")).toEqual({ host: "::1", port: 0 });
    expect(parseListen("localhost:8080")).toEqual({ host: "localhost", port: 8080 });
    expect(parseListen("off")).toBe("off");
  });

  test("parses LAN addresses and rejects bad values", () => {
    expect(parseListen("0.0.0.0:386")).toEqual({ host: "0.0.0.0", port: 386 });
    expect(parseListen("192.168.1.5:386")).toEqual({ host: "192.168.1.5", port: 386 });
    expect(parseListen("[::]:386")).toEqual({ host: "::", port: 386 });
    expect(parseListen("[fd00:0::a]:386")).toEqual({ host: "fd00::a", port: 386 });
    for (const bad of ["bad.example:80", "[127.0.0.1]:80", "001.1.2.3:80", "2001:db8::1:80"]) {
      expect(parseListen(bad)).toHaveProperty("error");
    }
    expect("error" in (parseListen("127.0.0.1") as object)).toBe(true);
    expect("error" in (parseListen("127.0.0.1:70000") as object)).toBe(true);
  });

  test("is on by default; off and a set port make one plan each", () => {
    const config = makeConfig({ providers: ["openai"], web: {} });
    expect(config.workspace.web.listen).toBeUndefined();
    expect(listenPlan(undefined)).toEqual({ host: "127.0.0.1", ports: [3860, 3861, 3862, 3863, 3864, 3865, 3866, 3867, 3868, 3869], fallback: true });
    expect(listenPlan("off")).toBeNull();
    expect(listenPlan("[::1]:0")).toEqual({ host: "::1", ports: [0], fallback: false });
  });

  test("a LAN address needs an allow list", () => {
    expect(() => makeConfig({ providers: ["openai"], web: { listen: "0.0.0.0:386" } })).toThrow(ConfigError);
    try {
      makeConfig({ providers: ["openai"], web: { listen: "10.0.0.2:386" } });
    } catch (e) {
      expect((e as ConfigError).problems.join("\n")).toContain("web.allow: LAN listening requires");
    }
    expect(() => makeConfig({ providers: ["openai"], web: { listen: "127.0.0.1:386", tls: true } })).toThrow(ConfigError);
  });

  test("the Linux low-port hint, only where it applies", () => {
    const linux = { platform: "linux", uid: 1000, unprivilegedStart: 1024 };
    expect(lowPortHint(386, linux)).toContain(linuxPortFix(386));
    expect(lowPortHint(3860, linux)).toBeNull();
    expect(linuxPortFix(386)).toBe("echo 'net.ipv4.ip_unprivileged_port_start=386' | sudo tee /etc/sysctl.d/90-kmalu.conf && sudo sysctl --system");
    expect(lowPortHint(386, { ...linux, uid: 0 })).toBeNull();
    expect(lowPortHint(386, { ...linux, unprivilegedStart: 386 })).toBeNull();
    expect(lowPortHint(0, linux)).toBeNull();
    expect(lowPortHint(386, { ...linux, platform: "darwin" })).toContain("macOS lets only root open a port below 1024");
    expect(lowPortHint(3860, { ...linux, platform: "darwin" })).toBeNull();
    expect(lowPortHint(386, { ...linux, platform: "win32" })).toBeNull();
  });

  test("kmalu check shows the hint as a note, only for a low port that was set", async () => {
    const dir = tmp();
    const env = { platform: "linux", uid: 1000, unprivilegedStart: 1024 };
    writeFileSync(join(dir, "AGENTS.md"), "hi\n");
    writeFileSync(join(dir, "kmalu.toml"), 'name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n');
    expect((await check(dir, { portEnv: env })).notes).toEqual([]);
    expect((await check(dir, { portEnv: { ...env, platform: "darwin" } })).notes).toEqual([]);
    writeFileSync(join(dir, "kmalu.toml"), 'name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n[web]\nlisten = "127.0.0.1:386"\n');
    const r = await check(dir, { portEnv: env });
    expect(r.ok).toBe(true);
    expect(r.notes.join("\n")).toContain("ip_unprivileged_port_start=386");
    writeFileSync(join(dir, "kmalu.toml"), 'name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n[web]\nlisten = "off"\n');
    expect((await check(dir, { portEnv: { platform: "linux", uid: 1000, unprivilegedStart: 1024 } })).notes).toEqual([]);
  });
});

describe("login and sessions", () => {
  test("a token works once and not after 10 minutes", () => {
    let now = 1_000_000;
    const auth = new WebAuth(join(tmp(), "web-sessions.json"), () => now);
    const t = auth.newToken();
    expect(Buffer.from(t, "base64url")).toHaveLength(32);
    expect(auth.useToken(t)).toBe(true);
    expect(auth.useToken(t)).toBe(false);
    const old = auth.newToken();
    now += TOKEN_TTL_MS + 1;
    expect(auth.useToken(old)).toBe(false);
    expect(auth.useToken("made-up")).toBe(false);
    expect(auth.useToken(null)).toBe(false);
  });

  test("sessions are kept as hashes over a restart and end after 30 days", () => {
    let now = 1_000_000;
    const file = join(tmp(), "web-sessions.json");
    const cookie = new WebAuth(file, () => now).newSession();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(cookie);
    expect(Object.keys(JSON.parse(text).sessions)[0]).toMatch(/^[0-9a-f]{64}$/);

    const again = new WebAuth(file, () => now);
    expect(again.check(cookie)).toBe(true);
    expect(again.check("other")).toBe(false);
    now += SESSION_TTL_MS + 1;
    expect(again.check(cookie)).toBe(false);
    expect(new WebAuth(file, () => now).check(cookie)).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).sessions)).toEqual([]);
  });
});

/** A bridge that records what it gets. */
function fakeBridge() {
  const got: ClientMessage[] = [];
  const conns: Conn[] = [];
  const bridge: WebBridge = {
    open: (c) => {
      conns.push(c);
      c.send({ type: "welcome", v: 1, workspace: "/w", profile: "demo", pid: 1, owner: "Alex" });
    },
    message: (c, m) => {
      got.push(m);
      if (m.type === "status") c.send({ type: "status", agents: [], questions: [] });
    },
    closed: () => {},
  };
  return { bridge, got, conns };
}

function server(opts: { ports?: number[]; fallback?: boolean; assets?: Record<string, { file: string; type: string }>; log?: string[] } = {}) {
  const { bridge, got } = fakeBridge();
  const s = new WebServer({
    plan: { host: "127.0.0.1", ports: opts.ports ?? [0], fallback: opts.fallback ?? false },
    dir: tmp(),
    bridge,
    log: (l) => opts.log?.push(l),
    assets: opts.assets ?? {},
    info: () => ({ workspace: "demo", profile: "demo", owner: "Alex", machine: "box", version: "kmalu test", pid: 1, workspaces: [{ name: "demo", machine: "box", local: true, own: true, dir: "/w", state: "online", online: true, grouped: true }] }),
  });
  const started = s.start();
  servers.push(s);
  return { s, got, started };
}

const base = (s: WebServer) => `http://127.0.0.1:${s.port}`;

async function login(s: WebServer): Promise<string> {
  const res = await fetch(s.loginUrl().replace("localhost", "127.0.0.1"), { redirect: "manual" });
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/");
  const set = res.headers.get("set-cookie")!;
  expect(set.startsWith(`kmalu_session_${s.port}=`)).toBe(true);
  expect(set).toContain("HttpOnly");
  expect(set).toContain("SameSite=Strict");
  expect(set).toContain("Path=/");
  return set.split(";")[0]!;
}

function openWs(s: WebServer, headers: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`, { headers } as unknown as string[]);
  const inbox: DaemonMessage[] = [];
  const waiters: (() => void)[] = [];
  ws.onmessage = (e) => {
    inbox.push(JSON.parse(String(e.data)));
    for (const w of waiters.splice(0)) w();
  };
  const next = async (): Promise<DaemonMessage> => {
    while (!inbox.length) await new Promise<void>((r) => waiters.push(r));
    return inbox.shift()!;
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("websocket error"));
  });
  return { ws, next, opened };
}

/** Always open a new TLS connection, independently of fetch's connection pool. */
function peerFingerprint(port: number) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      resolve(socket.getPeerCertificate().fingerprint256);
      socket.destroy();
    });
    socket.on("error", reject);
  });
}

describe("web server", () => {
  test("LAN requests use TLS, an allowed peer, Host, matching Origin and secure sessions", async () => {
    const logs: string[] = [];
    let address = "";
    let now = Date.now();
    const s = new WebServer({
      dir: tmp(), plan: listenPlan("0.0.0.0:0")!, web: { allow: ["192.168.2.0/24"] },
      bridge: fakeBridge().bridge, log: (l) => logs.push(l), now: () => now,
      clientAddress: (peer) => address || peer,
      info: () => ({ workspace: "demo", profile: "demo", owner: "demo", machine: "box", version: "test", pid: 1, workspaces: [] }),
    });
    servers.push(s);
    expect(s.start()).toBe(true);
    const primary = webNames("0.0.0.0").primary;
    expect(s.url).toBe(`https://${primary}:${s.port}`);
    const origin = `https://127.0.0.1:${s.port}`;
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(origin + path, { redirect: "manual", headers, tls: { rejectUnauthorized: false } });
    expect((await get("/", { Host: `${primary}:${s.port}` })).status).toBe(200);
    expect((await get("/", { Host: "bad.example:" + s.port })).status).toBe(403);
    expect((await get("/", { Host: primary + ":1" })).status).toBe(403);
    expect((await get("/ws", { Origin: origin.replace("https:", "http:") })).status).toBe(403);
    expect((await get("/ws", { Origin: s.url! })).status).toBe(403);
    expect((await get("/ws", { Origin: origin })).status).toBe(401);
    address = "::ffff:192.168.2.1";
    const path = s.loginUrl().slice(s.url!.length);
    const res = await get(path);
    expect(res.status).toBe(303);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain("; Secure");
    const headers = { Cookie: cookie.split(";")[0]!, Origin: origin };
    const info = await get("/api/info", headers);
    expect(info.status).toBe(200);
    expect(info.headers.get("content-security-policy")).toContain(`wss://127.0.0.1:${s.port}`);
    expect((await get("/", headers)).status).toBe(200);
    const socket = new WebSocket(`wss://127.0.0.1:${s.port}/ws`, { headers, tls: { rejectUnauthorized: false } } as unknown as string[]);
    const greeting = await new Promise<string>((resolve, reject) => {
      socket.onmessage = (e) => resolve(JSON.parse(String(e.data)).type);
      socket.onerror = () => reject(new Error("secure WebSocket failed"));
    });
    expect(greeting).toBe("welcome");
    socket.close();
    address = "192.168.3.1";
    const refused = await get("/", { ...headers, "X-Forwarded-For": "127.0.0.1" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("");
    expect((await get("/ws", { ...headers, Connection: "Upgrade", Upgrade: "websocket" })).status).toBe(403);
    expect(logs.filter((l) => l.includes(address))).toHaveLength(1);
    address = "192.168.2.1";
    for (let i = 0; i < 10; i++) expect((await get(path)).status).toBe(403);
    address = "::ffff:c0a8:201";
    const next = s.loginUrl().slice(s.url!.length);
    expect((await get(next)).status).toBe(429);
    address = "192.168.2.2";
    expect((await get(path)).status).toBe(403);
    address = "192.168.2.1";
    now += 60_000;
    expect((await get(next)).status).toBe(303);
  });

  for (const fail of [false, true]) {
    test(`ACME keeps the signed-in session and port when ${fail ? "restoring the previous listener" : "switching certificates"}`, async () => {
      const dir = tmp();
      const order = Promise.withResolvers<void>();
      const switched = Promise.withResolvers<string>();
      const s = new WebServer({
        dir, plan: listenPlan("0.0.0.0:0")!, bridge: fakeBridge().bridge,
        web: { allow: ["10.0.0.5"], acme: { names: ["demo.example.com"], provider: "exec", hook: process.execPath } },
        issue: async ({ key, config }) => {
          await order.promise;
          return selfSigned(key, config.names, Date.now());
        },
        log: (line) => {
          if (line.includes("new ACME certificate")) switched.resolve(line);
        },
        info: () => ({ workspace: "demo", profile: "demo", owner: "demo", machine: "box", version: "test", pid: 1, workspaces: [] }),
      });
      servers.push(s);
      expect(s.start()).toBe(true);
      const port = s.port!;
      const url = s.url!;
      const original = await peerFingerprint(port);
      expect(s.certificate).toMatchObject({ source: "self-signed", fingerprint: original });
      const base = `https://127.0.0.1:${port}`;
      const tls = { rejectUnauthorized: false };
      const login = await fetch(base + s.loginUrl().slice(url.length), { tls, redirect: "manual" });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const fault = fail ? spyOn(Bun, "serve").mockImplementationOnce(() => { throw new Error("test bind failure"); }) : undefined;
      try {
        order.resolve();
        const line = await switched.promise;
        const saved = new X509Certificate(readFileSync(join(dir, "acme", "cert.pem"))).fingerprint256;
        expect(saved).not.toBe(original);
        expect(s.url).toBe(url);
        expect(s.port).toBe(port);
        const actual = await peerFingerprint(port);
        expect(actual).toBe(fail ? original : saved);
        expect(s.certificate).toMatchObject({ source: fail ? "self-signed" : "acme", fingerprint: actual });
        if (fail) {
          expect(line).toContain("Restored the previous certificate");
          expect(s.certificate?.error).toContain("test bind failure");
        } else {
          expect(line).toContain("serving the new ACME certificate");
          expect(s.certificate?.error).toBeUndefined();
        }
        const res = await fetch(base + "/api/info", { tls, headers: { Cookie: cookie } });
        expect(res.status).toBe(200);
      } finally {
        fault?.mockRestore();
      }
    });
  }

  test("a failed ACME setup keeps TLS and reports the error, and invalid own PEM files disable the listener", async () => {
    const dir = tmp();
    const logs: string[] = [];
    const opts = {
      dir, plan: listenPlan("0.0.0.0:0")!, bridge: fakeBridge().bridge, log: (l: string) => logs.push(l),
      info: () => ({ workspace: "demo", profile: "demo", owner: "demo", machine: "box", version: "test", pid: 1, workspaces: [] }),
    };
    const allow = ["10.0.0.5"];
    const s = new WebServer({ ...opts, web: { allow, acme: { provider: "exec", hook: join(dir, "missing"), names: ["*.lan.example.com"] } } });
    servers.push(s);
    expect(s.start()).toBe(true);
    expect(s.loginUrl()).toStartWith(`https://kmalu.lan.example.com:${s.port}/login?`);
    expect(s.wildcard).toBe("*.lan.example.com");
    expect(s.certificate?.source).toBe("self-signed");
    expect(s.certificate?.error).toContain("DNS hook");
    expect(logs.join(" ")).toContain("using a self-signed certificate");
    const get = (name: string) => fetch(`https://127.0.0.1:${s.port}/`, {
      headers: { Host: name + ":" + s.port }, tls: { rejectUnauthorized: false },
    });
    expect((await get("demo.lan.example.com")).status).toBe(200);
    expect((await get("more.demo.lan.example.com")).status).toBe(403);
    const broken = new WebServer({ ...opts, web: { allow, tls_cert: join(dir, "missing"), tls_key: join(dir, "missing-key") } });
    servers.push(broken);
    expect(broken.start()).toBe(false);
    expect(broken.url).toBeUndefined();
  });

  test("the login link sets a session; a used link gets 403", async () => {
    const { s } = server();
    expect(s.url).toBe(`http://localhost:${s.port}`);
    const url = s.loginUrl().replace("localhost", "127.0.0.1");
    expect((await fetch(url, { redirect: "manual" })).status).toBe(303);
    const used = await fetch(url, { redirect: "manual" });
    expect(used.status).toBe(403);
    expect(await used.text()).toContain("This login link is used or old");
  });

  test("/api/info needs the session", async () => {
    const { s } = server();
    const anon = await fetch(`${base(s)}/api/info`);
    expect(anon.status).toBe(401);
    expect(await anon.json()).toEqual({ error: "login" });
    const cookie = await login(s);
    const res = await fetch(`${base(s)}/api/info`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ workspace: "demo", workspaces: [{ name: "demo", local: true }] });
  });

  test("checks Host and Origin, and sets the security headers", async () => {
    const { s } = server();
    const port = s.port!;
    expect((await fetch(`${base(s)}/`, { headers: { Host: `evil.example:${port}` } })).status).toBe(403);
    expect((await fetch(`${base(s)}/`, { headers: { Host: "localhost:1" } })).status).toBe(403);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
      expect((await fetch(`${base(s)}/`, { headers: { Host: host } })).status).toBe(200);
    }
    // Not GET/HEAD: the Origin must be the request's own.
    expect((await fetch(`${base(s)}/api/info`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${base(s)}/api/info`, { method: "POST", headers: { Origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${base(s)}/api/info`, { method: "POST", headers: { Origin: base(s) } })).status).toBe(401);

    const res = await fetch(`${base(s)}/`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      `default-src 'self'; connect-src 'self' ws://127.0.0.1:${port}; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`,
    );
  });

  test("the WebSocket needs the session and the Origin", async () => {
    const { s } = server();
    const cookie = await login(s);
    const upgrade = (headers: Record<string, string>) =>
      fetch(`${base(s)}/ws`, { headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } });
    expect((await upgrade({ Origin: base(s) })).status).toBe(401);
    expect((await upgrade({ Cookie: cookie })).status).toBe(403);
    expect((await upgrade({ Cookie: cookie, Origin: "http://evil.example" })).status).toBe(403);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    expect((await next()).type).toBe("welcome");
    ws.close();
  });

  test("blocked message types get an error and are not passed on", async () => {
    const { s, got } = server();
    const cookie = await login(s);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    expect((await next()).type).toBe("welcome");
    for (const type of ["hello", "shutdown", "restart", "grant", "tools_list", "web_login"]) {
      ws.send(JSON.stringify({ type, v: 1, client: "cli" }));
      expect(await next()).toEqual({ type: "error", message: "not allowed from the web page", re: type });
    }
    ws.send("not json");
    expect(await next()).toMatchObject({ type: "error", message: "bad JSON" });
    ws.send(JSON.stringify({ type: "input", agent: "orch", text: 5 }));
    expect(await next()).toMatchObject({ type: "error", re: "input" });
    ws.send(JSON.stringify({ type: "status" }));
    expect((await next()).type).toBe("status");
    expect(got.map((m) => m.type)).toEqual(["status"]);
    ws.close();
  });

  test("worker history and the 24-hour usage are passed on; bad fields are refused here", () => {
    for (const type of ["workers", "worker", "worker_history", "limits", "burn", "machine"]) expect(WEB_ALLOWED.has(type)).toBe(true);
    for (const m of [{ type: "limits" }, { type: "burn" }, { type: "machine" }, { type: "workers" }, { type: "worker", key: "a" }, { type: "worker_history", key: "a", before: "x", limit: 5 }, { type: "usage", hours: 24 }])
      expect(badFields(m)).toBeNull();
    for (const m of [{ type: "worker" }, { type: "worker", key: 5 }, { type: "worker_history" }, { type: "worker_history", key: "a", limit: 0 },
      { type: "worker_history", key: "a", limit: 1.5 }, { type: "worker_history", key: "a", before: 5 }, { type: "usage", hours: 12 }, { type: "usage", hours: 24, days: 7 }])
      expect(badFields(m)).not.toBeNull();
  });

  test("intake_refresh is passed on", async () => {
    const { s, got } = server();
    const cookie = await login(s);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    await next();
    ws.send(JSON.stringify({ type: "intake_refresh" }));
    ws.send(JSON.stringify({ type: "status" }));
    expect((await next()).type).toBe("status");
    expect(got.map((m) => m.type)).toEqual(["intake_refresh", "status"]);
    ws.close();
  });

  test("the page may send queue_add and queue_move; bad fields are refused here", async () => {
    expect(WEB_ALLOWED.has("queue_add")).toBe(true);
    expect(WEB_ALLOWED.has("queue_move")).toBe(true);
    const { s, got } = server();
    const cookie = await login(s);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    expect((await next()).type).toBe("welcome");
    const bad: [Record<string, unknown>, string][] = [
      [{ type: "queue_add", title: "x" }, "project must be a string"],
      [{ type: "queue_add", project: "", title: 3 }, "title must be a string"],
      [{ type: "queue_add", project: "", title: "x", state: "working" }, 'state must be "queued" or "next"'],
      [{ type: "queue_add", project: "", title: "x", source: "issue" }, "source must be an object"],
      [{ type: "queue_move" }, "id must be a string"],
      [{ type: "queue_move", id: "q1", before: 2 }, "before must be a string"],
      [{ type: "queue_move", id: "q1", state: 1 }, "state must be a string"],
    ];
    for (const [m, message] of bad) {
      ws.send(JSON.stringify(m));
      expect(await next()).toEqual({ type: "error", message, re: m.type as string });
    }
    const add = { type: "queue_add", project: "demo", title: "Fix login", source: { kind: "issue", url: "https://github.com/acme/app/issues/3" }, state: "next" };
    const move = { type: "queue_move", id: "q1", state: "queued", before: "q2" };
    ws.send(JSON.stringify(add));
    ws.send(JSON.stringify(move));
    ws.send(JSON.stringify({ type: "status" }));
    expect((await next()).type).toBe("status");
    expect(got).toEqual([add, move, { type: "status" }] as ClientMessage[]);
    ws.close();
  });

  test("the page may send plan_start and plan_done; bad fields are refused here", async () => {
    expect(WEB_ALLOWED.has("plan_start")).toBe(true);
    expect(WEB_ALLOWED.has("plan_done")).toBe(true);
    const { s, got } = server();
    const cookie = await login(s);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    expect((await next()).type).toBe("welcome");
    const bad: [Record<string, unknown>, string][] = [
      [{ type: "plan_start" }, "topic must be a string"],
      [{ type: "plan_start", topic: 3 }, "topic must be a string"],
      [{ type: "plan_start", topic: "Login", file: 1 }, "file must be a string"],
      [{ type: "plan_done", force: "yes" }, "force must be true or false"],
    ];
    for (const [m, message] of bad) {
      ws.send(JSON.stringify(m));
      expect(await next()).toEqual({ type: "error", message, re: m.type as string });
    }
    const start = { type: "plan_start", topic: "Login", file: "plans/login.md" };
    const done = { type: "plan_done", force: true };
    ws.send(JSON.stringify(start));
    ws.send(JSON.stringify({ type: "plan_done" }));
    ws.send(JSON.stringify(done));
    ws.send(JSON.stringify({ type: "status" }));
    expect((await next()).type).toBe("status");
    expect(got).toEqual([start, { type: "plan_done" }, done, { type: "status" }] as ClientMessage[]);
    ws.close();
  });

  test("a frame over 1 MiB closes the WebSocket", async () => {
    const { s, got } = server();
    const cookie = await login(s);
    const { ws, next, opened } = openWs(s, { Cookie: cookie, Origin: base(s) });
    await opened;
    await next();
    const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
    ws.send(JSON.stringify({ type: "input", agent: "orch", text: "x".repeat(1024 * 1024 + 10) }));
    expect(await closed).toBe(1009);
    expect(got).toEqual([]);
  });

  test("the fallback page when the page is not built", async () => {
    const { s } = server();
    for (const path of ["/", "/index.html", "/some/route"]) {
      const res = await fetch(`${base(s)}${path}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("The kmalu page is not built. Run <code>bun run build:web</code>.");
    }
  });

  test("serves built assets with an SPA fallback and cache headers", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "index.html"), "<p>app</p>");
    writeFileSync(join(dir, "app.js"), "console.log(1)");
    const { s } = server({
      assets: {
        "/index.html": { file: join(dir, "index.html"), type: "text/html; charset=utf-8" },
        "/assets/index-abc.js": { file: join(dir, "app.js"), type: "text/javascript" },
      },
    });
    const index = await fetch(`${base(s)}/`);
    expect(await index.text()).toBe("<p>app</p>");
    expect(index.headers.get("cache-control")).toBe("no-store");
    const js = await fetch(`${base(s)}/assets/index-abc.js`);
    expect(js.headers.get("content-type")).toBe("text/javascript");
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect(await (await fetch(`${base(s)}/agents/w1`)).text()).toBe("<p>app</p>");
    // A missing build file is a 404, not the page.
    const missing = await fetch(`${base(s)}/assets/index-old.js`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("<p>app</p>");
  });

  test("a missing /assets/* file is a 404 also when the page is not built", async () => {
    const { s } = server();
    expect((await fetch(`${base(s)}/assets/index-abc.js`)).status).toBe(404);
    expect((await fetch(`${base(s)}/agents`)).status).toBe(200);
  });

  test("two pages on two ports keep their sessions apart (the cookie is named per port)", async () => {
    const a = server().s;
    const b = server().s;
    const ca = await login(a);
    const cb = await login(b);
    expect(ca.split("=")[0]).toBe(`kmalu_session_${a.port}`);
    expect(cb.split("=")[0]).toBe(`kmalu_session_${b.port}`);
    // A browser sends both cookies to both ports: each page reads its own.
    const both = `${ca}; ${cb}`;
    expect((await fetch(`${base(a)}/api/info`, { headers: { Cookie: both } })).status).toBe(200);
    expect((await fetch(`${base(b)}/api/info`, { headers: { Cookie: both } })).status).toBe(200);
    // One page's cookie does not open the other.
    expect((await fetch(`${base(b)}/api/info`, { headers: { Cookie: ca } })).status).toBe(401);
    // The old shared name is not read.
    expect((await fetch(`${base(a)}/api/info`, { headers: { Cookie: `kmalu_session=${ca.split("=")[1]}` } })).status).toBe(401);
  });

  test("the default listen moves on from a port in use; a set port does not", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    try {
      const { s, started } = server({ ports: [taken.port!, 0], fallback: true });
      expect(started).toBe(true);
      expect(s.port).not.toBe(taken.port);

      const log: string[] = [];
      const fixed = server({ ports: [taken.port!], log });
      expect(fixed.started).toBe(false);
      expect(fixed.s.url).toBeUndefined();
      expect(log.join("\n")).toContain(`port ${taken.port} on 127.0.0.1 is in use. Running without the web page`);
    } finally {
      taken.stop(true);
    }
  });
});

describe("web page in the daemon", () => {
  async function daemon(listen: string, allow?: string[]) {
    const dir = tmp();
    writeFileSync(join(dir, "AGENTS.md"), "You are the orchestrator.\n");
    const config = makeConfig({ owner_name: "Alex", providers: ["openai", "anthropic"], web: { listen, allow } }, dir);
    const d = new Daemon({ config, backend: new FakeAgents({}).factory, herd: null, healthAtStart: false, healthIntervalMs: 0, retryFailedMs: 0, env: {}, platform: "linux", cgroup: "" });
    await d.start();
    daemons.push(d);
    return { d, dir };
  }

  test("the browser gets what kmalu view gets, and kmalu web prints the link", async () => {
    const { d, dir } = await daemon("127.0.0.1:0");
    const web = d.web!;
    const out: string[] = [];
    const err: string[] = [];
    expect(await webMain([dir, "--no-open"], (l) => out.push(l), (l) => err.push(l))).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toMatch(new RegExp(`^http://localhost:${web.port}/login\\?token=[A-Za-z0-9_-]{43}$`));

    const res = await fetch(out[0]!.replace("localhost", "127.0.0.1"), { redirect: "manual" });
    expect(res.status).toBe(303);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const origin = `http://127.0.0.1:${web.port}`;
    const info = await (await fetch(`${origin}/api/info`, { headers: { Cookie: cookie } })).json();
    expect(info).toMatchObject({ workspace: "test", profile: "test", owner: "Alex", pid: process.pid });

    const { ws, next, opened } = openWs(web, { Cookie: cookie, Origin: origin });
    await opened;
    expect(await next()).toMatchObject({ type: "welcome", profile: "test", owner: "Alex" });
    ws.send(JSON.stringify({ type: "status" }));
    const status = await next();
    expect(status).toMatchObject({ type: "status", web: web.url });
    expect((status as { agents: { id: string }[] }).agents.map((a) => a.id)).toContain("orch");
    ws.send(JSON.stringify({ type: "subscribe", agent: "orchestrator" }));
    expect(await next()).toMatchObject({ type: "history", agent: "orch" });
    ws.send(JSON.stringify({ type: "input", agent: "orchestrator", text: "/version" }));
    expect(await next()).toMatchObject({
      type: "event", agent: "orch", event: { type: "warning", message: (info as { version: string }).version },
    });
    expect(d.runners.get("orch")!.store.read()).toEqual([]);
    ws.send(JSON.stringify({ type: "shutdown" }));
    expect(await next()).toMatchObject({ type: "error", re: "shutdown" });
    const closed = new Promise<void>((r) => (ws.onclose = () => r()));
    ws.close();
    await closed;
    // The daemon still runs: shutdown was not passed on.
    expect(d.web?.url).toBe(web.url);
  });

  test("signed-in owner chat can dispatch /restart while the raw restart message remains CLI-only", async () => {
    const { d, dir } = await daemon("127.0.0.1:0");
    writeFileSync(join(dir, "kmalu.toml"), 'name="test"\nprompt="AGENTS.md"\nproviders=["openai","anthropic"]\n[web]\nlisten="127.0.0.1:0"\n');
    let launches = 0;
    d.opts.launch = () => { launches++; };
    const web = d.web!;
    const { ws, next, opened } = openWs(web, { Cookie: await login(web), Origin: base(web) });
    await opened;
    expect(await next()).toMatchObject({ type: "welcome" });
    ws.send(JSON.stringify({ type: "restart" }));
    expect(await next()).toMatchObject({ type: "error", re: "restart" });
    expect(launches).toBe(0);
    ws.send(JSON.stringify({ type: "input", agent: "orch", text: "/restart" }));
    expect(await next()).toMatchObject({ type: "event", event: { type: "warning", message: expect.stringContaining("Restarting") } });
    expect(launches).toBe(1);
    expect(d.restartApproved).toBe(false);
    await d.stopped;
  });

  test("web, status and check show the LAN certificate fingerprint", async () => {
    const { d, dir } = await daemon("0.0.0.0:0", ["10.0.0.5"]);
    const cert = d.web!.certificate!;
    writeFileSync(join(dir, "kmalu.toml"), 'name = "demo"\nprompt = "AGENTS.md"\nproviders = ["openai", "anthropic"]\n[web]\nlisten = "0.0.0.0:0"\nallow = ["10.0.0.5"]\n');
    const out: string[] = [];
    expect(await webMain([dir, "--no-open"], (l) => out.push(l), () => {})).toBe(0);
    expect(out[0]).toStartWith(d.web!.url + "/login?token=");
    expect(out.join("\n")).toContain(cert.fingerprint);
    expect(out.join("\n")).toContain("Other addresses:");
    const lines: string[] = [];
    expect(await statusMain([dir], (l) => lines.push(l))).toBe(0);
    expect(lines.join("\n")).toContain(cert.fingerprint);
    const env = { platform: "linux", uid: 1000, unprivilegedStart: 1024 };
    const notes = (await check(dir, { portEnv: env })).notes.join("\n");
    for (const part of [cert.fingerprint, "self-signed", "10.0.0.5", "ufw", "days left"]) expect(notes).toContain(part);
  });

  test("web off: no server, and kmalu web says so", async () => {
    const { d, dir } = await daemon("off");
    expect(d.web).toBeUndefined();
    const err: string[] = [];
    expect(await webMain([dir, "--no-open"], () => {}, (l) => err.push(l))).toBe(1);
    expect(err.join("\n")).toContain("the web page is off");
  });
});
