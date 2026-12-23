// herdr is only for panes now: kmalu runs the agents itself. A pane shows `kmalu view <agent>`.

/** What the daemon needs from herdr. Tests use a fake. */
export interface Herd {
  /** Open a new pane in the tab with this label (the tab is made if needed) and run `command` in it. Returns the pane id. */
  openPane(tab: string, cwd: string, command: string[]): Promise<string>;
  /** Close a pane. No error if it is already gone. */
  closePane(paneId: string): Promise<void>;
}

export class HerdrError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message);
  }
}

const CALL_TIMEOUT = 20_000;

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

/** The real herdr, in one herdr workspace (the one `kmalu start` ran in). */
export class RealHerd implements Herd {
  constructor(readonly workspace: string) {}

  /** The herdr workspace of this process, or null when it does not run inside a herdr pane. */
  static fromEnv(env = process.env): RealHerd | null {
    return env.HERDR_ENV === "1" && env.HERDR_WORKSPACE_ID ? new RealHerd(env.HERDR_WORKSPACE_ID) : null;
  }

  async openPane(tab: string, cwd: string, command: string[]): Promise<string> {
    const pane = await this.newPaneInTab(tab, cwd);
    await herdr(["pane", "run", pane, command.map(shellQuote).join(" ")]);
    return pane;
  }

  async closePane(paneId: string): Promise<void> {
    try {
      await herdr(["pane", "close", paneId]);
    } catch {
      // already gone
    }
  }

  /** A fresh shell pane in the tab: split the biggest pane, right if wide, down if tall. */
  private async newPaneInTab(label: string, cwd: string): Promise<string> {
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
