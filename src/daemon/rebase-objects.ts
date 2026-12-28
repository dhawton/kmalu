import type { Exec, TaskRec } from "./host";

const MAX_COMMITS = 1024;
const MAX_OBJECTS = 1024;
const fetchArgs = ["fetch", "--no-recurse-submodules", "--no-write-fetch-head"];
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const storage = "cannot read the required Git objects. Ask the owner to check the parent clone's object store, alternates and permissions.";
const deepen = "shallow history may end inside the range. Ask the owner to deepen the relevant branches from origin until they share history, then retry git_fetch.";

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
    let upstream = `refs/remotes/${target}`;
    if (!target.startsWith("origin/") || target.includes("\0") || (await git("check-ref-format", upstream)).code)
      return "git fetch failed: target must be an origin/<branch> tracking ref.";
    // Keep Git diagnostics (which can contain authenticated URLs) out of the worker's transcript.
    const remote = await git("remote");
    if (remote.code || !remote.out.split("\n").includes("origin")) return "git fetch failed: configure the parent clone's origin.";
    const update = await git(...fetchArgs, "--prune", "--porcelain", "--verbose", "origin");
    if (update.code) return "git fetch failed: ask the owner to check origin access, the parent object store and ref locks.";

    if (target === "origin/HEAD") upstream = (await git("symbolic-ref", "-q", upstream)).out.trim();
    if (!upstream.startsWith("refs/remotes/origin/")) return "rebase preparation failed: origin updated but has no default branch. Pass target (e.g. origin/main).";
    const tips = () => git("show-ref", "--verify", "--hash", `refs/heads/${task.branch}`, upstream);
    const refs = await tips();
    const [head, base] = refs.out.trim().split("\n");
    // A single-branch clone may have a stale tracking ref outside its configured fetch refspecs.
    if (refs.code || !head || !base || !oid.test(head) || !oid.test(base) ||
        !update.out.split("\n").some(line => line.endsWith(` ${base} ${upstream}`)))
      return "rebase preparation failed: origin updated. Check the task branch and pass a target fetched by origin (e.g. origin/main).";
    const failure = await prepare(head, base);
    if (failure) return `rebase preparation failed for ${target}: ${failure}`;
    const current = await tips();
    if (current.code || current.out !== refs.out) return "rebase preparation failed: refs moved. Retry git_fetch.";
    return `fetched origin. Rebase objects ready for ${target} at ${base}.`;
  }

  async function prepare(head: string, base: string) {
    if (head === base) return;
    const range = `${head}...${base}`;
    const shallow = await git("rev-parse", "--is-shallow-repository");
    const promisor = await git("config", "--bool", "--get", "remote.origin.promisor");
    if (shallow.code || promisor.code > 1) return storage;
    const partial = promisor.out.trim() === "true";
    const common = await git("merge-base", head, base);
    if (common.code === 1) return shallow.out.trim() === "true" ? deepen : "no common history. Check the upstream branch.";
    if (common.code) return storage;
    if (partial || shallow.out.trim() === "true") {
      const walk = await git("rev-list", "--boundary", "--parents", ...(partial ? [`--max-count=${MAX_COMMITS + 1}`] : []), range, "--");
      if (walk.code) return storage;
      const rows = walk.out.trim().split("\n");
      // A cutoff on another parent can hide history even if one path has a merge base.
      if (shallow.out.trim() === "true" && rows.some(r => !r.startsWith("-") && !r.includes(" "))) return deepen;
      if (partial) {
        if (rows.length > MAX_COMMITS) return `over ${MAX_COMMITS} commits. Ask the owner to split the rebase or handle it in a full clone.`;
        const commits = rows.map(r => r.split(" ")[0]!.replace(/^-/, ""));
        const failure = await hydrate(commits, range);
        if (failure) return failure;
      }
    }
    // Read changed versions offline, including old ones used for patch comparison and three-way merge.
    // Full clones take this path directly, without snapshot enumeration or hydration limits.
    const verify = await changes(range, "--shortstat");
    if (verify.code || verify.err.includes("error:")) return storage;
  }

  function changes(range: string, ...output: string[]) {
    return git("log", "--format=", "--no-color", "--no-show-signature", "--no-ext-diff", "--no-textconv",
      "--no-renames", "--root", "--diff-merges=separate", "--ignore-submodules=all", ...output, range, "--");
  }

  async function hydrate(commits: string[], range: string) {
    let remaining = MAX_OBJECTS;
    async function supply(ids: string[], trees: boolean) {
      if (!ids.every(id => oid.test(id))) return storage;
      const scan = (batch: string[]) => git("rev-list", "--objects", "--no-walk", "--quiet", "--missing=print",
        "--no-object-names", ...(trees ? ["--filter=blob:none"] : []), ...batch, "--");
      const missing: string[] = [];
      for (let i = 0; i < ids.length; i += MAX_OBJECTS) {
        const result = await scan(ids.slice(i, i + MAX_OBJECTS));
        if (result.code) return storage;
        for (const line of result.out.trim().split("\n")) {
          if (!line) continue;
          if (!line.startsWith("?") || !oid.test(line.slice(1))) return storage;
          if (--remaining < 0) return `more than ${MAX_OBJECTS} missing objects. Ask the owner to prepare the range in the parent clone.`;
          missing.push(line.slice(1));
        }
      }
      if (!missing.length) return;
      // Skip negotiation only for these explicit IDs. Bitmap servers can otherwise omit wanted objects
      // reachable from commits we already have. Include subtrees at any depth but only requested blobs.
      const result = await git(...fetchArgs, "--no-tags", "--no-prune", "--refmap=", "--no-auto-maintenance",
        "--refetch", "--filter=blob:none", "origin", ...missing);
      if (result.code) return "origin could not supply missing objects. Ask the owner to check promisor access and object availability.";
      const verify = await scan(trees ? commits : missing);
      if (verify.code || verify.out.trim()) return storage;
    }

    const failure = await supply(commits, true);
    if (failure) return failure;
    // Raw, rename-free diffs give both blob IDs for every change. Ignore paths, gitlinks and absent sides.
    const diff = await changes(range, "--raw", "--no-abbrev");
    if (diff.code) return storage;
    const blobs = new Set<string>();
    for (const line of diff.out.split("\n")) {
      if (!line.startsWith(":")) continue;
      const [oldMode, newMode, before, after] = line.slice(1).split(" ", 4);
      if (oldMode !== "000000" && oldMode !== "160000" && before) blobs.add(before);
      if (newMode !== "000000" && newMode !== "160000" && after) blobs.add(after);
    }
    return supply([...blobs], false);
  }
}
