import { describe, expect, test } from "bun:test";
import { HerdrError, RealHerd } from "./herdr";

type Ws = { workspace_id: string; label: string; tabs: { tab_id: string; label: string }[]; panes: { pane_id: string; tab_id: string }[] };

/** A fake herdr server: workspaces, tabs and panes in memory, and a log of every call. */
function fakeHerdr(start: { id: string; label: string }[]) {
  const ws = new Map<string, Ws>(start.map((w) => [w.id, { workspace_id: w.id, label: w.label, tabs: [], panes: [] }]));
  const calls: string[][] = [];
  let next = 10;
  const notFound = (id: string) => new HerdrError(`workspace ${id} not found`, "workspace_not_found");
  const get = (id: string) => {
    const w = ws.get(id);
    if (!w) throw notFound(id);
    return w;
  };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]!;
  const newPane = (w: Ws, tab: string) => {
    const pane = { pane_id: `${w.workspace_id}:p${next++}`, tab_id: tab };
    w.panes.push(pane);
    return pane;
  };
  const run = async (args: string[]): Promise<any> => {
    calls.push(args);
    const [a, b] = args;
    if (a === "workspace" && b === "get") return { workspace: get(args[2]!) };
    if (a === "workspace" && b === "list") return { workspaces: [...ws.values()].map(({ workspace_id, label }) => ({ workspace_id, label })) };
    if (a === "workspace" && b === "create") {
      const w: Ws = { workspace_id: `w${next++}`, label: flag(args, "--label"), tabs: [], panes: [] };
      ws.set(w.workspace_id, w);
      return { workspace: { workspace_id: w.workspace_id, label: w.label } };
    }
    if (a === "tab" && b === "list") return { tabs: get(flag(args, "--workspace")).tabs };
    if (a === "tab" && b === "create") {
      const w = get(flag(args, "--workspace"));
      const tab = { tab_id: `${w.workspace_id}:t${next++}`, label: flag(args, "--label") };
      w.tabs.push(tab);
      return { tab, root_pane: newPane(w, tab.tab_id) };
    }
    if (a === "pane" && b === "list") return { panes: get(flag(args, "--workspace")).panes };
    if (a === "pane" && b === "layout") return { layout: { panes: [{ pane_id: flag(args, "--pane"), rect: { width: 200, height: 50 } }] } };
    if (a === "pane" && b === "split") {
      const w = get(args[2]!.split(":")[0]!);
      return { pane: newPane(w, w.panes.find((p) => p.pane_id === args[2])!.tab_id) };
    }
    if (a === "pane" && (b === "run" || b === "close")) return null;
    throw new Error(`fake herdr: unknown call ${args.join(" ")}`);
  };
  return { ws, calls, run };
}

const home = { dir: "/work/ws", name: "demo" };

async function herd(h: ReturnType<typeof fakeHerdr>, id = "w1") {
  const notices: string[] = [];
  const r = (await RealHerd.fromEnv(home, { HERDR_ENV: "1", HERDR_WORKSPACE_ID: id }, h.run))!;
  r.setNotice((t) => notices.push(t));
  return { r, notices };
}

