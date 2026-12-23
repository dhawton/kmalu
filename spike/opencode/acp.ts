// Minimal raw JSON-RPC (newline-delimited) client for `opencode acp`.
import { spawn, type ChildProcess } from "node:child_process";

type Pending = { resolve: (v: any) => void; reject: (e: any) => void };

export class AcpClient {
  proc: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = "";
  onNotify: (method: string, params: any) => void = () => {};
  onRequest: (method: string, params: any) => any = (m) => {
    throw new Error("unhandled " + m);
  };
  stderr = "";
  constructor(cwd: string, args: string[] = ["acp"], env: Record<string, string> = {}) {
    this.proc = spawn("opencode", args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout!.on("data", (d) => this.feed(d.toString()));
    this.proc.stderr!.on("data", (d) => (this.stderr += d.toString()));
  }
  private feed(s: string) {
    this.buf += s;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.method && m.id !== undefined) {
        Promise.resolve()
          .then(() => this.onRequest(m.method, m.params))
          .then((result) => this.send({ jsonrpc: "2.0", id: m.id, result }))
          .catch((e) => this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: String(e) } }));
      } else if (m.method) this.onNotify(m.method, m.params);
      else if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.reject(Object.assign(new Error(m.error.message), { rpc: m.error }));
        else p?.resolve(m.result);
      }
    }
  }
  private send(o: any) { this.proc.stdin!.write(JSON.stringify(o) + "\n"); }
  call(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  notify(method: string, params: any) { this.send({ jsonrpc: "2.0", method, params }); }
  kill() { this.proc.kill(); }
}
