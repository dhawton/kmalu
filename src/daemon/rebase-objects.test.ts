import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Exec } from "./host";
import { fetchForRebase } from "./rebase-objects";

const env = {
  PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "test", GIT_COMMITTER_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_EMAIL: "test@example.com",
};
const exec: Exec = async (cmd, cwd) => {
  const r = Bun.spawnSync(cmd, { cwd, env });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
function git(cwd: string, ...args: string[]) {
  const checkout = args[0] === "clone" || args[0] === "worktree";
  const r = Bun.spawnSync(["git", ...(checkout ? [] : ["--no-lazy-fetch"]), ...args], { cwd, env });
  if (!r.success) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
function commit(cwd: string, file: string, value: string) {
  writeFileSync(join(cwd, file), value);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", value);
  return git(cwd, "rev-parse", `HEAD:${file}`);
}

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fixture(...options: string[]) {
  dir = mkdtempSync(join(tmpdir(), "rebase-"));
  const origin = join(dir, "origin"), repo = join(dir, "repo"), wt = join(dir, "worker");
  git(dir, "init", "-q", "-b", "main", origin);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  if (options.includes("--sparse")) {
    for (let i = 0; i < 1100; i++) {
      const subdir = join(origin, "outside", String(i));
      mkdirSync(subdir, { recursive: true });
      writeFileSync(join(subdir, "file"), String(i));
    }
    git(origin, "add", "outside");
  }
  const old = commit(origin, "a", "outside range");
  const base = commit(origin, "a", "base\n1\n2\n3\nend\n");
  git(origin, "switch", "-qc", "topic");
  commit(origin, "a", "topic\n1\n2\n3\nend\n");
  git(origin, "switch", "-q", "main");
  commit(origin, "a", "base\n1\n2\n3\nmain\n");
  git(dir, "clone", "-q", ...options, pathToFileURL(origin).href, repo);
  git(repo, "worktree", "add", "-qb", "kmalu/test", wt, "origin/topic");
  const middle = commit(origin, "b", "intermediate");
  const tip = commit(origin, "b", "new");
  // Reachability bitmaps let a server omit missing objects reachable from the client's commits.
  if (options.some(arg => arg.startsWith("--filter="))) git(origin, "repack", "-adb");
  const present = (id: string) => Bun.spawnSync(["git", "--no-lazy-fetch", "cat-file", "-e", id], { cwd: wt, env }).success;
  return { repo, origin, wt, present, old, base, middle, tip, task: { repo, branch: "kmalu/test", base: "origin/main" } };
}

test("a filtered fetch leaves blobs missing, including the merge base. Prepare both sides and rebase offline", async () => {
  const { repo, wt, origin, present, old, base, middle, tip, task } = fixture("--filter=blob:none");
  git(repo, "fetch", "--prune", "origin");
  expect([base, middle, tip].map(present)).toEqual([false, false, false]);
  const failure = await exec(["git", "--no-lazy-fetch", "rebase", "origin/main"], wt);
  expect(failure.code).not.toBe(0);
  expect([base, middle, tip].some(id => failure.err.includes(id))).toBe(true);
  const before = git(wt, "rev-parse", "HEAD");
  expect(await fetchForRebase(exec, task)).toContain("fetched origin");
  expect(git(wt, "rev-parse", "HEAD")).toBe(before);
  expect([base, middle, tip, old].map(present)).toEqual([true, true, true, false]);
  expect(git(repo, "config", "remote.origin.partialclonefilter")).toBe("blob:none");
  renameSync(origin, origin + "-offline");
  git(wt, "rebase", "origin/main");
  expect(git(wt, "show", "HEAD:a")).toBe("topic\n1\n2\n3\nmain");
  expect(git(wt, "show", "HEAD:b")).toBe("new");
});

test.each(["unfiltered", "blob:none"])("shallow %s clone requires owner action only when ancestry is missing", async filter => {
  const { repo, wt, task, origin } = fixture("--depth=1", "--no-single-branch", ...(filter === "unfiltered" ? [] : ["--filter=blob:none"]));
  expect(await fetchForRebase(exec, task)).toContain("shallow history");
  expect(git(repo, "rev-parse", "--is-shallow-repository")).toBe("true");
  git(wt, "switch", "-qc", "kmalu/local", "main");
  commit(wt, "local", "local");
  expect(await fetchForRebase(exec, { ...task, branch: "kmalu/local" })).toContain("fetched origin");
  renameSync(origin, origin + "-offline");
  git(wt, "rebase", "origin/main");
  expect(git(wt, "show", "HEAD:b")).toBe("new");
});

test("full clone needs only the normal fetch and leaves dirty files and other branches alone", async () => {
  const { repo, wt, task } = fixture();
  writeFileSync(join(wt, "a"), "dirty");
  const before = git(repo, "rev-parse", "main");
  const calls: string[][] = [];
  const record: Exec = (cmd, cwd) => {
    expect(cwd).toBe(repo);
    calls.push(cmd);
    return exec(cmd, cwd);
  };
  expect(await fetchForRebase(record, task)).toContain("fetched origin");
  expect(calls.filter(c => c.includes("fetch"))).toHaveLength(1);
  expect(calls.some(c => c.includes("--refetch"))).toBe(false);
  expect(git(wt, "status", "--porcelain")).toBe("M a");
  expect(git(repo, "rev-parse", "main")).toBe(before);
  expect(await fetchForRebase(exec, task, "origin/absent")).toContain("failed");
  for (const bad of ["--upload-pack=x", "other/main", "origin/../x", "origin/main:a", "origin/main~1", "origin/main^{tree}"]) {
    expect(await fetchForRebase(record, task, bad)).toContain("target must");
  }
  expect(calls.filter(c => c.includes("fetch"))).toHaveLength(1);
});

test("workers sharing a filtered clone serialize fetches and reuse verified objects", async () => {
  const { repo, task, present, base, middle, tip } = fixture("--filter=blob:none");
  git(repo, "worktree", "add", "-qb", "kmalu/second", join(dir, "second"), "main");
  let active = 0, requests = 0;
  const slow: Exec = async (cmd, cwd) => {
    if (!cmd.includes("fetch")) return exec(cmd, cwd);
    if (cmd.includes("--refetch")) {
      requests++;
      expect(cmd).toContain("--no-auto-maintenance");
      expect(cmd.slice(cmd.indexOf("origin") + 1).sort()).toEqual([base, middle, tip].sort());
    }
    expect(++active).toBe(1);
    await Bun.sleep(10);
    active--;
    return exec(cmd, cwd);
  };
  const results = await Promise.all([fetchForRebase(slow, task), fetchForRebase(slow, { ...task, branch: "kmalu/second" })]);
  for (const result of results) expect(result).toContain("fetched origin");
  expect(requests).toBe(1);
  expect(present(tip)).toBe(true);
});

test("failure to obtain objects cannot report success or leak Git diagnostics", async () => {
  const { origin, task } = fixture("--filter=blob:none");
  for (const code of [1, 0]) {
    const fail: Exec = (cmd, cwd) => cmd.includes("--refmap=")
      ? Promise.resolve({ code, err: "private diagnostic", out: "" }) : exec(cmd, cwd);
    const result = await fetchForRebase(fail, task);
    expect(result).toContain("failed");
    expect(result).not.toContain("private diagnostic");
  }
  renameSync(origin, origin + "-offline");
  expect(await fetchForRebase(exec, task)).toContain("git fetch failed");
});

test("a treeless clone with 1,100 unchanged directories rebases a deep path onto an explicit target", async () => {
  const { task, repo, wt, origin, present, tip } = fixture("--filter=tree:0", "--sparse");
  mkdirSync(join(origin, "one/two/three/four"), { recursive: true });
  const deep = commit(origin, "one/two/three/four/five", "deep");
  git(origin, "branch", "release/current");
  const requests: string[][] = [];
  const record: Exec = (cmd, cwd) => {
    if (cmd.includes("--refetch")) requests.push(cmd.slice(cmd.indexOf("origin") + 1));
    return exec(cmd, cwd);
  };
  expect(await fetchForRebase(record, { ...task, base: "origin/topic" }, "origin/release/current")).toContain("fetched origin");
  expect(requests).toHaveLength(2);
  expect(requests.flat().length).toBeLessThan(12);
  expect(present(tip)).toBe(true);
  expect(present(deep)).toBe(true);
  expect(git(repo, "config", "remote.origin.partialclonefilter")).toBe("tree:0");
  renameSync(origin, origin + "-offline");
  git(wt, "rebase", "origin/release/current");
  expect(git(wt, "show", "HEAD:one/two/three/four/five")).toBe("deep");
}, 20_000);

test("a missing local blob in a full clone is a storage error", async () => {
  const { repo, wt, task } = fixture();
  const id = commit(wt, "local", "not on origin");
  rmSync(join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)));
  expect(await fetchForRebase(exec, task)).toContain("object store");
});

