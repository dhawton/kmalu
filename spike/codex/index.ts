import { cwd, launch, mcp, mode, model, run, timer } from "../common";

const worker = mode === "worker";
async function start(resume?: string) {
  const io = launch([
    "codex",
    "app-server",
    "--stdio",
    "-c",
    "mcp_servers={}",
    "--disable",
    "apps",
    "--disable",
    "multi_agent",
    ...(worker ? [] : ["--disable", "shell_tool", "--disable", "unified_exec"]),
  ]);
  let id = 0;
  function request(method: string, params: unknown) {
    io.send({ method, params, id: ++id });
  }
  async function rpc(method: string, params: unknown) {
    request(method, params);
    while (true) {
      const msg = await io.next();
      if (msg.id === id && !msg.method) {
        if (msg.error) throw Error(JSON.stringify(msg.error));
        return msg.result;
      }
    }
  }
  try {
    await rpc("initialize", { clientInfo: { name: "spike", version: "1" } });
    io.send({ method: "initialized" });
    const result = await rpc(resume ? "thread/resume" : "thread/start", {
      threadId: resume,
      cwd,
      model,
      approvalPolicy: "never",
      sandbox: worker ? "workspace-write" : "read-only",
      config: {
        mcp_servers: {
          spike: {
            ...mcp,
            required: true,
            default_tools_approval_mode: "approve",
          },
        },
        web_search: "disabled",
      },
    });
    const threadId = result.thread.id;
    console.log(threadId, result.model, result.sandbox?.type);
    if (result.model !== model || (resume && threadId !== resume))
      throw Error("session mismatch");
    async function turn(text: string, interrupt = false) {
      const clock = timer();
      const cancelling = interrupt;
      request("turn/start", { threadId, input: [{ type: "text", text }] });
      while (true) {
        const { method, params: p, error, id } = await io.next();
        if (error || (method && id != null))
          throw Error(JSON.stringify(error ?? method));
        if (method === "item/agentMessage/delta") {
          clock.delta(p.delta);
          if (interrupt) {
            request("turn/interrupt", { threadId, turnId: p.turnId });
            interrupt = false;
          }
        }
        if (method === "item/started" || method === "item/completed") {
          const i = p.item;
          console.log(method, i.type, i.tool, i.arguments, i.status);
        }
        if (method === "error") console.log(p.error);
        if (method === "turn/completed") {
          clock.finish(p.turn.status);
          if (cancelling && p.turn.status !== "interrupted")
            throw Error("interrupt missed");
          if (p.turn.error) throw Error(JSON.stringify(p.turn.error));
          return;
        }
      }
    }
    return { turn, id: () => threadId, stop: io.stop };
  } catch (e) {
    await io.stop();
    throw e;
  }
}

await run(start);
