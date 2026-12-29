import { selfCommand } from "../self";
// The daemon's `Host`: what the orchestrator's and workers' tools do outside the bus.
// task_start makes a git worktree on `kmalu/<id>`, a herdr pane with `kmalu view <id>`, and the worker agent.
// task_close removes only what kmalu made. review_run starts the fixed review models as reviewer agents.
import { existsSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { TASK_ID, type Grant } from "../grants/policy";
import { ORCH, type Message } from "../bus";
import { expandPath } from "../config";
import type { Assignment, Candidate } from "../router";
import type { GhReadInput, Host, QueueAddInput, QueueMoveInput, ReviewRunInput, ShipInput, TaskStartInput } from "../tools";
import { prFromUrl, queueTable } from "../queue/queue";
import { demandTable } from "../metrics/metrics";
import { attachWorkspaceFiles, listWorkspace, readWorkspaceFile, WorkspaceFileError } from "../tools/workspace-files";
import type { Daemon } from "./daemon";
import { fetchForRebase } from "./rebase-objects";
import type { Herd } from "./herdr";
import type { WorkerLog } from "../workers/log";

export type Exec = (cmd: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

export const realExec: Exec = async (cmd, cwd) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};

/** A task: one worker in one worktree. Saved in the daemon state. */
export interface TaskRec {
  grants?: Grant[];
  /** Stable across resumes, never derived from a reusable task name. */
  goCacheId?: string;
  id: string;
  project: string;
  brief: string;
  type?: string;
  model?: string;
  readOnly: boolean;
  /** The git repo the worktree comes from (for a repo-less umbrella task: the umbrella folder). */
  repo: string;
  /** The folder the worker runs in. */
  worktree: string;
  /** Empty for a repo-less read-only umbrella task: no worktree and no branch. */
  branch: string;
  base: string;
  /** Umbrella tasks: the name of the repo folder inside the umbrella. Not a GitHub name. */
  child?: string;
  /** What kmalu made, so task_close removes only that. */
  created: { worktree: boolean; branch: boolean };
  pane?: string;
  at: string;
  /** The task's PR, once ship opened or found it. */
  pr?: { repo: string; number: number; url: string };
  /** The worker sent a `report` of kind done. */
  reported?: boolean;
}

interface Finding {
  severity?: string;
  file?: string;
  line?: number;
  title?: string;
  detail?: string;
  suggestion?: string;
}

interface ReviewRec {
  id: string;
  caller: string;
  label: string;
  reviewers: Map<string, { name: string; result?: string; error?: string }>;
  panes: string[];
  skipped: string[];
  /** The request every reviewer got; kept so a restart can hand it to a reviewer that never started. */
  request: string;
  /** Task reviews: the commit the reviewers were told to read. */
  sha?: string;
  task?: string;
  timer?: ReturnType<typeof setTimeout>;
  finishing?: Promise<void>;
}

/** An open review as written to the daemon state. */
export type SavedReview = Omit<ReviewRec, "reviewers" | "timer" | "finishing"> & { reviewers: Record<string, { name: string; result?: string; error?: string }> };

const MODEL_FAILED = "the model failed";
type NewRun = Parameters<WorkerLog["start"]>[0];

const MAX_OUT = 100_000;
/** Fill {repo} and {id} in one pass, so a value is never read as a placeholder or as a `$` pattern. */
export const fillWorktree = (template: string, repo: string, id: string) => template.replace(/\{(repo|id)\}/g, (_, k: string) => (k === "repo" ? repo : id));
const clip = (s: string) => (s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}\n[output cut]` : s);
const MAX_DIFF = 60_000;
const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n[cut]` : s);
/** A diff in a fence no diff line can close. */
const diffBlock = (diff: string) =>
  !diff.trim()
    ? "(empty diff)"
    : ["~~~~~~diff", diff.length > MAX_DIFF ? diff.slice(0, MAX_DIFF) : diff.trimEnd(), "~~~~~~",
      ...(diff.length > MAX_DIFF ? [`[diff cut at ${MAX_DIFF / 1000} KB of ${Math.round(diff.length / 1000)} KB: read the rest of the files in the list above with your tools]`] : [])].join("\n");

export class DaemonHost implements Host {
  private reviews = new Map<string, ReviewRec>();
  private stopping = false;
  private startingTasks = 0;
  private closingTasks = 0;

  constructor(private d: Daemon, private exec: Exec, private herd: Herd | null) {}

  private viewCommand(agent: string) {
    return this.d.opts.viewCommand?.(agent) ?? selfCommand("view", agent, "--dir", this.d.config.dir);
  }

  private tab(kind: "work_tab" | "reviewer_tab", project: string) {
    const t = this.d.config.workspace.herdr?.[kind] ?? (kind === "work_tab" ? "{project} Work" : "{project} Reviewer");
    return t.replaceAll("{project}", project);
  }

  private async git(cwd: string, ...args: string[]) {
    return this.exec(["git", ...args], cwd);
  }

  private async openPane(tab: string, cwd: string, agent: string): Promise<string | undefined> {
    if (!this.herd) return undefined;
    try {
      return await this.herd.openPane(tab, cwd, this.viewCommand(agent));
    } catch (e) {
      this.d.notice(`kmalu: no pane for ${agent}: ${(e as Error).message}`);
      return undefined;
    }
  }

  // ---- tasks --------------------------------------------------------------------------------------------------------

  get launchingTask() {
    return this.startingTasks > 0;
  }

  async taskStart(i: TaskStartInput): Promise<string> {
    if (this.stopping || this.d.shuttingDown) return "Cannot start a task while the daemon is stopping.";
    // The worktree and pane may exist before a runner is registered in the saved state.
    this.startingTasks++;
    try {
      return await this.startWorker(i);
    } finally {
      this.startingTasks--;
    }
  }

