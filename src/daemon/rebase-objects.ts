import type { Exec, TaskRec } from "./host";

const MAX_COMMITS = 1024;
const MAX_OBJECTS = 1024;
const MAX_FETCHES = 4;
const fetch = ["fetch", "--no-recurse-submodules", "--no-write-fetch-head"];
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const storage = "cannot read the required Git objects. Ask the owner to check the parent clone's object store, alternates and permissions.";

// Serialize ref updates and object requests for linked worktrees in this daemon. Git owns pack and ref locking.
const pending = new Map<string, Promise<string>>();

export async function fetchForRebase(exec: Exec, task: Pick<TaskRec, "repo" | "branch" | "base">, target = task.base === "HEAD" ? "origin/HEAD" : task.base) {
  // Use the configured parent, never the worker's .git pointer or a path from tool input.
  const git = (...args: string[]) => exec(["git", "--no-lazy-fetch", "--no-replace-objects", ...args], task.repo);
  const common = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common.code || !common.out.trim()) return "git fetch failed: check the parent repository and use Git 2.45 or newer.";
  const key = common.out.trim();
  const next = (pending.get(key) ?? Promise.resolve()).then(run, run);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }

  async function run() {
    const upstream = `refs/remotes/${target}`;
    if (!target.startsWith("origin/") || target.includes("\0") || (await git("check-ref-format", upstream)).code)
      return "git fetch failed: target must be an origin/<branch> tracking ref.";
    // Keep Git diagnostics (which can contain authenticated URLs) out of the worker's transcript.
    const remote = await git("remote");
    if (remote.code || !remote.out.split("\n").includes("origin")) return "git fetch failed: configure the parent clone's origin.";
    const update = await git(...fetch, "--prune", "origin");
    if (update.code) return "git fetch failed: ask the owner to check origin access, the parent object store and ref locks.";

    const tips = () => git("show-ref", "--verify", "--hash", `refs/heads/${task.branch}`, upstream);
    const refs = await tips();
    const [head, base] = refs.out.trim().split("\n");
    if (refs.code || !head || !base || !oid.test(head) || !oid.test(base))
      return "rebase preparation failed: check the task branch and pass a target tracked by origin (e.g. origin/main).";
    const failure = await prepare(head, base);
    if (failure) return `rebase preparation failed for ${target}: ${failure}`;
    const current = await tips();
    if (current.code || current.out !== refs.out) return "rebase preparation failed: refs moved. Retry git_fetch.";
    return `fetched origin. Rebase objects ready for ${target} at ${base}.`;
  }

  async function prepare(head: string, base: string) {
    // Include both sides (Git compares patches) and their boundary snapshots (old versions for three-way merges).
    // An ordinary --objects A...B walk would exclude objects inherited from the merge base.
    const range = await git("rev-list", "--boundary", "--parents", `--max-count=${MAX_COMMITS + 1}`, `${head}...${base}`, "--");
    if (range.code) return storage;
    const rows = range.out.trim().split("\n").filter(Boolean);
    if (rows.length > MAX_COMMITS) return `over ${MAX_COMMITS} commits. Ask the owner to split the rebase or handle it in a full clone.`;
    const shared = head === base || rows.some(r => r.startsWith("-"));
    // A non-boundary commit with no parents can be a shallow cutoff even if another path has a merge base.
    if (!shared || rows.some(r => !r.startsWith("-") && !r.includes(" "))) {
      const shallow = await git("rev-parse", "--is-shallow-repository");
      if (shallow.out.trim() === "true")
        return "shallow history ends inside the range. Ask the owner to deepen the relevant branches from origin until they share history, then retry git_fetch.";
      if (shallow.code) return storage;
      if (!shared) return "no common history. Check the upstream branch.";
    }
    const commits = head === base ? [head] : rows.map(r => r.split(" ")[0]!.replace(/^-/, ""));
    if (!commits.every(id => oid.test(id))) return storage;

    const requested = new Set<string>();
    for (let round = 0; ; round++) {
      // --quiet suppresses present objects. Only Git's missing object IDs may reach the fetch argument list.
      const scan = await git("rev-list", "--objects", "--no-walk", "--quiet", "--missing=print", "--no-object-names", ...commits, "--");
      if (scan.code || scan.err.trim()) return storage;
      const missing = scan.out.trim().split("\n").filter(Boolean);
      if (!missing.length) return;
      if (missing.some(line => !line.startsWith("?") || !oid.test(line.slice(1)))) return storage;
      if (!requested.size) {
        const promisor = await git("config", "--bool", "--get", "remote.origin.promisor");
        if (promisor.code || promisor.out.trim() !== "true") return storage;
      }
      if (round >= MAX_FETCHES || requested.size + missing.length > MAX_OBJECTS)
        return `object fetch limit (${MAX_OBJECTS} objects, ${MAX_FETCHES} rounds). Ask the owner to prepare the range in the parent clone.`;
      for (const line of missing) {
        if (requested.has(line)) return "objects still missing after fetch. Ask the owner to check the parent object store.";
        requested.add(line);
      }
      // A missing tree can hide more trees or blobs. Always verify again offline, even on a successful fetch.
      const result = await git(...fetch, "--no-tags", "--no-prune", "--refmap=", "--filter=tree:0", "origin", ...missing.map(line => line.slice(1)));
      if (result.code) return "origin could not supply missing objects. Ask the owner to check promisor access and object availability.";
    }
  }
}
