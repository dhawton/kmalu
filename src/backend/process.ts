import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { grantName, TASK_ID } from "../grants/policy";
import type { Backend, BackendEvent, Health, ModelSpec, SessionOptions } from "./types";

export type Failure = Extract<BackendEvent, { type: "error" }>;

/**
 * Extra access for a worker, plus the orchestrator's `fullAccess` flag. Not part of the Backend contract: the daemon passes it to the adapter's
 * constructor. `writable`: absolute folders outside the worktree the worker may write, e.g. the repo's git common dir
 * (a worktree's `.git` points into `<repo>/.git/worktrees/<id>`, so `git commit` needs it). Workers also get network
 * for `git push`.
 */
export interface WorkerAccess {
  writable?: string[];
  /** Task-specific build cache, provisioned only when a writable backend starts fenced. */
  goCache?: { root: string; instance: string; controls: readonly string[] };
  /** Explicit task admin grant. Workspace sandbox=off alone does not lift OpenCode's fence. */
  admin?: boolean;
  sockets?: string[];
  /** "fenced" (default): the CLI's OS sandbox limits writes. "off": no OS sandbox (Claude). */
  sandbox?: "fenced" | "off";
  /** More hosts a fenced Claude worker may reach. */
  hosts?: string[];
  /**
   * A read-only task: the worker may write no project folder, whatever `sandbox` and `writable` say. Claude loses its
   * edit tools and always runs in its OS sandbox; Codex uses its read-only sandbox; OpenCode loses its edit tools and
   * its sandbox grants no project folder.
   */
  readOnly?: boolean;
  /**
   * The orchestrator runs with the native capabilities of an ordinary interactive CLI session ([orchestrator]
   * access = "full"): no tool allowlist and no sandbox. Only the orchestrator role reads it; kmalu's MCP tools stay.
   */
  fullAccess?: boolean;
  /** With fullAccess: keep the owner's own MCP servers and connectors (mail and the like) next to kmalu's tools. */
  connectors?: boolean;
}

/**
 * Hosts a fenced Claude worker may reach: git hosts and the common package registries. Claude's sandbox has no
 * documented "any host" setting; a host not on the list is denied in `claude -p`. `[workers] hosts` adds more.
 */
export const WORKER_HOSTS = [
  "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com",
  "registry.npmjs.org", "registry.yarnpkg.com", "bun.sh",
  "pypi.org", "files.pythonhosted.org",
  "proxy.golang.org", "sum.golang.org",
  "crates.io", "index.crates.io", "static.crates.io",
  "rubygems.org", "packagist.org", "repo.packagist.org",
  "api.nuget.org", "repo.maven.apache.org", "plugins.gradle.org", "services.gradle.org", "pub.dev",
];
export const crash = (): Failure => ({ type: "error", reason: "crash", message: "Backend process or protocol failed" });
export const output = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value ?? "");

const keyNames = {
  openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY", "opencode-go": "OPENCODE_API_KEY",
};

