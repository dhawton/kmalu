// Intake: the daemon runs the [[intake]] GitHub searches at start, every 5 minutes and on `intake_refresh`. The merged
// results go to the web page (`intake` push, `status`) and to the orchestrator (`intake_list`). A failed poll keeps
// the old items and sets `error`; intake never stops the daemon.
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Config } from "../config";
import type { IntakeItem, IntakeState, ProjectRepos } from "../daemon/protocol";
import { oneLine, searchAll, toItem, type Exec, type IntakeSource } from "./github";
import { projectOf, projectRepos } from "./repos";

export const POLL_MS = 5 * 60_000;

export interface IntakeOptions {
  config: Config;
  /** `.kmalu/projects.json` */
  file: string;
  source: IntakeSource;
  /** Runs git (for the origin remotes). */
  exec: Exec;
  /** Poll period. Default 5 minutes. 0: no timer (start and `refresh` still poll). */
  intervalMs?: number;
  /** Called after each poll (good or failed). */
  onChange(state: IntakeState): void;
  /** Runs in each poll, after the searches and before onChange, also without [[intake]] blocks. Errors are logged. */
  afterPoll?(): Promise<void>;
  log?(line: string): void;
  now?(): Date;
}

interface SavedFile {
  v: 1;
  projects: ProjectRepos[];
  intake: IntakeState;
  pinned?: string[];
}

/** Sort order: assigned to the viewer, then needs the viewer, then updated (newest first). */
export function sortItems(items: IntakeItem[]): IntakeItem[] {
  return items.sort(
    (a, b) =>
      Number(b.assignedToMe) - Number(a.assignedToMe) ||
      Number(!!b.needsMe) - Number(!!a.needsMe) ||
      Date.parse(b.updated || "0") - Date.parse(a.updated || "0") ||
      a.url.localeCompare(b.url),
  );
}

export class Intake {
  state: IntakeState = { items: [] };
  projects: ProjectRepos[];
  private timer?: ReturnType<typeof setInterval>;
  private retained = new Map<string, ProjectRepos>();
  private running?: Promise<void>;
  private stopped = false;
  private pinned = new Set<string>();

  constructor(private o: IntakeOptions) {
    this.projects = Object.keys(o.config.workspace.projects).map((name) => ({ name, repos: [] }));
    this.load();
    if (!this.blocks.length) this.state = { items: [] };
  }

  private get blocks() {
    return this.o.config.workspace.intake;
  }