test("full clones bypass the partial-clone cap even after 1,025 commits", async () => {
  const { task, origin, repo } = fixture();
  const parent = git(origin, "rev-parse", "HEAD");
  const commits = Array.from({ length: 1025 }, (_, i) =>
    `commit refs/heads/main\ncommitter t <t@example.com> ${1700000000 + i} +0000\ndata 0\n${i ? "" : `from ${parent}\n`}\n`);
  const result = Bun.spawnSync(["git", "fast-import", "--quiet"], { cwd: origin, env, stdin: Buffer.from(commits.join("")) });
  expect(result.success).toBe(true);
  expect(await fetchForRebase(exec, task)).toContain("fetched origin");
  expect(Number(git(repo, "rev-list", "--count", "main..origin/main"))).toBeGreaterThan(1024);
});

test("unchanged, sparse paths do not consume the hydration budget", async () => {
  const { task, origin, present, tip } = fixture("--filter=blob:none", "--sparse");
  const outside = git(origin, "rev-parse", "HEAD:outside/1/file");
  expect(present(outside)).toBe(false);
  expect(await fetchForRebase(exec, task)).toContain("fetched origin");
  expect(present(tip)).toBe(true);
  expect(present(outside)).toBe(false);
}, 20_000);

test("a stale tracking ref outside the fetch refspec is not ready", async () => {
  const { task, repo } = fixture();
  git(repo, "config", "remote.origin.fetch", "+refs/heads/topic:refs/remotes/origin/topic");
  expect(await fetchForRebase(exec, task)).toContain("target fetched by origin");
  expect(await fetchForRebase(exec, task, "origin/topic")).toContain("fetched origin");
});

test("an unreadable version fails verification even when Git found every object", async () => {
  const { task } = fixture("--filter=blob:none");
  const unreadable: Exec = (cmd, cwd) => cmd.includes("--shortstat")
    ? Promise.resolve({ code: 128, err: "fatal: unable to read blob", out: "" }) : exec(cmd, cwd);
  expect(await fetchForRebase(unreadable, task)).toContain("object store");
  expect(await fetchForRebase(exec, task)).toContain("fetched origin");
});

test("the partial-clone budget rejects a large change before fetching blobs", async () => {
  const { task, origin, present, tip } = fixture("--filter=blob:none");
  for (let i = 0; i < 1025; i++) writeFileSync(join(origin, String(i)), String(i));
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "large change");
  expect(await fetchForRebase(exec, task)).toContain("more than 1024 missing");
  expect(present(tip)).toBe(false);
});
