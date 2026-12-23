import type { Header, Question } from "./model";
import { clean, clip, wrap } from "./markdown";
export { wrap } from "./markdown";

export const idleFrames = ["✧", "✦", "✷", "✦"];

export function headerLine(h: Header, width: number, open = 0, reconnecting = false, idleFrame?: number, updateAvailable = false): string {
  const orchestrator = h.role === "orchestrator";
  const agent = orchestrator ? "kmalu" : clean(h.agent).replaceAll("\n", " ");
  const identity = clean(`${agent} | ${h.role} | ${h.model ?? "no model"}`).replaceAll("\n", " ");
  const state = h.state === "idle" && idleFrame !== undefined ? idleFrames[idleFrame]! : stateWord(h.state);
  const status = [state];
  if (orchestrator) status.push(`${open} open`);
  if (reconnecting) status.push("reconnecting");
  const suffix = status.join(" | ");
  const notice = "Update available";
  const noticeWidth = Bun.stringWidth(notice);
  let room = width - Bun.stringWidth(suffix) - 3;
  // Only shorten the role/model for the notice. Preserve the agent and full status.
  const showNotice = updateAvailable && room >= Bun.stringWidth(agent) + noticeWidth + 2;
  if (showNotice) room -= noticeWidth + 2;
  if (room >= Bun.stringWidth(agent)) {
    const prefix = room >= Bun.stringWidth(agent) + 5 ? clip(identity, room) : agent;
    const left = `${prefix} | ${suffix}`;
    return showNotice ? left + " ".repeat(width - Bun.stringWidth(left) - noticeWidth) + notice : left;
  }
  // Compact separators first, then prioritize reconnect and pending questions over the state.
  if (orchestrator && !open) status.splice(1, 1);
  while (status.length > 1 && Bun.stringWidth(`${agent} ${status.join(" ")}`) > width) status.shift();
  const compact = status.join(" ");
  const left = width - Bun.stringWidth(compact) - 1;
  return left > 1 ? `${clip(agent, left)} ${compact}` : clip(compact, width);
}

export function stateWord(s: Header["state"]): string {
  switch (s) {
    case "working":
      return "working";
    case "waiting_ask":
    case "waiting_dialog":
      return "waiting";
    case "idle":
      return "ready";
    case "failed":
      return "failed";
  }
}

/** The box for an open question. Every returned line is at most `width` columns. */
export function questionBox(q: Question, width: number, more = 0): string[] {
  const inner = width < 8 ? width : width - 4;
  const body: string[] = [...wrap(q.text, inner)];
  if (q.approval) {
    body.push("", "y = yes, n = no");
  } else if (q.options.length) {
    body.push("");
    const indent = inner >= 6 ? "   " : "";
    q.options.forEach((o, i) => body.push(...wrap(`${i + 1}) ${o}`, inner - indent.length).map((l, j) => (j ? indent + l : l))));
    body.push("", `Press 1-${q.options.length}, or type your own answer and Enter.`);
  } else {
    body.push("", "Type your answer and Enter.");
  }
  if (more > 0) body.push(`(${more} more question${more === 1 ? "" : "s"} waiting)`);
  const rows = body.flatMap(line => Bun.stringWidth(line) > inner ? wrap(line, inner) : [line]);
  if (width < 8) return rows;
  const bar = `+${"-".repeat(width - 2)}+`;
  return [bar, ...rows.map((l) => `| ${l + " ".repeat(inner - Bun.stringWidth(l))} |`), bar];
}
