import type { AgentStatus, IntakeItem, QueueItem } from "../../src/daemon/protocol";

export const columns = [
  { key: "done", label: "Done", icon: "done", color: "green" },
  { key: "working", label: "Working", icon: "working", color: "blue" },
  { key: "next", label: "Next", icon: "next", color: "amber" },
  { key: "queued", label: "Queued", icon: "layers", color: "purple" },
  { key: "incoming", label: "Incoming", icon: "inbox", color: "cyan" },
] as const;

export interface Card {
  key: string;
  title: string;
  at?: string;
  queue?: QueueItem;
  incoming?: IntakeItem;
  worker?: AgentStatus;
}

export function externalUrl(url?: string) {
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}

export function queueCard(queue: QueueItem): Card {
  return { key: queue.id, title: queue.title, at: queue.done ?? queue.started ?? queue.added, queue };
}

export function incomingItems<T extends IntakeItem>(items: T[], queue: QueueItem[]) {
  const sources = new Set(queue.flatMap(q => [q.source.url, q.pr?.url]));
  return items.filter(item => !sources.has(item.url)).sort((a, b) =>
    Number(b.assignedToMe) - Number(a.assignedToMe) || byAttention(a, b));
}

function byAttention(a: IntakeItem, b: IntakeItem) {
  return Number(!!b.needsMe) - Number(!!a.needsMe) || Date.parse(b.updated) - Date.parse(a.updated);
}

export function pullRequests<T extends IntakeItem>(items: T[]) {
  return items.filter(i => i.kind === "pr").sort(byAttention);
}

export function board(projects: { name: string }[], queue: QueueItem[], agents: AgentStatus[], incoming: IntakeItem[], now: number) {
  const rows = new Map<string, Record<typeof columns[number]["key"], Card[]>>();
  function row(name: string) {
    if (!rows.has(name)) rows.set(name, { done: [], working: [], next: [], queued: [], incoming: [] });
    return rows.get(name)!;
  }
  for (const p of projects) row(p.name);
  const linked = new Set<string>();
  for (const q of [...queue].sort((a, b) => a.order - b.order)) {
    if (q.agent) linked.add(q.agent);
    if (q.state === "dropped") continue;
    if (q.state === "done" && (!q.done || Date.parse(q.done) <= now - 86400000)) continue;
    row(q.project)[q.state === "review" ? "working" : q.state].push(queueCard(q));
  }
  for (const worker of agents) {
    if (worker.role !== "worker" || !worker.task || linked.has(worker.id)) continue;
    row(worker.project ?? "").working.push({
      key: "worker:" + worker.id, title: worker.task, at: worker.lastActivity, worker,
    });
  }
  for (const item of incoming) {
    row(item.project).incoming.push({ key: item.url, title: item.title, at: item.created, incoming: item });
  }
  return Array.from(rows, ([name, slots]) => ({
    name, slots, count: columns.reduce((n, c) => n + slots[c.key].length, 0),
  }));
}