describe("RealHerd: a herdr workspace that is gone", () => {
  test("outside herdr there is no herd", async () => {
    expect(await RealHerd.fromEnv(home, {}, fakeHerdr([]).run)).toBeNull();
  });

  test("a good id is used as it is, with no notice", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    const pane = await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    expect(pane.startsWith("w1:")).toBe(true);
    expect(r.workspace).toBe("w1");
    expect(notices).toEqual([]);
  });

  test("gone id: the one workspace with the saved label is used", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }, { id: "w2", label: "other" }]);
    const { r, notices } = await herd(h);
    h.ws.delete("w1");
    h.ws.set("w4", { workspace_id: "w4", label: "main", tabs: [], panes: [] });
    const pane = await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    expect(pane.startsWith("w4:")).toBe(true);
    expect(r.workspace).toBe("w4");
    expect(notices).toEqual(["kmalu: herdr workspace w1 is gone, now w4 (main)"]);
    expect(h.calls.some((c) => c[1] === "create" && c[0] === "workspace")).toBe(false);
  });

  test("gone id and no workspace with the label: kmalu makes one, once", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    h.ws.delete("w1");
    await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    const created = h.calls.filter((c) => c[0] === "workspace" && c[1] === "create");
    expect(created).toEqual([["workspace", "create", "--label", "main", "--cwd", "/work/ws", "--no-focus"]]);
    expect(notices).toEqual([`kmalu: herdr workspace w1 is gone, now ${r.workspace} (main)`]);
    // The next pane goes to the same new workspace: no second create, no second notice.
    await r.openPane("app Work", "/wt", ["kmalu", "view", "b"]);
    expect(h.calls.filter((c) => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  test("two workspaces with the label: not a clear match, so kmalu makes its own", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }, { id: "w2", label: "main" }, { id: "w3", label: "main" }]);
    const { r } = await herd(h);
    h.ws.delete("w1");
    await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    expect(h.calls.filter((c) => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
  });

  test("first workspace had no label: the new one is 'kmalu <name>'", async () => {
    const h = fakeHerdr([{ id: "w1", label: "" }]);
    const { r, notices } = await herd(h);
    h.ws.delete("w1");
    await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    expect(notices).toEqual([`kmalu: herdr workspace w1 is gone, now ${r.workspace} (kmalu demo)`]);
  });

  test("reused id: the id now names a workspace with another label, so kmalu resolves again", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    // herdr restarted: w1 is now someone else's workspace, ours came back as w5.
    h.ws.set("w1", { workspace_id: "w1", label: "notes", tabs: [], panes: [] });
    h.ws.set("w5", { workspace_id: "w5", label: "main", tabs: [], panes: [] });
    const pane = await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    expect(pane.startsWith("w5:")).toBe(true);
    expect(h.ws.get("w1")!.tabs).toEqual([]);
    expect(notices).toEqual(["kmalu: herdr workspace w1 is gone, now w5 (main)"]);
  });

  test("panes of the left workspace are never closed: the old id may name another workspace", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r } = await herd(h);
    const old = await r.openPane("app Work", "/wt", ["kmalu", "view", "a"]);
    h.ws.delete("w1");
    const fresh = await r.openPane("app Work", "/wt", ["kmalu", "view", "b"]);
    await r.closePane(old);
    await r.closePane(fresh);
    expect(h.calls.filter((c) => c[0] === "pane" && c[1] === "close")).toEqual([["pane", "close", fresh]]);
  });

  test("workspace_not_found after the check: one resolve, one retry, then the error", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    // herdr says the workspace exists but every tab call says it is gone: kmalu must not loop.
    const run = h.run;
    (r as unknown as { run: typeof run }).run = async (args) => {
      if (args[0] === "tab" && args[1] === "list") {
        h.calls.push(args);
        throw new HerdrError("workspace not found", "workspace_not_found");
      }
      return run(args);
    };
    await expect(r.openPane("app Work", "/wt", ["kmalu", "view", "a"])).rejects.toThrow("workspace not found");
    expect(h.calls.filter((c) => c[0] === "tab" && c[1] === "list")).toHaveLength(2);
    expect(h.calls.filter((c) => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  test("a gone id found by the check is not resolved a second time in the same call", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r } = await herd(h);
    h.ws.delete("w1");
    const run = h.run;
    (r as unknown as { run: typeof run }).run = async (args) => {
      if (args[0] === "tab" && args[1] === "list") {
        h.calls.push(args);
        throw new HerdrError("workspace not found", "workspace_not_found");
      }
      return run(args);
    };
    await expect(r.openPane("app Work", "/wt", ["kmalu", "view", "a"])).rejects.toThrow();
    expect(h.calls.filter((c) => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(h.calls.filter((c) => c[0] === "tab" && c[1] === "list")).toHaveLength(1);
  });

  test("two panes at once while the id is gone: one new workspace, one notice", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    h.ws.delete("w1");
    await Promise.all([r.openPane("app Reviewer", "/wt", ["kmalu", "view", "a"]), r.openPane("app Reviewer", "/wt", ["kmalu", "view", "b"])]);
    expect(h.calls.filter((c) => c[0] === "workspace" && c[1] === "create")).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  test("other herdr errors are not hidden", async () => {
    const h = fakeHerdr([{ id: "w1", label: "main" }]);
    const { r, notices } = await herd(h);
    const run = h.run;
    (r as unknown as { run: typeof run }).run = async (args) => {
      if (args[0] === "tab" && args[1] === "list") throw new HerdrError("server busy", "busy");
      return run(args);
    };
    await expect(r.openPane("app Work", "/wt", ["kmalu", "view", "a"])).rejects.toThrow("server busy");
    expect(notices).toEqual([]);
  });
});
