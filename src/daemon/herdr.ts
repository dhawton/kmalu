// herdr is only for panes now: kmalu runs the agents itself. A pane shows `kmalu view <agent>`.

/** What the daemon needs from herdr. Tests use a fake. */
export interface Herd {
  /** Open a new pane in the tab with this label (the tab is made if needed) and run `command` in it. Returns the pane id. */
  openPane(tab: string, cwd: string, command: string[]): Promise<string>;
  /** Close a pane. No error if it is already gone. */
  closePane(paneId: string): Promise<void>;
  /** Where the herd sends its one-line notices (the daemon sets this). */
  setNotice?(notice: (text: string) => void): void;
}

export class HerdrError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message);
  }
}

const CALL_TIMEOUT = 20_000;

/** Runs one herdr command and returns its `result`. Tests give a fake. */
export type HerdrRun = (args: string[]) => Promise<any>;

async function herdr(args: string[]): Promise<any> {
  const proc = Bun.spawn(["herdr", ...args], { stdout: "pipe", stderr: "pipe", timeout: CALL_TIMEOUT });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) {
    const raw = (err || out).trim();
    throw new HerdrError(`herdr ${args.slice(0, 2).join(" ")} failed (exit ${exit}): ${raw.slice(0, 500)}`, raw.match(/"code"\s*:\s*"([^"]+)"/)?.[1]);
  }
  const text = out.trim();
  if (!text) return null;
  try {
    const json = JSON.parse(text);
    return json.result ?? json;
  } catch {
    return text;
  }
}

/** Quote one word for a POSIX shell. */
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Where the daemon runs, for a workspace kmalu must make itself. */
export interface HerdHome {
  /** The daemon's directory: the cwd of a new workspace. */
  dir: string;
  /** The kmalu workspace name: a new herdr workspace gets the label "kmalu <name>" when the first one had none. */
  name: string;
}

/**
 * The real herdr, in one herdr workspace (the one `kmalu start` ran in).
 *
 * herdr workspace ids are not stable: when a workspace closes or the herdr server restarts, its id is gone, and later
 * herdr can give the same id to another workspace. So kmalu remembers the label of its workspace too, and the label is
 * what counts. The rule, before each new pane:
 *   - `workspace get <id>`: if the id still exists and has our label, use it;
 *   - else (id gone, or the id now has another label) resolve again: the one workspace with our label, else a new one;
 *   - a herdr call that still says `workspace_not_found` resolves once more and retries once. No more: one retry.
 * A new id sends one notice. Pane ids of the old workspace are dead with it: the herd never closes them, because the
 * old id can name another workspace now.
 */
export class RealHerd implements Herd {
  private label: string | undefined;
  private resolving: Promise<void> | null = null;
  /** Workspace ids we left. Their panes are not ours any more. */
  private readonly left = new Set<string>();
  private notice: (text: string) => void = (text) => console.error(text);
  private readonly run: HerdrRun;

  constructor(
    public workspace: string,
    private readonly home: HerdHome,
    o: { label?: string; run?: HerdrRun } = {},
  ) {
    this.label = o.label || undefined;
    this.run = o.run ?? herdr;
  }

  /**
   * The herdr workspace of this process, or null when it does not run inside a herdr pane. Reads the workspace's label
   * now, while the id is surely good.
   */
  static async fromEnv(home: HerdHome, env = process.env, run: HerdrRun = herdr): Promise<RealHerd | null> {
    if (env.HERDR_ENV !== "1" || !env.HERDR_WORKSPACE_ID) return null;
    const id = env.HERDR_WORKSPACE_ID;
    let label: string | undefined;
    try {
      label = (await run(["workspace", "get", id]))?.workspace?.label;
    } catch {
      // no label: kmalu makes its own workspace if this one goes
    }
    return new RealHerd(id, home, { label, run });
  }

  setNotice(notice: (text: string) => void) {
    this.notice = notice;
  }

  /** The label kmalu looks for and gives: the first workspace's, else "kmalu <name>". */
  private get wanted() {
    return this.label ?? `kmalu ${this.home.name}`;
  }

  async openPane(tab: string, cwd: string, command: string[]): Promise<string> {
    let resolved = await this.check();
    for (;;) {
      try {
        const pane = await this.newPaneInTab(tab, cwd);
        await this.run(["pane", "run", pane, command.map(shellQuote).join(" ")]);
        return pane;
      } catch (e) {
        if (resolved || !(e instanceof HerdrError) || e.code !== "workspace_not_found") throw e;
        await this.resolve(this.workspace);
        resolved = true;
      }
    }
  }

