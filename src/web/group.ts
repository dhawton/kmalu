// Grouped web pages: two or more workspaces of one machine on one page, when each side lists the other in
// `[web] group`. The serving daemon connects to each other workspace's unix socket as a `view` client and tags every
// message with the workspace it belongs to. Nothing is copied between workspaces. See docs/web.md, "Grouped pages".
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { expandPath, type Config } from "../config";
import { PROTOCOL_VERSION, SOCKET_NAME, type ClientMessage, type DaemonMessage, type ForWorkspace, type GroupMember } from "../daemon/protocol";
import { connect, type Client, type Conn } from "../daemon/server";
import type { WebBridge } from "./server";

/** How often a peer that is down or not grouped is tried again, while a page is open. */
export const GROUP_RETRY_MS = 10_000;
/** How long a peer may take to answer `hello`. */
const WELCOME_TIMEOUT_MS = 5_000;

/** The real path of a folder, or the plain absolute path when it does not exist (yet). */
export function realDir(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** The real paths of the folders in `[web] group`, without this workspace and without repeats. */
export function groupDirs(config: Config): string[] {
  const own = realDir(config.dir);
  const dirs = config.workspace.web.group.map((p) => realDir(expandPath(p, config.dir)));
  return [...new Set(dirs)].filter((d) => d !== own);
}

/** Why this daemon refuses the grouped page of workspace folder `asker`, or null when its `[web] group` lists it. */
export function groupRefusal(config: Config, asker: string): string | null {
  if (groupDirs(config).includes(realDir(asker))) return null;
  return `${config.workspace.name} does not list ${asker} in [web] group`;
}

/** The label of a workspace folder: `name` from its kmalu.toml, else the folder name. */
function workspaceName(dir: string): string {
  try {
    const name = (Bun.TOML.parse(readFileSync(join(dir, "kmalu.toml"), "utf8")) as { name?: unknown }).name;
    if (typeof name === "string" && name) return name;
  } catch {
    // no readable kmalu.toml: the folder name
  }
  return basename(dir);
}

export interface GroupOptions {
  /** The serving workspace. */
  own: { name: string; dir: string; machine: string };
  /** The other workspace folders (real paths), from `groupDirs`. */
  peers: string[];
  /** The serving daemon's own handler. */
  bridge: WebBridge;
  retryMs?: number;
  /** Opens a peer's unix socket. Tests pass their own. */
  connect?: (path: string) => Promise<Client>;
}

type Member = GroupMember;

/** The web bridge of a page: the own daemon plus one `view` connection per peer and browser. */
export class GroupBridge implements WebBridge {
  private readonly peers: Member[];
  private readonly links = new Map<Conn, { own: Conn; peers: Map<string, PeerLink> }>();

  constructor(private opts: GroupOptions) {
    const taken = new Set([opts.own.name]);
    this.peers = opts.peers.map((dir) => {
      let name = workspaceName(dir);
      if (taken.has(name)) name = `${name} (${basename(dir)})`;
      for (let i = 2; taken.has(name); i++) name = `${workspaceName(dir)} ${i}`;
      taken.add(name);
      return { name, machine: opts.own.machine, local: true, dir, state: "connecting", online: false, grouped: false, reason: "not checked yet" };
    });
  }

  /** Every workspace of the page, the own one first. Peer states are the last ones seen. */
  members(): GroupMember[] {
    const { name, dir, machine } = this.opts.own;
    return [{ name, machine, local: true, own: true, dir, state: "online", online: true, grouped: true }, ...this.peers.map((p) => ({ ...p }))];
  }

  open(conn: Conn): void {
    const ownName = this.opts.own.name;
    const own: Conn = {
      id: conn.id,
      state: {},
      send: (msg) => conn.send({ ...msg, workspace: ownName } as DaemonMessage),
      close: () => conn.close(),
    };
    const peers = new Map<string, PeerLink>();
    this.links.set(conn, { own, peers });
    this.opts.bridge.open(own);
    for (const member of this.peers) {
      const link = new PeerLink(member, conn, this.opts);
      peers.set(member.name, link);
      link.start();
    }
  }

  message(conn: Conn, msg: ClientMessage): void {
    const link = this.links.get(conn);
    if (!link) return;
    const { workspace, ...rest } = msg as ForWorkspace<ClientMessage>;
    const plain = rest as ClientMessage;
    if (workspace === undefined || workspace === this.opts.own.name) return this.opts.bridge.message(link.own, plain);
    const peer = link.peers.get(workspace);
    if (!peer) return conn.send({ type: "error", message: `unknown workspace ${workspace}`, re: msg.type });
    if (!peer.send(plain)) conn.send({ type: "error", message: `${workspace} is ${peer.member.state === "online" ? "not ready" : peer.member.state.replace("_", " ")}`, re: msg.type });
  }

  closed(conn: Conn): void {
    const link = this.links.get(conn);
    if (!link) return;
    this.links.delete(conn);
    this.opts.bridge.closed(link.own);
    for (const p of link.peers.values()) p.stop();
  }
}

/** One browser's connection to one peer daemon. Tries again every `retryMs` while it is not online. */
class PeerLink {
  private client?: Client;
  private ready = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;

  /** This browser's view of the peer. `shared` is the last state any browser saw (for `/api/info`). */
  readonly member: Member;

  constructor(private shared: Member, private browser: Conn, private opts: GroupOptions) {
    this.member = { ...shared, state: "connecting", online: false, grouped: false, reason: "not checked yet" };
  }

  start() {
    void this.attempt();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.client?.close();
    this.client = undefined;
  }

  /** Passes a browser message on. False when the peer is not online. */
  send(msg: ClientMessage): boolean {
    if (!this.ready || !this.client) return false;
    this.client.send(msg);
    return true;
  }

  private set(state: Member["state"], reason?: string) {
    const m = this.member;
    if (m.state === state && m.reason === reason) return;
    Object.assign(m, { state, online: state === "online", grouped: state === "online", reason });
    if (reason === undefined) delete m.reason;
    Object.assign(this.shared, m);
    if (reason === undefined) delete this.shared.reason;
    if (!this.stopped) this.browser.send({ type: "peer", peer: { ...m }, workspace: m.name } as DaemonMessage);
  }

  private later() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.attempt(), this.opts.retryMs ?? GROUP_RETRY_MS);
  }

  private async attempt() {
    if (this.stopped) return;
    const { name, dir } = this.member;
    let client: Client;
    try {
      client = await (this.opts.connect ?? connect)(join(dir, ".kmalu", SOCKET_NAME));
    } catch {
      this.set("offline", `no kmalu daemon runs for ${dir}`);
      return this.later();
    }
    if (this.stopped) return client.close();
    this.client = client;
    const own = this.opts.own.dir;
    const timer = setTimeout(() => {
      this.set("offline", `${name} did not answer`);
      client.close();
    }, WELCOME_TIMEOUT_MS);
    client.on((m) => {
      if (this.ready) return this.browser.send({ ...m, workspace: name } as DaemonMessage);
      if (m.type === "error") {
        clearTimeout(timer);
        this.set("not_grouped", m.message);
        return client.close();
      }
      if (m.type !== "welcome") return;
      clearTimeout(timer);
      if (!Array.isArray(m.group)) {
        this.set("not_grouped", `the kmalu of ${name} is too old for grouped pages. Update it`);
        return client.close();
      }
      if (!m.group.includes(own)) {
        this.set("not_grouped", `${name} does not list ${own} in [web] group`);
        return client.close();
      }
      this.ready = true;
      this.set("online");
      this.browser.send({ ...m, workspace: name } as DaemonMessage);
    });
    void client.closed.then(() => {
      clearTimeout(timer);
      if (this.client === client) this.client = undefined;
      const was = this.ready;
      this.ready = false;
      if (was || this.member.state === "connecting") this.set("offline", was ? `the daemon of ${name} stopped` : `${name} closed the connection`);
      this.later();
    });
    client.send({ type: "hello", v: PROTOCOL_VERSION, client: "view", group: own });
  }
}