export function childEnv(spec: ModelSpec, extra?: SessionOptions["env"]) {
  const env = { ...process.env, ...extra };
  const auth = spec.auth;
  const key = auth.kind === "api_key" && env[auth.env];
  if (auth.kind === "api_key") delete env[auth.env];
  for (const name of [...Object.values(keyNames), "CODEX_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[name];
  if (auth.kind === "api_key") {
    if (!key) throw Error("Missing backend API key");
    env[keyNames[spec.provider]] = key;
  }
  return env;
}

export function servers(opts: SessionOptions) {
  return Object.fromEntries(opts.mcpServers.map(({ name, command: [command, ...args], env }) => {
    if (!command || !/^[\w-]+$/.test(name)) throw Error("Invalid MCP server");
    return [name, { command, args, env }];
  }));
}

export class RpcError extends Error {
  constructor(readonly frame: any) { super("Backend RPC failed"); }
}

type Pending = { resolve(value: any): void; reject(error: Error): void };
function spawn(cmd: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
}

// Keep draining stdout even when the caller pauses to interrupt or process a tool result.
export class Wire {
  private proc: ReturnType<typeof spawn>;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  closed = false;
  onFrame: (frame: any) => void = () => {};
  onClose = () => {};

  constructor(cmd: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.proc = spawn(cmd, cwd, env);
    void this.read();
  }

  private async read() {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of this.proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          const pending = !frame.method && this.pending.get(frame.id);
          if (!pending) this.onFrame(frame);
          else {
            this.pending.delete(frame.id);
            if (frame.error) pending.reject(new RpcError(frame.error));
            else pending.resolve(frame.result);
          }
        }
      }
    } catch {
      this.proc.kill();
    } finally {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(Error("Backend closed"));
      this.pending.clear();
      this.onClose();
    }
  }

  write(frame: object) {
    this.proc.stdin.write(JSON.stringify(frame) + "\n");
    void Promise.resolve(this.proc.stdin.flush()).catch(() => this.proc.kill());
  }

  call(method: string, params: object): Promise<any> {
    if (this.closed) return Promise.reject(Error("Backend closed"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async stop() {
    const timer = setTimeout(() => this.proc.kill(9), 3000);
    try {
      void Promise.resolve(this.proc.stdin.end()).catch(() => {});
      await this.proc.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

export abstract class CliBackend implements Backend {
  protected wire!: Wire;
  protected sessionId = "";
  protected opts!: SessionOptions;
  private stream?: ReadableStreamDefaultController<BackendEvent>;
  private temp?: string;
  private goWarning?: string;
  protected get active() { return !!this.stream; }

  constructor(readonly spec: ModelSpec) {}
  protected abstract open(opts: SessionOptions): Promise<string>;
  protected abstract prompt(input: string): Promise<void>;
  abstract interrupt(): Promise<void>;
  abstract health(): Promise<Health>;

  protected workerGo(env: NodeJS.ProcessEnv, config: WorkerAccess["goCache"]) {
    if (!config) return;
    try {
      const cache = goBuildCache(config);
      const temp = this.privateTemp(env, true);
      env.GOCACHE = cache;
      return { cache, temp };
    } catch (error) {
      // Optional workspace setup must never put a healthy model on cooldown or trigger a backend switch.
      this.goWarning = `kmalu: Go support disabled for this worker: ${(error as Error).message}`;
    }
  }

  protected privateTemp(env: NodeJS.ProcessEnv, go = false) {
    if (this.temp) throw Error("Worker already has a temporary directory");
    // macOS's per-user tmpdir leaves little room for Go's t.TempDir() and an AF_UNIX name.
    this.temp = mkdtempSync(join(go ? "/tmp" : tmpdir(), "kmalu-"));
    env.TMPDIR = env.TMP = env.TEMP = this.temp;
    // Go honors a host GOTMPDIR (including one in GOENV) ahead of TMPDIR.
    if (go) env.GOTMPDIR = this.temp;
    return this.temp;
  }

  async start(opts: SessionOptions) {
    this.opts = opts;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(Error("Backend startup timed out")), 30000);
    try {
      const sessionId = await Promise.race([this.open(opts), timeout.promise]);
      if (!sessionId || (opts.resumeId && sessionId !== opts.resumeId) || this.wire.closed)
        throw Error("Invalid backend session");
      this.sessionId = sessionId;
      this.wire.onClose = () => this.emit(crash());
      return { sessionId };
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  protected emit(event: BackendEvent) {
    if (!this.stream) return;
    this.stream.enqueue(event);
    if (event.type === "turn_end" || (event.type === "error" && !event.willRetry)) {
      this.stream.close();
      this.stream = undefined;
    }
  }

  send(input: string): AsyncIterable<BackendEvent> {
    return new ReadableStream<BackendEvent>({
      start: controller => {
        if (this.active || !this.wire || this.wire.closed || !this.sessionId) {
          controller.enqueue(crash());
          controller.close();
          return;
        }
        this.stream = controller;
        if (this.goWarning) {
          this.emit({ type: "warning", message: this.goWarning });
          this.goWarning = undefined;
        }
        void this.prompt(input).catch(() => {
          if (controller === this.stream) this.emit(crash());
        });
      },
      cancel: () => { this.stream = undefined; return this.stop(); },
    });
  }

  async stop() {
    this.sessionId = "";
    this.goWarning = undefined;
    try {
      await this.wire?.stop();
      this.emit(crash());
    } finally {
      if (this.temp) rmSync(this.temp, { recursive: true, force: true });
      this.temp = undefined;
    }
  }
}

/** Apply the same control-directory and literal path checks as an explicit write grant. */
export function goBuildCache({ root, instance, controls }: NonNullable<WorkerAccess["goCache"]>): string {
  if (!TASK_ID.test(instance)) throw Error("Invalid Go cache instance");
  const parent = join(realpathSync(dirname(root)), basename(root));
  const cache = join(parent, instance);
  for (const dir of [parent, cache]) {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
      throw Error(`Expected a private Go cache directory at ${dir} (daemon owner, mode 0700)`);
    const name = "write:" + dir;
    if (grantName(name, false, controls) !== name) throw Error("Go cache destination changed");
  }
  return cache;
}