  async closePane(paneId: string): Promise<void> {
    if (this.left.has(paneId.split(":")[0]!)) return; // dead with its workspace; the id may name another pane now
    try {
      await this.run(["pane", "close", paneId]);
    } catch {
      // already gone
    }
  }

  /** Make sure the saved id is still our workspace. True if it had to resolve again. */
  private async check(): Promise<boolean> {
    const was = this.workspace;
    let ok: boolean;
    try {
      const label: string | undefined = (await this.run(["workspace", "get", was]))?.workspace?.label;
      // With no saved label there is nothing to compare: an id that exists is good.
      ok = this.label === undefined || label === this.label;
    } catch (e) {
      if (!(e instanceof HerdrError) || e.code !== "workspace_not_found") throw e;
      ok = false;
    }
    if (ok) return false;
    await this.resolve(was);
    return true;
  }

  /** Find our workspace again: the one with our label, else a new one. One at a time; a caller that waited reuses the answer. */
  private async resolve(was: string): Promise<void> {
    while (this.resolving) await this.resolving;
    if (this.workspace !== was) return; // another call resolved it
    this.resolving = (async () => {
      const label = this.wanted;
      const list: { workspace_id: string; label?: string }[] = (await this.run(["workspace", "list"]))?.workspaces ?? [];
      const same = list.filter((w) => w.label === label && w.workspace_id !== was);
      let id = same.length === 1 ? same[0]!.workspace_id : undefined;
      if (!id) {
        const r = await this.run(["workspace", "create", "--label", label, "--cwd", this.home.dir, "--no-focus"]);
        id = r?.workspace?.workspace_id;
        if (!id) throw new HerdrError(`herdr workspace create returned no workspace`, undefined);
      }
      this.left.add(was);
      this.left.delete(id);
      this.workspace = id;
      this.label = label;
      this.notice(`kmalu: herdr workspace ${was} is gone, now ${id} (${label})`);
    })();
    try {
      await this.resolving;
    } finally {
      this.resolving = null;
    }
  }

  /** A fresh shell pane in the tab: split the biggest pane, right if wide, down if tall. */
  private async newPaneInTab(label: string, cwd: string): Promise<string> {
    const herdr = this.run;
    const tabs: { tab_id: string; label: string }[] = (await herdr(["tab", "list", "--workspace", this.workspace]))?.tabs ?? [];
    const tab = tabs.find((t) => t.label === label);
    if (!tab) {
      const r = await herdr(["tab", "create", "--workspace", this.workspace, "--cwd", cwd, "--label", label, "--no-focus"]);
      const id = r?.root_pane?.pane_id;
      if (!id) throw new HerdrError(`tab create returned no root pane`, undefined);
      return id;
    }
    const panes: { pane_id: string; tab_id: string }[] = (await herdr(["pane", "list", "--workspace", this.workspace]))?.panes ?? [];
    const first = panes.find((p) => p.tab_id === tab.tab_id);
    if (!first) throw new HerdrError(`tab "${label}" has no panes`, undefined);
    const layout = (await herdr(["pane", "layout", "--pane", first.pane_id]))?.layout;
    const rects: { pane_id: string; rect: { width: number; height: number } }[] = layout?.panes ?? [];
    const biggest = rects.reduce((a, b) => (b.rect.width * b.rect.height > a.rect.width * a.rect.height ? b : a), rects[0]!);
    // Terminal cells are about twice as tall as wide.
    const direction = biggest.rect.width >= biggest.rect.height * 2.2 ? "right" : "down";
    const r = await herdr(["pane", "split", biggest.pane_id, "--direction", direction, "--cwd", cwd, "--no-focus"]);
    const id = r?.pane?.pane_id;
    if (!id) throw new HerdrError(`pane split returned no pane`, undefined);
    return id;
  }
}

/** A herd that records calls, for tests. */
export class FakeHerd implements Herd {
  readonly opened: { pane: string; tab: string; cwd: string; command: string[] }[] = [];
  readonly closed: string[] = [];
  private n = 0;

  async openPane(tab: string, cwd: string, command: string[]) {
    const pane = `p${++this.n}`;
    this.opened.push({ pane, tab, cwd, command });
    return pane;
  }

  async closePane(paneId: string) {
    this.closed.push(paneId);
  }

  /** Panes still open. */
  get open() {
    return this.opened.filter((p) => !this.closed.includes(p.pane));
  }
}
