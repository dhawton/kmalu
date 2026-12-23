import { launch, mcp, mode, model, run, timer } from "../common";

const worker = mode === "worker";
function start(resume?: string) {
  const builtins = worker ? "Bash,Read,Write,Edit" : "";
  const io = launch([
    "claude",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    model,
    "--restricted",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: { spike: mcp } }),
    "--tools",
    builtins,
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    ["mcp__spike__ping", "mcp__spike__report", builtins]
      .filter(Boolean)
      .join(","),
    ...(worker
      ? [
          "--settings",
          JSON.stringify({
            sandbox: {
              enabled: true,
              failIfUnavailable: true,
              allowUnsandboxedCommands: false,
            },
          }),
        ]
      : []),
    ...(resume ? ["--resume", resume] : []),
  ]);
  let session = resume ?? "";
  async function turn(content: string, interrupt = false) {
    const clock = timer();
    const cancelling = interrupt;
    io.send({ type: "user", message: { role: "user", content } });
    while (true) {
      const msg = await io.next();
      if (msg.type === "system" && msg.subtype === "init") {
        console.log(msg.model, msg.session_id, msg.tools);
        if (
          !worker &&
          msg.tools.some(
            (name: string) =>
              !["mcp__spike__ping", "mcp__spike__report"].includes(name),
          )
        )
          throw Error("unexpected tool");
        if (msg.model !== model || (session && msg.session_id !== session))
          throw Error("session mismatch");
        session = msg.session_id;
      }
      if (
        msg.type === "stream_event" &&
        msg.event.delta?.type === "text_delta"
      ) {
        clock.delta(msg.event.delta.text);
        if (interrupt) {
          io.send({
            type: "control_request",
            request_id: crypto.randomUUID(),
            request: { subtype: "interrupt" },
          });
          interrupt = false;
        }
      }
      if (msg.type === "rate_limit_event" || msg.error)
        console.log(msg.rate_limit_info?.status ?? msg.error);
      if (msg.type === "control_response") console.log(msg.response.subtype);
      if (msg.type === "assistant" || msg.type === "user") {
        for (const block of msg.message.content) {
          if (block.type === "tool_use") console.log(block.name, block.input);
          if (block.type === "tool_result")
            console.log(
              "result",
              block.is_error,
              JSON.stringify(block.content).slice(0, 200),
            );
        }
      }
      if (msg.type === "result") {
        clock.finish(msg.subtype);
        if (cancelling && (interrupt || !msg.is_error))
          throw Error("interrupt missed");
        if (!cancelling && msg.is_error)
          throw Error(JSON.stringify(msg.errors ?? msg.result));
        return;
      }
    }
  }
  return { turn, id: () => session, stop: io.stop };
}

await run(start);