  private async startWorker(i: TaskStartInput): Promise<string> {
    const cfg = this.d.config.workspace.projects[i.project];
    if (!cfg) return `unknown project "${i.project}". Projects: ${Object.keys(this.d.config.workspace.projects).join(", ") || "(none)"}`;
    const id = (i.id ?? `${i.project.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${crypto.randomUUID().slice(0, 4)}`).toLowerCase();
    if (!TASK_ID.test(id)) return `bad task id "${id}": use lower-case letters, digits, ".", "_" and "-"`;
    if (this.d.runners.has(id) || this.d.tasks.has(id)) return `task ${id} exists already`;
    if (i.queue !== undefined) {
      const why = this.d.queue.checkStart(i.queue);
      if (why) return `cannot start ${id}: ${why}`;
    }
    let attached = "";
    if (i.attach?.length) {
      try {
        attached = attachWorkspaceFiles(this.d.config.dir, i.attach);
      } catch (e) {
        if (e instanceof WorkspaceFileError) throw new WorkspaceFileError(`cannot start ${id}: ${e.message}`);
        throw e;
      }
    }
    const assignment = { chain: i.type ?? "build", project: i.project, ...(i.model ? { model: i.model } : {}) } as const;
    let pick: Candidate | undefined;
    try {
      pick = this.d.router.pick(assignment);
    } catch (e) {
      return `cannot start ${id}: ${(e as Error).message}`;
    }
    if (!pick) return `cannot start ${id}: no model of ${i.model ? `"${i.model}"` : `chain "${assignment.chain}"`} is usable now`;

    const root = expandPath(cfg.folder, this.d.config.dir);
    const readOnly = i.readOnly ?? cfg.read_only;
    let repo = root;
    let child: string | undefined;
    if (i.repo !== undefined && !cfg.umbrella) return `cannot start ${id}: project ${i.project} is not an umbrella: do not give repo`;
    if (cfg.umbrella) {
      if (i.repo === undefined && !readOnly) return `cannot start ${id}: project ${i.project} is an umbrella: give repo (a folder in ${root})`;
      if (i.repo !== undefined) {
        const found = await this.umbrellaChild(root, i.repo);
        if (!found.ok) return `cannot start ${id}: ${found.why}`;
        ({ repo, child } = { repo: found.path, child: i.repo });
      }
    }
    const rec = { id, project: i.project, brief: attached ? `${i.brief}\n\n## Attached files\n${attached}` : i.brief, ...(i.type ? { type: i.type } : {}), ...(i.model ? { model: i.model } : {}), readOnly, at: new Date().toISOString() };
    if (cfg.umbrella && !child) {
      // Read-only and no repo: the worker runs in the umbrella folder. No worktree, no branch, nothing to remove later.
      return this.launch({ ...rec, repo, worktree: root, branch: "", base: "", created: { worktree: false, branch: false } }, assignment, pick, "", i.queue);
    }
    const template = cfg.worktrees ?? join(cfg.folder, ".worktrees", cfg.umbrella ? "{repo}-{id}" : "{id}");
    const worktree = expandPath(fillWorktree(template, child ?? basename(repo), id), this.d.config.dir);
    const branch = `kmalu/${id}`;
    if (existsSync(worktree)) return `cannot start ${id}: ${worktree} exists already`;
    const head = await this.git(repo, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
    const base = head.code === 0 && head.out.trim() ? head.out.trim() : "HEAD";
    const hasBranch = (await this.git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0;
    const add = hasBranch
      ? await this.git(repo, "worktree", "add", worktree, branch)
      : await this.git(repo, "worktree", "add", "-b", branch, worktree, base);
    if (add.code !== 0) return `cannot start ${id}: git worktree add failed: ${(add.err || add.out).trim()}`;
    return this.launch({ ...rec, repo, worktree, branch, base, ...(child ? { child } : {}), created: { worktree: true, branch: !hasBranch } }, assignment, pick, hasBranch ? " (branch existed: kept)" : "", i.queue);
  }

  /** A direct child folder of the umbrella that is a git repo, by plain name. */
  private async umbrellaChild(root: string, name: string): Promise<{ ok: true; path: string } | { ok: false; why: string }> {
    if (!name || name === "." || name === ".." || /[\\/]/.test(name))
      return { ok: false, why: `bad repo "${name}": give the name of a folder inside the umbrella, no path` };
    const path = join(root, name);
    let real: string;
    try {
      real = realpathSync(path);
      if (!real.startsWith(`${realpathSync(root)}${sep}`)) return { ok: false, why: `repo "${name}" is outside the umbrella` };
    } catch {
      return { ok: false, why: `repo "${name}" not found in ${root}` };
    }
    if (!existsSync(join(path, ".git"))) return { ok: false, why: `repo "${name}" has no .git` };
    const top = await this.git(path, "rev-parse", "--show-toplevel");
    if (top.code !== 0 || realpathSync(top.out.trim()) !== real) return { ok: false, why: `repo "${name}" is not a Git repo: ${(top.err || top.out).trim()}` };
    return { ok: true, path };
  }

  private async launch(task: TaskRec, assignment: Assignment, pick: Candidate, note: string, queue?: string): Promise<string> {
    const { id, worktree, branch, base, readOnly, project, model } = task;
    const i = { project, model };
    const where = branch ? `worktree ${worktree}, branch ${branch} from ${base}${note}` : `folder ${worktree}: no worktree, no branch`;
    this.d.tasks.set(id, task);
    task.pane = await this.openPane(this.tab("work_tab", i.project), worktree, id);
    const runner = this.d.addAgent({ id, role: "worker", cwd: worktree, assignment, task });
    // Checked before the worktree was made; the queue may have changed while git ran.
    let queued = "";
    if (queue !== undefined) {
      const why = this.d.queue.checkStart(queue);
      if (why) queued = `queue item not linked: ${why}`;
      else {
        this.d.queue.start(queue, id, id);
        queued = `queue item ${queue} is working`;
      }
    }
    this.d.workers.start(this.taskRun(task));
    runner.input(this.briefText(task), "kmalu");
    return [
      `started ${id}: ${pick.name}${pick.spec.effort ? ` (${pick.spec.effort})` : ""}, ${i.model ? `model "${i.model}"` : `chain ${assignment.chain}`}`,
      where,
      ...(task.child ? [`repo ${task.child}`] : []),
      task.pane ? `pane ${task.pane} in "${this.tab("work_tab", i.project)}"` : "no pane (not inside herdr)",
      readOnly ? "read-only task" : "",
      queued,
    ].filter(Boolean).join("\n");
  }

  /** What the worker log keeps of a task. */
  private taskRun(t: TaskRec): NewRun {
    const queue = this.d.queue.forTask(t.id)?.id;
    return {
      agent: t.id, role: "worker", project: t.project, ...(t.child ? { child: t.child } : {}), brief: t.brief,
      ...(t.branch ? { branch: t.branch, base: t.base } : {}), worktree: t.worktree, ...(t.readOnly ? { readOnly: true } : {}),
      work: t.type ?? "build", ...(queue ? { queue } : {}), ...(t.pr ? { pr: t.pr } : {}), started: t.at,
    };
  }

  private reviewerRun(agent: string, rec: Pick<ReviewRec, "label" | "request">, project: string, started: string, task?: TaskRec): NewRun {
    return {
      agent, role: "reviewer", project, ...(task?.child ? { child: task.child } : {}), title: `Review of ${rec.label}`, brief: rec.request,
      ...(task ? { branch: task.branch, base: task.base, worktree: task.worktree } : {}), readOnly: true, work: "review", reviewOf: rec.label, started,
    };
  }

  /** How the run of an agent ends, if it ends now. */
  runOutcome(id: string): "done" | "closed" | "failed" {
    if (this.d.tasks.get(id)?.reported) return "done";
    for (const rec of this.reviews.values()) if (rec.reviewers.get(id)?.result) return "done";
    return this.d.bus.state(id) === "failed" ? "failed" : "closed";
  }

  /**
   * At daemon start, before the reviews go on: runs whose agent is gone get closed with the time of their last event.
   * Agents that are back keep their open run, or get one when an older kmalu started them.
   */
  restoreRuns(reviews: SavedReview[]) {
    const reviewers = new Map(reviews.flatMap((r) => Object.entries(r.reviewers).map(([agent, x]) => [agent, { review: r, ...x }] as const)));
    for (const run of this.d.workers.all()) {
      if (run.closed) continue;
      const task = this.d.tasks.get(run.agent);
      if (this.d.runners.has(run.agent) && (!task || task.at === run.started)) continue;
      const r = reviewers.get(run.agent);
      const last = this.d.sessionTail(run.agent).at(-1)?.ts;
      this.d.workers.close(run.agent, {
        outcome: r?.result ? "done" : r?.error === MODEL_FAILED ? "failed" : "closed", closed: last && last > run.started ? last : run.started,
      });
    }
    for (const task of this.d.tasks.values()) this.d.workers.start(this.taskRun(task));
    for (const [agent, { review }] of reviewers) {
      const runner = this.d.runners.get(agent);
      if (!runner || this.d.workers.open(agent)) continue;
      const started = runner.store.read()[0]?.ts ?? new Date().toISOString();
      this.d.workers.start(this.reviewerRun(agent, review, runner.assignment.project ?? "", started, review.task ? this.d.tasks.get(review.task) : undefined));
    }
  }

  private briefText(t: TaskRec) {
    return [
      `[kmalu task ${t.id}]`,
      `Project: ${t.project}`,
      ...(t.child ? [`Repo: ${t.child} (a folder of the umbrella)`] : []),
      t.branch ? `Worktree (your folder): ${t.worktree}` : `Folder (your folder): ${t.worktree}. This is an umbrella of repos: you have no worktree and no branch.`,
      ...(t.branch ? [`Branch: ${t.branch} (base ${t.base})`] : []),
      t.readOnly ? "This task is READ-ONLY: change no repo, open no PR. Put what you find in your `report`." : "",
      "",
      "## Brief",
      t.brief,
    ].filter((l, i) => l !== "" || i > 0).join("\n");
  }

  get closingTask() {
    return this.closingTasks > 0;
  }

  async taskClose(i: { id: string; force?: boolean }): Promise<string> {
    if (this.stopping || this.d.shuttingDown) return "Cannot close a task while the daemon is stopping.";
    // The runner disappears before pane and worktree cleanup and the final queue update.
    this.closingTasks++;
    try {
      return await this.closeWorker(i);
    } finally {
      this.closingTasks--;
    }
  }

  private async closeWorker(i: { id: string; force?: boolean }): Promise<string> {
    const t = this.d.tasks.get(i.id);
    if (!t) return `unknown task ${i.id}`;
    const out: string[] = [];
    if (t.created.worktree && existsSync(t.worktree)) {
      const dirty = (await this.git(t.worktree, "status", "--porcelain")).out.trim();
      if (dirty && !i.force) return `task ${i.id} has uncommitted changes in ${t.worktree}. Close with force: true to drop them.`;
    }
    // The queue item moves on. A PR the worker made without ship is looked up while the branch still exists.
    const item = this.d.queue.forTask(i.id);
    if (item && !t.pr && t.branch && !t.readOnly) {
      const found = await this.exec(["gh", "pr", "view", t.branch, "--json", "url", "--jq", ".url"], existsSync(t.worktree) ? t.worktree : t.repo);
      if (found.code === 0) t.pr = prFromUrl(found.out);
    }
    await this.d.removeAgent(i.id);
    if (t.pane && this.herd) await this.herd.closePane(t.pane);
    if (t.created.worktree && existsSync(t.worktree)) {
      const r = await this.git(t.repo, "worktree", "remove", ...(i.force ? ["--force"] : []), t.worktree);
      out.push(r.code === 0 ? `removed worktree ${t.worktree}` : `worktree kept: ${(r.err || r.out).trim()}`);
    }
    if (t.created.branch) {
      // -d refuses a branch with work that is not merged: that work stays.
      const r = await this.git(t.repo, "branch", "-d", t.branch);
      out.push(r.code === 0 ? `deleted branch ${t.branch}` : `branch ${t.branch} kept (not merged)`);
    }
    this.d.tasks.delete(i.id);
    this.d.save();
    if (item) {
      const state = this.d.queue.taskClosed(i.id, { pr: t.pr, finished: !!t.reported });
      if (state) out.push(`queue item ${item.id} is ${state}${state === "review" && t.pr ? ` (PR ${t.pr.url})` : ""}`);
    }
    return [`closed ${i.id}`, ...out].join("\n");
  }

  async taskStatus(i: { id?: string }): Promise<string> {
    const all = this.d.status().filter((a) => a.role === "worker" && (!i.id || a.id === i.id));
    if (i.id && !all.length) return `unknown task ${i.id}`;
    if (!all.length) return "no tasks";
    const asks = this.d.bus.openAsks();
    const peers = new Map(this.d.bus.peers().map((p) => [p.id, p]));
    return all
      .map((a) => {
        const p = peers.get(a.id);
        const open = asks.filter((x) => x.from === a.id).map((x) => `  open ask ${x.id} (${x.kind}): ${x.text.split("\n")[0]}`);
        return [
          `${a.id}: ${a.state}${a.detail ? ` (${a.detail})` : ""}, ${a.model ? a.model.name : "no model yet"}, ${a.project}${a.child ? `/${a.child}` : ""}, ${a.branch || "no worktree"}`,
          `  ${a.task}`,
          p?.lastProgress ? `  last progress ${p.lastProgress.at}: ${p.lastProgress.text.split("\n")[0]}` : "",
          ...open,
        ].filter(Boolean).join("\n");
      })
      .join("\n");
  }

  async workspaceRead(i: { path?: string; list?: boolean; offset?: number; limit?: number }): Promise<string> {
    if (i.list || i.path === undefined) return listWorkspace(this.d.config.dir, i.path);
    return readWorkspaceFile(this.d.config.dir, i.path, { offset: i.offset, limit: i.limit });
  }

  // ---- GitHub -------------------------------------------------------------------------------------------------------

  async ghRead(i: GhReadInput): Promise<string> {
    const n = i.number === undefined ? [] : [String(i.number)];
    if (i.kind === "log") {
      if (!n.length) return "log needs the run id (from the links in kind checks)";
      const args = ["run", "view", ...n, "--log-failed", ...(i.repo ? ["--repo", i.repo] : [])];
      const r = await this.exec(["gh", ...args], this.d.config.dir);
      if (r.code !== 0) return `gh ${args.join(" ")} failed: ${(r.err || r.out).trim().slice(0, 2000)}`;
      return failedLog(r.out, i.lines ?? 150);
    }
    let args: string[];
    if (i.action === "diff") {
      if (i.kind !== "pr" || !n.length) return "diff needs kind pr and a number";
      args = ["pr", "diff", ...n];
    } else if (i.kind === "checks") {
      if (!n.length) return "checks needs a PR number";
      args = ["pr", "checks", ...n];
    } else {
      if (i.action === "view" && !n.length) return `view needs a number`;
      args = [i.kind, i.action, ...n];
    }
    if (i.repo) args.push("--repo", i.repo);
    const r = await this.exec(["gh", ...args], this.d.config.dir);
    // `gh pr checks` exits 8 while checks are pending: that is still an answer.
    if (r.code !== 0 && !(args[1] === "checks" && r.out)) return `gh ${args.join(" ")} failed: ${(r.err || r.out).trim().slice(0, 2000)}`;
    return clip(r.out.trim() || "(no output)");
  }

  // ---- git for workers ----------------------------------------------------------------------------------------------
  // A fenced worker cannot reach the owner's git login (SSH agent, keychain). The daemon runs these few remote steps
  // for its task branch. Fetch runs in the configured repo, ship in the task worktree.

  private workerTask(caller: string): TaskRec | string {
    const t = this.d.tasks.get(caller);
    if (!t) return `${caller} has no task: only a task's worker can use this`;
    if (!t.branch) return `task ${t.id} has no worktree (read-only, no repo): no fetch, no push, no PR`;
    if (t.readOnly) return `task ${t.id} is read-only: no push, no PR`;
    if (!existsSync(t.worktree)) return `task ${t.id}: worktree ${t.worktree} is gone`;
    return t;
  }

  async intakeList(i: { project?: string; kind?: "issue" | "pr" }): Promise<string> {
    return this.d.intake.list(i);
  }

  async gitFetch(i: { caller: string; target?: string }): Promise<string> {
    const t = this.workerTask(i.caller);
    if (typeof t === "string") return t;
    return fetchForRebase(this.exec, t, i.target);
  }

  async ship(i: ShipInput): Promise<string> {
    const t = this.workerTask(i.caller);
    if (typeof t === "string") return t;
    const head = (await this.git(t.worktree, "symbolic-ref", "--quiet", "--short", "HEAD")).out.trim();
    if (head !== t.branch) return `your worktree is on "${head || "a detached HEAD"}", not ${t.branch}: switch back first`;
    const dirty = (await this.git(t.worktree, "status", "--porcelain")).out.trim();
    if (dirty) return `commit first: uncommitted changes\n${clip(dirty)}`;
    const baseBranch = t.base.replace(/^origin\//, "");
    if (baseBranch === "HEAD") return "the repo has no origin/HEAD: cannot tell the PR base";
    const ahead = await this.git(t.worktree, "rev-list", "--count", `${t.base}..HEAD`);
    if (ahead.code === 0 && ahead.out.trim() === "0") return `nothing to ship: ${t.branch} has no commits on top of ${t.base}`;
    const push = await this.git(t.worktree, "push", ...(i.rebased ? ["--force-with-lease"] : []), "-u", "origin", `HEAD:refs/heads/${t.branch}`);
    if (push.code !== 0) {
      const why = clip((push.err || push.out).trim());
      return /non-fast-forward|fetch first|rejected/.test(why) && !i.rebased
        ? `push rejected (the remote branch moved, or you rebased). If you rebased on purpose, ship again with rebased: true.\n${why}`
        : `git push failed: ${why}`;
    }
    const open = await this.exec(["gh", "pr", "view", t.branch, "--json", "url,state,isDraft", "--jq", "select(.state == \"OPEN\") | \"\\(.url) \\(.isDraft)\""], t.worktree);
    const [url, draft] = open.code === 0 ? open.out.trim().split(/\s+/) : [];
    if (url) this.notePr(t, url);
    if (url) {
      // The PR stays in step with the branch: the title and body the worker sends now replace the old ones.
      const notes = [`pushed ${t.branch}; PR already open: ${url}`];
      const edit = await this.exec(["gh", "pr", "edit", url, "--title", i.title, "--body", i.body], t.worktree);
      notes.push(edit.code === 0 ? "updated its title and body" : `gh pr edit failed: ${clip((edit.err || edit.out).trim())}`);
      if (i.ready && draft === "true") {
        const ready = await this.exec(["gh", "pr", "ready", url], t.worktree);
        notes.push(ready.code === 0 ? "marked it ready for review" : `gh pr ready failed: ${clip((ready.err || ready.out).trim())}`);
      } else if (draft === "true") notes.push("it is still a draft (ship with ready: true when it is ready)");
      return notes.join("; ");
    }
    const pr = await this.exec(["gh", "pr", "create", "--base", baseBranch, "--head", t.branch, "--title", i.title, "--body", i.body,
      ...(i.draft && !i.ready ? ["--draft"] : [])], t.worktree);
    if (pr.code !== 0) return `pushed ${t.branch}, but gh pr create failed: ${clip((pr.err || pr.out).trim())}`;
    const opened = pr.out.trim().split("\n").pop() ?? "";
    this.notePr(t, opened);
    return `pushed ${t.branch}; opened ${opened}`;
  }

  /** Keep the task's PR (saved with the task) and show it on its queue item. */
  private notePr(t: TaskRec, url: string) {
    const pr = prFromUrl(url);
    if (!pr) return;
    t.pr = pr;
    this.d.save();
    this.d.workers.update(t.id, { pr });
    this.d.queue.setPr(t.id, pr);
  }

  // ---- work queue ---------------------------------------------------------------------------------------------------

  async queueAdd(i: QueueAddInput): Promise<string> {
    const item = this.d.queue.add(i, "orchestrator");
    return `added ${item.id} (${item.state}${item.project ? `, ${item.project}` : ""}): ${item.title}`;
  }

  async queueMove(i: QueueMoveInput): Promise<string> {
    const item = this.d.queue.move(i.id, { state: i.state, before: i.before });
    const same = this.d.queue.list({ state: item.state });
    const at = same.findIndex((x) => x.id === item.id) + 1;
    return `${item.id} is ${item.state} (${at} of ${same.length})`;
  }

  async queueList(i: { state?: QueueMoveInput["state"]; project?: string }): Promise<string> {
    const all = this.d.queue.list({ project: i.project });
    if (i.state) return queueTable(all.filter((x) => x.state === i.state));
    const closed = all.filter((x) => x.state === "done" || x.state === "dropped");
    const done = closed.filter((x) => x.state === "done").length;
    const hidden = closed.length ? `${done} done and ${closed.length - done} dropped not shown: give state to see them` : "";
    return queueTable(all.filter((x) => x.state !== "done" && x.state !== "dropped"), hidden);
  }

  async demand(): Promise<string> {
    return demandTable(this.d.metrics.metrics().demand);
  }

  async restartApproved(): Promise<boolean> {
    return this.d.restartApproved;
  }

  async requestGrant(i: { caller: string; grant: string; why: string; for?: string }): Promise<string> {
    return this.d.grants.ask(i.caller, i.grant, i.why, i.for);
  }

  async restartDaemon(): Promise<string> {
    if (!this.d.restartApproved) throw new Error(`${this.d.owner} has not said "restart"`);
    this.d.restart();
    return "restarting: the daemon saves its state and stops, and a new one restores you. Carry on after the restart.";
  }

  async planStart(i: { topic: string; file?: string }): Promise<string> {
    return this.d.planStart(i.topic, i.file);
  }

  async planSave(i: { text: string }): Promise<string> {
    return this.d.planSave(i.text);
  }

  async planDone(i: { force?: boolean }): Promise<string> {
    return this.d.planDone(!!i.force);
  }

  async prApproved(pr: number, repo?: string): Promise<boolean> {
    return this.d.approvedPrs.has(String(pr)) || (!!repo && this.d.approvedPrs.has(`${repo}#${pr}`));
  }

  /**
   * The project's `lgtm` action: "comment" posts "/lgtm" (the review-bot convention, default), "merge" squash-merges,
   * "off" refuses. Without `project`, a workspace with one project uses it; with several, all must agree.
   * An outward action: the guard may hold it. gh runs in the project folder, so it finds the repo without `repo`.
   */
  async lgtm(i: { pr: number; repo?: string; project?: string }): Promise<string> {
    const projects = this.d.config.workspace.projects;
    if (i.project && !projects[i.project]) return `unknown project "${i.project}"`;
    const names = i.project ? [i.project] : Object.keys(projects);
    const modes = new Set(names.map((n) => projects[n]!.lgtm));
    if (modes.size > 1) return `projects differ in their lgtm rule: give project (one of ${names.join(", ")})`;
    const mode = [...modes][0] ?? "comment";
    const where = i.project ?? (names.length === 1 ? names[0] : undefined);
    if (mode === "off") return `lgtm is off for ${where ? `project ${where}` : "this workspace"}. Tell ${this.d.owner} to merge or approve by hand.`;
    const wait = this.d.guard.check("lgtm", i);
    if (wait) return wait;
    const cwd = where ? expandPath(projects[where]!.folder, this.d.config.dir) : this.d.config.dir;
    const repo = i.repo ? ["--repo", i.repo] : [];
    // The owner's lgtm means "merge it". A draft never merges (policy bots skip it, gh refuses), so it becomes ready first.
    const isDraft = await this.exec(["gh", "pr", "view", String(i.pr), "--json", "isDraft", "--jq", ".isDraft", ...repo], cwd);
    let readied = false;
    if (isDraft.code === 0 && isDraft.out.trim() === "true") {
      const ready = await this.exec(["gh", "pr", "ready", String(i.pr), ...repo], cwd);
      if (ready.code !== 0) return `PR ${i.pr} is a draft and gh pr ready failed: ${(ready.err || ready.out).trim().slice(0, 2000)}`;
      readied = true;
    }
    const cmd = mode === "merge" ? ["gh", "pr", "merge", String(i.pr), "--squash", ...repo] : ["gh", "pr", "comment", String(i.pr), "--body", "/lgtm", ...repo];
    const r = await this.exec(cmd, cwd);
    if (r.code !== 0) return `${cmd.slice(0, 3).join(" ")} failed: ${(r.err || r.out).trim().slice(0, 2000)}`;
    this.d.approvedPrs.delete(String(i.pr));
    if (i.repo) this.d.approvedPrs.delete(`${i.repo}#${i.pr}`);
    this.d.save();
    return `${readied ? "marked the draft ready, then " : ""}${mode === "merge" ? "squash-merged" : "commented /lgtm on"} PR ${i.pr}${i.repo ? ` in ${i.repo}` : ""}`;
  }

  // ---- review -------------------------------------------------------------------------------------------------------

  async reviewRun(i: ReviewRunInput): Promise<string> {
    const taskId = i.task ?? (i.role === "worker" ? i.caller : undefined);
    const task = taskId ? this.d.tasks.get(taskId) : undefined;
    if (taskId && !task) return `unknown task ${taskId}`;
    if (task && !task.branch) return `task ${task.id} has no worktree: nothing to review`;
    if (!task && i.pr === undefined) return "give a task id or a PR number";
    for (const r of this.reviews.values()) if (r.label === (task?.id ?? `pr-${i.pr}`)) return `a review of ${r.label} runs already (${r.id})`;

    const project = task?.project;
    const all = this.d.router.candidates({ chain: "review", project });
    const usable = all.filter((c) => !this.d.router.blocked(c));
    const skipped = all.filter((c) => this.d.router.blocked(c)).map((c) => `${c.name} (${this.d.router.blocked(c)})`);
    if (!usable.length) return `no review model is usable now${skipped.length ? `: ${skipped.join(", ")}` : ""}`;

    const label = task?.id ?? `pr-${i.pr}`;
    const id = `rv-${label}-${crypto.randomUUID().slice(0, 4)}`.slice(0, 48);
    const cwd = task?.worktree ?? this.d.config.dir;
    const sha = task ? (await this.git(task.worktree, "rev-parse", "HEAD")).out.trim() : "";
    const later = task ? this.laterInstructions(task) : "";
    const change = task ? await this.taskChange(task, sha) : await this.prChange(i.pr!, i.repo);
    const request = [
      `[kmalu review ${id}]`,
      task
        ? [
            `Task ${task.id} in project ${task.project}.`,
            `Worktree: ${task.worktree}`,
            `Branch ${task.branch}, base ${task.base}.`,
            ...(sha
              ? [`Review commit ${sha}. The worker may keep committing while you read: judge only this commit, and read files with git -C ${task.worktree} show ${sha}:<path>.`]
              : []),
            `The committed change (also below): git -C ${task.worktree} diff $(git -C ${task.worktree} merge-base ${task.base} ${sha || "HEAD"})..${sha || "HEAD"}`,
            `and the uncommitted change (may move while you read): git -C ${task.worktree} diff ${sha || "HEAD"}`,
            "",
            "## Task brief",
            task.brief,
            ...(later ? [later] : []),
          ].join("\n")
        : `Review pull request #${i.pr}${i.repo ? ` in ${i.repo}` : ""}.`,
      change,
      i.pr !== undefined && task ? `Pull request: #${i.pr}` : "",
      i.notes ? `## Notes from ${i.caller}\n${i.notes}` : "",
    ].filter(Boolean).join("\n");
    const rec: ReviewRec = { id, caller: i.caller, label, reviewers: new Map(), panes: [], skipped, request, ...(sha ? { sha, task: task!.id } : {}) };
    this.reviews.set(id, rec);

    const runners = usable.map((c) => {
      const agent = `${id}-${c.spec.key}`.replace(/[^A-Za-z0-9._-]/g, "-");
      rec.reviewers.set(agent, { name: c.name });
      const model = c.spec.effort ? `${c.spec.key}:${c.spec.effort}` : c.spec.key;
      const runner = this.d.addAgent({ id: agent, role: "reviewer", cwd, assignment: { chain: "review", project, model } });
      this.d.workers.start(this.reviewerRun(agent, rec, project ?? "", new Date().toISOString(), task));
      return runner;
    });
    for (const runner of runners) {
      if (this.stopping) break;
      const pane = await this.openPane(this.tab("reviewer_tab", project ?? this.d.config.workspace.name), cwd, runner.id);
      if (pane && this.stopping) await this.herd?.closePane(pane);
      else if (pane) rec.panes.push(pane);
    }
    if (!this.stopping) {
      this.armTimer(rec);
      this.d.save();
      for (const runner of runners) runner.input(request, "kmalu");
    }
    const names = [...rec.reviewers.values()].map((r) => r.name).join(", ");
    return `review ${id} started with ${names}${skipped.length ? `; without ${skipped.join(", ")}` : ""}. The result comes as a message.`;
  }

  /**
   * The orchestrator's orders and answers to the task's worker since the task started, newest last. The brief is
   * written once; when the owner changes a requirement, the change reaches the worker as an order. Reviewers need it
   * too, or they judge the change against a requirement that no longer holds.
   */
  private laterInstructions(task: TaskRec): string {
    const orch = this.d.bus.orchestratorId;
    const msgs = this.d.bus.log.read().filter((e) => e.from === orch && e.to === task.id && (e.kind === "order" || e.kind === "answer") && e.at >= task.at);
    if (!msgs.length) return "";
    const MAX = 12;
    const shown = msgs.slice(-MAX).map((e) => `- ${e.at.slice(0, 16).replace("T", " ")} (${e.kind}): ${e.text.length > 3000 ? `${e.text.slice(0, 3000)} [cut]` : e.text}`);
    return [
      "",
      `## Later instructions from the orchestrator (newest last${msgs.length > MAX ? `; the last ${MAX} of ${msgs.length}` : ""})`,
      "They change the brief. Where they disagree with the brief or with each other, the newest one holds: judge the change against it, not against the older text.",
      ...shown,
    ].join("\n");
  }

  /**
   * The change itself, written into the review request. Reviewers may have only file-reading tools (no git, no gh, no
   * network), so the daemon runs git and gh for them. A long diff is cut; the file list is always whole.
   */
  private async taskChange(task: TaskRec, sha: string): Promise<string> {
    const head = sha || "HEAD";
    const mb = (await this.git(task.worktree, "merge-base", task.base, head)).out.trim();
    if (!mb) return `(kmalu could not find the merge base of ${task.base} and ${head}: read the change with your tools.)`;
    const stat = (await this.git(task.worktree, "diff", "--stat", `${mb}..${head}`)).out.trimEnd();
    const diff = (await this.git(task.worktree, "diff", `${mb}..${head}`)).out;
    const dirty = (await this.git(task.worktree, "diff", "HEAD")).out;
    return [
      `\n## The change (${mb.slice(0, 8)}..${head.slice(0, 8)}), from kmalu`,
      "kmalu ran git for you: the diff is below. Read other files only for context. A file on disk may be newer than",
      "the commit under review.",
      "",
      stat || "(no committed change)",
      diffBlock(diff),
      ...(dirty.trim() ? ["", "## Uncommitted change at the start of the review", diffBlock(dirty)] : []),
    ].join("\n");
  }

  private async prChange(pr: number, repo?: string): Promise<string> {
    const where = repo ? ["--repo", repo] : [];
    const view = await this.exec(["gh", "pr", "view", String(pr), "--json", "title,body,baseRefName,headRefName,headRefOid",
      "--template", "{{.title}}\n{{.headRefName}} -> {{.baseRefName}} at {{.headRefOid}}\n\n{{.body}}", ...where], this.d.config.dir);
    const diff = await this.exec(["gh", "pr", "diff", String(pr), ...where], this.d.config.dir);
    if (view.code !== 0 || diff.code !== 0) {
      const why = (view.code !== 0 ? view.err || view.out : diff.err || diff.out).trim().slice(0, 500);
      return `(kmalu could not read PR #${pr} with gh: ${why}. Read it with your tools if you can.)`;
    }
    return ["\n## The pull request, from kmalu", "kmalu ran gh for you: the PR text and diff are below.", "", clipText(view.out.trim(), 8000), "", diffBlock(diff.out)].join("\n");
  }

  /** A line for the summary when the task branch moved on after the commit the reviewers read. */
  private async movedSince(rec: ReviewRec): Promise<string> {
    if (!rec.sha || !rec.task) return "";
    const task = this.d.tasks.get(rec.task);
    if (!task || !existsSync(task.worktree)) return "";
    const head = (await this.git(task.worktree, "rev-parse", "HEAD")).out.trim();
    if (!head || head === rec.sha) return "";
    return `Note: this review read commit ${rec.sha.slice(0, 8)}. The branch is now at ${head.slice(0, 8)}: the newer commits were not reviewed. Run review_run again if they matter.`;
  }

  private armTimer(rec: ReviewRec) {
    const ms = this.d.opts.reviewTimeoutMs ?? 30 * 60_000;
    rec.timer = setTimeout(() => {
      for (const r of rec.reviewers.values()) if (!r.result && !r.error) r.error = `no report after ${Math.round(ms / 60_000)} min`;
      this.d.save();
      this.finishReview(rec);
    }, ms);
  }

  /** Open reviews for the daemon state. */
  snapshot(): SavedReview[] {
    return [...this.reviews.values()].map(({ timer: _timer, finishing: _finishing, reviewers, ...rest }) => ({ ...rest, reviewers: Object.fromEntries(reviewers) }));
  }

  /**
   * After a restart: pick up the reviews that were open. Their reviewer agents are already back (the daemon restores
   * them first). Reviews already known, or without any live reviewer, are not started again; the timeout starts over.
   */
  restoreReviews(saved: SavedReview[]) {
    for (const s of saved) {
      if (this.reviews.has(s.id)) continue;
      const rec: ReviewRec = { ...s, panes: [...s.panes], skipped: [...s.skipped], reviewers: new Map(Object.entries(s.reviewers).map(([k, v]) => [k, { ...v }])) };
      for (const [agent, r] of rec.reviewers) if (!r.result && !r.error && !this.d.runners.has(agent)) r.error = "lost in the restart";
      this.reviews.set(rec.id, rec);
      for (const [agent, r] of rec.reviewers) {
        if (r.result || r.error) continue;
        const runner = this.d.runners.get(agent)!;
        if (runner.store.read().some((e) => e.type === "user")) {
          this.d.bus.notice(agent, "kmalu restarted during the review. Finish it and send your `report`.");
        } else {
          runner.input(rec.request, "kmalu");
        }
      }
      const pending = [...rec.reviewers.values()].filter((r) => !r.result && !r.error).length;
      if (pending) {
        this.d.bus.notice(ORCH, `kmalu restarted; review ${rec.id} of ${rec.label} resumed (${pending} reviewer(s) still working).`);
        this.armTimer(rec);
      } else {
        this.finishReview(rec);
      }
    }
  }

  /** A reviewer reported (bus `report` event). */
  onReport(m: Message & { type: "report" }) {
    if (m.kind !== "done") return;
    const task = this.d.tasks.get(m.from);
    if (task && !task.reported) {
      task.reported = true;
      this.d.save();
    }
    for (const rec of this.reviews.values()) {
      const r = rec.reviewers.get(m.from);
      if (!r || r.result || r.error) continue;
      r.result = m.text;
      this.d.save();
      if ([...rec.reviewers.values()].every((x) => x.result || x.error)) this.finishReview(rec);
    }
  }

  /** An agent has no model left. A reviewer counts as failed. */
  agentFailed(id: string) {
    if (this.d.tasks.has(id)) this.d.queue.taskFailed(id);
    for (const rec of this.reviews.values()) {
      const r = rec.reviewers.get(id);
      if (!r || r.result || r.error) continue;
      r.error = MODEL_FAILED;
      this.d.save();
      if ([...rec.reviewers.values()].every((x) => x.result || x.error)) this.finishReview(rec);
      else if (!this.stopping) void this.d.removeAgent(id);
    }
  }

  private finishReview(rec: ReviewRec) {
    if (this.stopping || rec.finishing) return;
    clearTimeout(rec.timer);
    rec.finishing = this.completeReview(rec);
  }

  private async completeReview(rec: ReviewRec) {
    for (const agent of rec.reviewers.keys()) await this.d.removeAgent(agent);
    if (this.herd) for (const p of rec.panes) await this.herd.closePane(p);
    let text = summarizeReview(rec);
    const moved = await this.movedSince(rec);
    if (moved) text = `${text}\n${moved}`;
    this.reviews.delete(rec.id);
    if (this.d.bus.has(rec.caller)) this.d.bus.notice(rec.caller, text);
    if (rec.caller !== ORCH && this.d.bus.has(ORCH)) {
      const head = text.split("\n").slice(0, 2).join("\n");
      this.d.bus.notice(ORCH, `${head}\n(full result sent to ${rec.caller})`);
    }
    this.d.save();
  }

  /** Cancel timers and let any in-flight completion finish before releasing the daemon lock. */
  async stopAll() {
    this.stopping = true;
    for (const r of this.reviews.values()) clearTimeout(r.timer);
    await Promise.all([...this.reviews.values()].map((r) => r.finishing));
  }
}

function parseResult(text: string): { verdict?: string; summary?: string; findings: Finding[] } | undefined {
  const raw = text.trim().replace(/^```(?:json)?\s*|\s*```\s*$/g, "");
  try {
    const j = JSON.parse(raw);
    return { verdict: j.verdict, summary: j.summary, findings: Array.isArray(j.findings) ? j.findings : [] };
  } catch {
    return undefined;
  }
}

export function summarizeReview(rec: Pick<ReviewRec, "id" | "label" | "reviewers" | "skipped">): string {
  const lines: string[] = [];
  let approved = 0;
  let total = 0;
  const body: string[] = [];
  for (const [agent, r] of rec.reviewers) {
    total++;
    if (r.error) {
      lines.push(`- ${r.name}: ERROR (${r.error})`);
      continue;
    }
    const p = parseResult(r.result ?? "");
    if (!p) {
      lines.push(`- ${r.name}: report (not JSON)`);
      body.push(`## ${r.name}\n${r.result}`);
      continue;
    }
    const serious = p.findings.some((f) => f.severity === "blocker" || f.severity === "major");
    const ok = p.verdict === "approve" && !serious;
    if (ok) approved++;
    lines.push(`- ${r.name}: ${ok ? "APPROVED" : "CHANGES REQUESTED"}${p.summary ? `: ${p.summary}` : ""}`);
    if (p.findings.length) {
      body.push(
        `## ${r.name}\n${p.findings
          .map((f, i) => {
            const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
            return `- ${agent.split("-").at(-1)}-${i + 1} [${f.severity ?? "?"}] ${f.title ?? ""}${where}${f.detail ? `\n  ${f.detail}` : ""}${f.suggestion ? `\n  Fix: ${f.suggestion}` : ""}`;
          })
          .join("\n")}`,
      );
    }
  }
  const verdict = approved === total ? "ALL APPROVED" : "CHANGES REQUESTED or ERRORS";
  const without = rec.skipped.length ? ` Ran without ${rec.skipped.join(", ")}.` : "";
  return [`[review ${rec.id} of ${rec.label}] ${verdict}: ${approved}/${total} approved.${without}`, ...lines, "", ...body].join("\n").trim();
}

/**
 * A failed-jobs log (`gh run view --log-failed`) cut down for a model: each line loses its "job<TAB>step<TAB>timestamp"
 * prefix, the lines that name a failure come first (at most 40), then the last `tail` lines.
 */
export function failedLog(raw: string, tail: number): string {
  const lines = raw.split("\n").map((line) => {
    const parts = line.split("\t");
    const text = parts.length >= 3 ? parts.slice(2).join("\t") : line;
    return text.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
  }).filter(Boolean);
  if (!lines.length) return "(no failed job log: the run passed, is still running, or GitHub has no log yet)";
  const failing = lines.filter((l) => !/^\((pass|skip|todo)\)/.test(l) && (/\(fail\)|##\[error\]|✗/i.test(l) || /\bFAIL\b|\b[Ee]rror:|\bExpected\b|\bReceived\b/.test(l))).slice(0, 40);
  const out = [
    ...(failing.length ? ["== failing lines ==", ...failing, ""] : []),
    `== last ${Math.min(tail, lines.length)} of ${lines.length} lines ==`,
    ...lines.slice(-tail),
  ];
  return clip(out.join("\n"));
}
