// kmalu's own tools, one set per role (plan section 2). The orchestrator gets no shell and no edit tool.
import { z } from "zod";
import { ALL, BusError, USER, renderDelivery } from "../bus";
import type { Role } from "../backend/types";
import type { CallInfo, ToolContext, ToolDef, ToolOutput } from "./types";
import { MAX_ATTACH_FILES, WorkspaceFileError } from "./workspace-files";
import { QueueError } from "../queue/queue";

export const ROLE_TOOLS: Record<Role, readonly string[]> = {
  orchestrator: [
    "task_start", "task_close", "task_status", "order", "ask_user", "answer", "peers", "log", "gh_read", "lgtm",
    "review_run", "workspace_read", "restart_daemon", "plan_start", "plan_save", "plan_done",
    "intake_list", "queue_add", "queue_move", "queue_list", "demand",
  ],
  worker: ["request_grant", "report", "ask", "msg", "peers", "claim", "release", "inbox", "review_run", "git_fetch", "ship"],
  reviewer: ["report"],
};

function define<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (input: z.infer<S>, call: CallInfo) => Promise<string | ToolOutput>,
): ToolDef {
  const { $schema: _s, ...inputSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return {
    name,
    description,
    inputSchema,
    validate(input) {
      const r = schema.safeParse(input ?? {});
      return r.success
        ? { ok: true, value: r.data }
        : { ok: false, error: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    },
    async run(input, call) {
      try {
        const out = await run(input as z.infer<S>, call);
        return typeof out === "string" ? { text: out } : out;
      } catch (e) {
        if (e instanceof BusError || e instanceof WorkspaceFileError || e instanceof QueueError) return { text: e.message, isError: true };
        throw e;
      }
    },
  };
}

const text = z.string().min(1);
const queueSource = z.object({
  kind: z.enum(["issue", "pr", "plan", "asked"]),
  url: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().positive().optional(),
  file: z.string().optional(),
});
const queueState = z.enum(["queued", "next", "working", "review", "done", "dropped"]);
const warn = (w: string[]) => (w.length ? `\n${w.join("\n")}` : "");

export function builtinTools(ctx: ToolContext): ToolDef[] {
  const { bus, host, agentId } = ctx;
  const orch = bus.orchestratorId;
  const owner = ctx.ownerName ?? "the user";

  const all: ToolDef[] = [
    // ---- orchestrator ---------------------------------------------------------------------------------------
    define(
      "task_start",
      `Start a task: a worker in its own worktree. Set \`type\` to pick the model chain, or \`model\` when ${owner} names one. Use \`attach\` for explicitly named files relative to the workspace. For an umbrella project, \`repo\` is the name of the repo folder inside it (required unless the task is read-only). \`queue\`: the work queue item this task works on (e.g. "q3"); it becomes working.`,
      z.object({
        project: text,
        brief: text,
        type: z.enum(["plan", "hard", "build", "quick", "scan", "docs", "ui"]).optional(),
        model: z.string().optional(),
        id: z.string().optional(),
        read_only: z.boolean().optional(),
        repo: z.string().optional(),
        attach: z.array(text).max(MAX_ATTACH_FILES).optional(),
        queue: z.string().optional(),
      }),
      async (i) =>
        host.taskStart({ project: i.project, brief: i.brief, type: i.type, model: i.model, id: i.id, readOnly: i.read_only, repo: i.repo, attach: i.attach, ...(i.queue ? { queue: i.queue } : {}) }),
    ),
    define(
      "workspace_read",
      "Read-only: list a folder of your workspace (`list: true`, no `path` = the root) or read one text file by relative path. Never `.kmalu`, key or login files. A file over 64 KiB (up to 4 MiB) comes in parts: the last line says which lines you got and the `offset` for the next part. `offset` (first line, from 1) and `limit` (lines) read any part. To give a worker a file (64 KiB at most), use `attach` in task_start.",
      z.object({ path: z.string().optional(), list: z.boolean().optional(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional() }),
      (i) => host.workspaceRead(i),
    ),
    define("task_close", "Close a task and its worker. Its work queue item moves on: to review when the task has a PR, to done when the worker reported done, else back to next.", z.object({ id: text, force: z.boolean().optional() }), (i) =>
      host.taskClose(i),
    ),
    define("task_status", "Status of one task, or of all tasks.", z.object({ id: z.string().optional() }), (i) => host.taskStatus(i)),
    define(
      "order",
      'Give an order to one worker (its id) or to all ("@all"). Delivered at the worker\'s next turn edge. `urgent` stops its turn now.',
      z.object({ to: text, text, urgent: z.boolean().optional() }),
      async (i) => {
        const r = bus.post({ type: "order", from: agentId, to: i.to, text: i.text, urgent: i.urgent ?? false });
        return `order ${r.message.id} sent to ${r.delivered.join(", ") || "nobody"}${i.urgent ? " (urgent)" : ""}`;
      },
    ),
    define(
      "ask_user",
      `Ask ${owner}. Give up to 3 options. ${owner} can see the question alone, so it must hold all that the answer needs: to get approval for a text, put the full text in \`question\`. The reply comes back to you as a message, never to a worker.`,
      z.object({ question: text, options: z.array(text).max(3).optional() }),
      async (i) => {
        const r = bus.post({ type: "ask_user", from: agentId, to: USER, text: i.question, options: i.options ?? [] });
        return `asked ${owner} as ${r.message.id}. The reply arrives as a message.`;
      },
    ),
    define(
      "answer",
      "Answer a worker's ask (use the ask id). Unblocks the worker.",
      z.object({ ask_id: text, text }),
      async (i) => {
        const ask = bus.get(i.ask_id);
        if (ask?.type !== "ask") throw new BusError(`unknown ask ${i.ask_id}`);
        const r = bus.post({ type: "answer", from: agentId, to: ask.from, text: i.text, re: i.ask_id });
        return `answer ${r.message.id} sent to ${ask.from}`;
      },
    ),
    define(
      "log",
      "Read the message log: the last `tail` entries (default 20), optionally one thread. `verify` checks the hash chain.",
      z.object({ tail: z.number().int().min(1).max(200).optional(), thread: z.string().optional(), verify: z.boolean().optional() }),
      async (i) => {
        if (i.verify) {
          const v = bus.log.verify();
          return v.ok ? `log ok: ${v.count} entries` : `LOG BROKEN at seq ${v.bad} (${v.count} entries read)`;
        }
        let entries = bus.log.read();
        if (i.thread) entries = entries.filter((e) => e.thread === i.thread);
        return (
          entries
            .slice(-(i.tail ?? 20))
            .map((e) => `#${e.seq} ${e.at} ${e.kind} ${e.from} -> ${e.to}${e.id ? ` [${e.id}]` : ""}: ${e.text}`)
            .join("\n") || "(empty)"
        );
      },
    ),
    define(
      "gh_read",
      "Read GitHub (view or list a PR, issue, checks or run; diff of a PR; `log`: the failed jobs' log of a run, by run id from the checks links, with the failing lines first and the tail). Read only.",
      z.object({
        kind: z.enum(["pr", "issue", "checks", "run", "log"]),
        action: z.enum(["view", "list", "diff"]),
        number: z.number().int().positive().optional(),
        /** For `log`: how many tail lines (default 150, at most 400). */
        lines: z.number().int().positive().max(400).optional(),
        repo: z.string().optional(),
      }),
      (i) => host.ghRead(i),
    ),
    define(
      "lgtm",
      `Approve a PR the project's way (a "/lgtm" comment or a squash merge, set per project). Works only after ${owner} said "lgtm <PR#>" for this exact number. Give \`project\` so kmalu knows the project's rule and repo.`,
      z.object({ pr: z.number().int().positive(), repo: z.string().optional(), project: z.string().optional() }),
      async (i) => {
        if (!(await host.prApproved(i.pr, i.repo))) {
          return { text: `${owner} has not said "lgtm ${i.pr}". Ask with ask_user.`, isError: true };
        }
        return host.lgtm(i);
      },
    ),

    define(
      "restart_daemon",
      `Restart the kmalu daemon on the installed binary: state is saved, agents stop, a new daemon restores them and your turn resumes. Works only when ${owner}'s latest message said "restart". Without it, ask with ask_user and have ${owner} reply with the word "restart".`,
      z.object({}),
      async () => {
        if (!(await host.restartApproved())) {
          return { text: `${owner} has not said "restart". Ask with ask_user and have ${owner} reply with the word "restart".`, isError: true };
        }
        return host.restartDaemon();
      },
    ),

    define(
      "plan_start",
      `Planning mode: use it when ${owner} wants to plan work with you before it starts. From your next turn you run on the planning model, with planning rules in your prompt, and keep every tool (other work goes on). \`topic\`: one line. \`file\`: a workspace .md path, to go on with an existing plan; default: a new file in the plans folder.`,
      z.object({ topic: z.string().trim().min(1).max(200), file: z.string().optional() }),
      (i) => host.planStart(i),
    ),
    define(
      "plan_save",
      "Planning mode only: write the whole plan (Markdown) to the plan file. Each call replaces the file.",
      z.object({ text }),
      (i) => host.planSave(i),
    ),
    define(
      "plan_done",
      `End planning mode when ${owner} says to start the work or that planning is done. From your next turn you run on the orchestrator model again. Save the final plan first. \`force: true\` ends it with no saved plan.`,
      z.object({ force: z.boolean().optional() }),
      (i) => host.planDone(i),
    ),

    define(
      "intake_list",
      "List the GitHub issues and PRs from the workspace's [[intake]] searches (polled every 5 minutes): kind, repo#number, project, title and flags (assigned to you, review asked, CI, review state). Titles only, no bodies: read one with gh_read. `project: \"\"` lists the ones in no project.",
      z.object({ project: z.string().optional(), kind: z.enum(["issue", "pr"]).optional() }),
      (i) => host.intakeList(i),
    ),
    define(
      "queue_add",
      `Add work to the queue (${owner} sees it on the web page). \`project\`: a project key, or "" for none. \`title\`: one line. \`source\`: where it comes from (issue or pr with url, repo, number; plan with file; default asked). \`state\`: queued (default) or next.`,
      z.object({ project: z.string(), title: text, source: queueSource.optional(), state: z.enum(["queued", "next"]).optional() }),
      (i) => host.queueAdd(i),
    ),
    define(
      "queue_move",
      "Move a queue item. `state`: queued, next, review, done or dropped (working comes only from task_start with `queue`). `before`: put it just before that item (same state); without it, at the end of the state.",
      z.object({ id: text, state: queueState.optional(), before: z.string().optional() }),
      (i) => host.queueMove(i),
    ),
    define(
      "queue_list",
      "The work queue as a short table: working, review, next, queued. done and dropped show only when you ask for that `state`.",
      z.object({ state: queueState.optional(), project: z.string().optional() }),
      (i) => host.queueList(i),
    ),

    define(
      "demand",
      "Demand per project now, as a short table: score and its parts (incoming issues not in the queue, PRs that need action, queued items, open questions, items assigned to you) and the change over 14 days. Use it to choose what to work on next.",
      z.object({}),
      () => host.demand(),
    ),

    // ---- worker and reviewer --------------------------------------------------------------------------------
    define(
      "report",
      "Report to the orchestrator: `progress` (status view only) or `done` (wakes the orchestrator). Reviewers report findings with `done`.",
      z.object({ kind: z.enum(["progress", "done"]), text }),
      async (i) => {
        const r = bus.post({ type: "report", from: agentId, to: orch, kind: i.kind, text: i.text });
        return `report ${r.message.id} sent`;
      },
    ),
    define(
      "request_grant",
      "Ask the owner for admin, write:<absolute folder>, host:<name> or socket:<absolute folder> for `for` (default 2h, at most 24h, such as 30m). kmalu shows the owner an approval question. Only the owner can approve it. You get a notice with the result.",
      z.strictObject({ grant: text, why: z.string().trim().min(1).max(1000), for: z.string().optional() }),
      async ({ grant, why, for: period }) => {
        if (!ctx.task) throw new BusError("no worker task");
        try {
          return await host.requestGrant({ caller: agentId, grant, why, ...(period !== undefined ? { for: period } : {}) });
        } catch (e) {
          throw new BusError((e as Error).message);
        }
      },
    ),
    define(
      "ask",
      "Ask the orchestrator: a `question`, you are `blocked`, or an `escalation`. You wait for the answer, unless `nonblocking` is true (the answer then comes at your next turn edge).",
      z.object({ kind: z.enum(["question", "blocked", "escalation"]), text, nonblocking: z.boolean().optional() }),
      async (i, call) => {
        const r = bus.post({ type: "ask", from: agentId, to: orch, kind: i.kind, text: i.text, nonblocking: i.nonblocking ?? false });
        if (i.nonblocking) return `ask ${r.message.id} sent. The answer comes at your next turn edge. Keep working.`;
        const a = await bus.waitAnswer(r.message.id, call.signal);
        return a ? `answer from ${a.from}:\n${a.text}` : `ask ${r.message.id} was cancelled. The answer will come as a message.`;
      },
    ),
    define(
      "msg",
      'Send information to a peer worker (its id) or to all ("@all"). Not an order. Max 20 per hour to one peer.',
      z.object({ to: text, text, re: z.string().optional() }),
      async (i) => {
        const r = bus.post({ type: "msg", from: agentId, to: i.to, text: i.text, re: i.re });
        return `msg ${r.message.id} sent to ${r.delivered.join(", ") || "nobody"}${warn(r.warnings)}`;
      },
    ),
    define("peers", "Show every worker: task, branch, changed files, state and claims.", z.object({}), async () => {
      const p = bus.peers();
      return p.length ? JSON.stringify(p, null, 2) : "(no workers)";
    }),
    define(
      "claim",
      "Claim files, folders or areas you work on. If someone holds an overlapping claim you get a warning with their name.",
      z.object({ paths: z.array(text).min(1), note: z.string().optional() }),
      async (i) => {
        const r = bus.post({ type: "claim", from: agentId, to: ALL, text: i.note ?? i.paths.join(", "), paths: i.paths });
        return `claimed ${i.paths.join(", ")}${warn(r.warnings)}`;
      },
    ),
    define(
      "release",
      "Release claims. No `paths` releases all of yours.",
      z.object({ paths: z.array(text).optional() }),
      async (i) => {
        const paths = i.paths ?? [];
        bus.post({ type: "release", from: agentId, to: ALL, text: paths.join(", ") || "all", paths });
        return paths.length ? `released ${paths.join(", ")}` : "released all your claims";
      },
    ),
    define("inbox", "Read your waiting messages now, without waiting for the turn edge.", z.object({}), async () => {
      const m = bus.inbox(agentId);
      return m.length ? renderDelivery(m) : "no new messages";
    }),

    define(
      "git_fetch",
      "Fetch origin and prepare Git objects for an offline rebase onto the task base. For a different tracked branch pass target (e.g. origin/main).",
      z.object({ target: text.max(1024).optional() }),
      (i) => host.gitFetch({ ...i, caller: agentId }),
    ),
    define(
      "ship",
      "Push your task branch and open its PR. If the PR is open already, its title and body are replaced with the ones you give: ship again after new commits or a changed scope, so the PR always says what it does now. `ready: true` takes a draft PR out of draft. Commit first. kmalu runs it with the owner's git login. After a rebase set `rebased: true` (force-with-lease, your branch only).",
      z.object({ title: text, body: text, rebased: z.boolean().optional(), draft: z.boolean().optional(), ready: z.boolean().optional() }),
      (i) => host.ship({ caller: agentId, ...i }),
    ),

    // ---- orchestrator and worker ----------------------------------------------------------------------------
    define(
      "review_run",
      "Start the 4-model review of a PR or of a task's changes. kmalu puts the diff in the request. For a PR outside the workspace folder's repo, give `repo` (owner/name).",
      z.object({ pr: z.number().int().positive().optional(), repo: z.string().optional(), task: z.string().optional(), notes: z.string().optional() }),
      (i) => host.reviewRun({ caller: agentId, role: ctx.role, ...i }),
    ),
  ];
  return all.filter((t) => ROLE_TOOLS[ctx.role].includes(t.name));
}
