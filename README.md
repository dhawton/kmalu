<p align="center"><img src="assets/logo.svg" alt="kmalu" width="200"></p>

# kmalu

A harness for orchestrator and worker agents. kmalu runs its own agent loop and talks to models through the
coding CLIs you are already logged in to (Codex, Claude Code, opencode), with fallback between models.

Early work: see `docs/spike/` for the backend tests.

License: MIT.

## Standalone upgrades

Run `kmalu upgrade --check` to compare the running binary with the latest published
release using your GitHub CLI login. Run `kmalu upgrade` (or `kmalu update`) to
install it. It prints the running version and the latest release, then `OK` with
the old and new version, or `FAILED` with the reason (nothing changes then). On the
latest release it does nothing. Then run `kmalu restart <dir>` to restart the
daemon. Reopen any active viewers to run the new version.

Interactive standalone viewers check release metadata on startup and every six
hours, sharing the GitHub CLI cache across panes. When a newer binary is available
for this platform, the status line shows `Update available` if space permits.
Viewer checks never download binaries or send workspace data.

To [enable automatic daemon updates](docs/daemon.md#automatic-updates) in a workspace,
set `auto_update = true` under `[daemon]` in its `kmalu.toml`. The default is off.
The binary can be shared. Each opted-in daemon waits for its own workspace to go idle.

## Web page

The daemon also serves a web page on `http://localhost:3860`. Run `kmalu web` to open it (a one-time login link).
See `docs/web.md`. To pair a phone app with the daemon on the LAN, see `docs/phone.md`.

## Config

kmalu is a general engine. Each workspace repo holds a `kmalu.toml` (profile, projects, providers, model
overrides, guards, own tools); `examples/kmalu.toml` shows every field with made-up names. The default model
roster and the fallback chain per work type are in `defaults/models.toml`.

Set `prompts_dir` to a directory relative to the workspace root to customize the worker and reviewer
system prompts. It defaults to `prompts`. Each missing `worker.md` or `reviewer.md` falls back to its own
built-in prompt, so the directory can be absent. Absolute paths, `..` path components, and symlinks
that resolve outside the workspace are rejected for the directory. Prompt files must also resolve
inside the workspace to be loaded.

```sh
bun src/cli.ts check ~/work/example           # validate a workspace; print what each chain resolves to per project
bun src/cli.ts route opencode-go ~/work/example   # or: route openrouter (after adding credits)
```

**Umbrella projects.** A project with `umbrella = true` has a `folder` that holds several repos side by side, and is
not a repo itself. `worktrees` must contain `{repo}` and `{id}`, for example `~/work/umb/.worktrees/{repo}-{id}`
(the default is `<folder>/.worktrees/{repo}-{id}`). `task_start` takes `repo`: the name of one direct child folder
that is a Git repo. It must be a plain name (no path, no `..`, no symlink out of the umbrella). The worktree and the
`kmalu/<id>` branch come from that repo, and `git_fetch`, `ship` and `task_close` work in it. `repo` is not a GitHub
`owner/name`. A task needs `repo` unless it is read-only; a read-only task without `repo` runs in the umbrella
folder with no worktree and no branch, and cannot fetch, ship or be reviewed. `repo` is refused for other projects.
`kmalu check` reports a missing or non-directory umbrella root, a root that is a Git repo, and a bad `worktrees`.

kmalu keeps state and logs in `<workspace>/.kmalu/` and the [worker Go cache](docs/daemon.md#go-in-fenced-workers)
in `<workspace>/.kmalu-go-cache/`. Add both folders to the workspace's `.gitignore`.

## Rebasing a fenced worker

The daemon needs Git 2.45 or newer for `git_fetch`, including in full clones. Run this worker tool
before `git rebase origin/main`. By default it prepares the task base.
For another tracked branch, pass e.g. `{"target":"origin/release"}`. Use the reported commit if the ref
could move before the rebase. This does not change the task's PR base.

Worktrees share their parent clone's object store. The daemon fetches and prunes the configured origin,
then checks changed file versions on both sides of the rebase with `git --no-lazy-fetch`.
Full clones need just the initial fetch and have no commit cap. In partial clones the daemon requests
missing trees and changed blobs from the promisor origin, leaving the clone filter, index, working
files and worker permissions alone. Preparation covers up to 1,024 commits including boundaries in
partial clones and requests up to 1,024 missing IDs in two batches. Only these explicit requests use
`--refetch` to skip negotiation with bitmap servers. Subtrees come with their parent trees. Transferred
bytes can be large, and large diffs can hit the 120-second command timeout during verification.
As with shipping, the daemon trusts the shared Git configuration.

If shallow history cuts through the range, the owner can deepen the relevant branches in the parent clone
(for example, `git fetch --deepen=100 origin main topic` when both branches exist on origin), then retry.
For object-store errors check the parent's permissions and any alternate object directories. A successful
daemon check cannot establish that the worker's sandbox can read an external object store. Submodules
and Git LFS content need separate access.