  /** Find the project repos, poll once (if there are blocks) and start the timer. */
  start(): void {
    void this.refresh();
    const every = this.o.intervalMs ?? POLL_MS;
    if (this.blocks.length && every > 0) this.timer = setInterval(() => void this.refresh(), every);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Poll now. A poll that runs already is joined, not doubled. Never throws. */
  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.running ??= this.poll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Publish the repos discovered during /reload. A poll for the old registry must not overwrite them. */
  setProjects(projects: ProjectRepos[], retained = this.retained) {
    const items = this.assignProjects(this.state.items, projects);
    this.projects = projects;
    this.retained = retained;
    this.state = { ...this.state, items };
    this.save();
  }

  private assignProjects(items: IntakeItem[], projects = this.projects) {
    return items.map((item) => this.pinned.has(item.url) ? item : { ...item, project: projectOf(projects, item.repo) });
  }

  private async poll() {
    const registry = this.o.config.workspace.projects;
    try {
      const projects = await projectRepos(this.o.config, this.o.exec, { retained: this.retained });
      if (this.stopped) return;
      if (registry === this.o.config.workspace.projects && JSON.stringify(projects) !== JSON.stringify(this.projects)) {
        this.setProjects(projects);
      }
      if (!this.blocks.length) {
        return await this.after();
      }
    } catch (e) {
      this.o.log?.(`kmalu intake: could not read the project remotes: ${(e as Error).message}`);
      if (!this.blocks.length) return await this.after();
    }
    let next: IntakeState;
    try {
      const { items, pinned } = await this.fetchAll();
      if (this.stopped) return;
      // A reload can finish between two searches. Resolve every unpinned item against the same current map.
      this.pinned = pinned;
      next = { fetched: (this.o.now?.() ?? new Date()).toISOString(), items: this.assignProjects(items) };
    } catch (e) {
      next = { ...this.state, error: oneLine((e as Error).message ?? String(e)) };
      this.o.log?.(`kmalu intake: ${next.error}`);
    }
    if (this.stopped) return;
    this.state = next;
    this.save();
    await this.after();
    if (this.stopped) return;
    this.o.onChange(this.state);
  }

  private async after() {
    if (this.stopped || !this.o.afterPoll) return;
    try {
      await this.o.afterPoll();
    } catch (e) {
      this.o.log?.(`kmalu intake: ${oneLine((e as Error).message ?? String(e))}`);
    }
  }

  private async fetchAll() {
    const byUrl = new Map<string, IntakeItem>();
    const pinned = new Set<string>();
    for (const b of this.blocks) {
      const { viewer, nodes } = await searchAll(this.o.source, b.query);
      for (const n of nodes) {
        const item = toItem(n, viewer);
        if (!item) continue;
        const prev = byUrl.get(item.url);
        if (!prev) {
          byUrl.set(item.url, { ...item, project: b.project ?? "" });
          if (b.project) pinned.add(item.url);
        } else if (b.project && !pinned.has(item.url)) {
          prev.project = b.project;
          pinned.add(item.url);
        }
      }
    }
    return { items: sortItems([...byUrl.values()]), pinned };
  }

  private load() {
    let saved: Partial<SavedFile>;
    try {
      saved = JSON.parse(readFileSync(this.o.file, "utf8")) as Partial<SavedFile>;
    } catch {
      return;
    }
    if (saved?.intake && Array.isArray(saved.intake.items)) this.state = saved.intake;
    if (Array.isArray(saved?.pinned)) this.pinned = new Set(saved.pinned);
    else {
      // Older caches lack pin metadata. Preserve possible explicit pins until the next successful poll.
      const pinnedProjects = new Set(this.blocks.map((b) => b.project).filter(Boolean));
      for (const item of this.state.items) if (pinnedProjects.has(item.project)) this.pinned.add(item.url);
    }
    if (Array.isArray(saved?.projects)) {
      const repos = new Map(saved.projects.map((p) => [p.name, p.repos]));
      this.projects = this.projects.map((p) => ({ name: p.name, repos: Array.isArray(repos.get(p.name)) ? repos.get(p.name)! : [] }));
    }
  }

  private save() {
    const data: SavedFile = { v: 1, projects: this.projects, intake: this.state, pinned: [...this.pinned] };
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.o.file);
    } catch (e) {
      this.o.log?.(`kmalu intake: could not save ${this.o.file}: ${(e as Error).message}`);
    }
  }

  /** The `intake_list` text: one line per item (kind, repo#number, title, flags). Never a body. */
  list(filter: { project?: string; kind?: "issue" | "pr" } = {}): string {
    if (!this.blocks.length) return "No GitHub intake: kmalu.toml has no [[intake]] blocks.";
    const head = this.state.fetched ? `GitHub data from ${this.state.fetched}.` : "No GitHub data yet.";
    const err = this.state.error ? ` Last poll failed: ${this.state.error}` : "";
    const items = this.state.items.filter(
      (i) => (filter.project === undefined || i.project === filter.project) && (!filter.kind || i.kind === filter.kind),
    );
    if (!items.length) return `${head}${err}\n(no items)`;
    const max = 100;
    const rows = items.slice(0, max).map((i) => {
      const title = i.title.length > 100 ? `${i.title.slice(0, 99)}…` : i.title;
      const flags = itemFlags(i);
      return `${i.kind.padEnd(5)} ${`${i.repo}#${i.number}`.padEnd(30)} ${i.project || "-"}  ${title}${flags.length ? `  [${flags.join(", ")}]` : ""}`;
    });
    const more = items.length > max ? `\n(${items.length - max} more. Filter with project or kind.)` : "";
    return `${head}${err}\n${rows.join("\n")}${more}`;
  }
}

function itemFlags(i: IntakeItem): string[] {
  const f: string[] = [];
  if (i.assignedToMe) f.push("assigned to you");
  if (i.needsMe === "review") f.push("your review asked");
  if (i.needsMe === "lgtm") f.push("ready for your lgtm");
  if (i.draft) f.push("draft");
  if (i.ci && i.ci !== "none") f.push(`ci ${i.ci}`);
  if (i.review && i.review !== "none") f.push(i.review.replace("_", " "));
  if (i.mergeable === "no") f.push("conflicts");
  return f;
}
