# The daemon

One `kmalu daemon` runs per workspace. It holds the message bus, the router, every agent's loop and a local socket.

```
kmalu start [dir]    daemon in the background (if not running) + `kmalu view orchestrator` in this terminal
kmalu stop [dir]     stop the daemon and all agents
kmalu restart [dir]  restart the daemon on the installed binary; agents, tasks, asks and reviews come back
kmalu daemon [dir]   the daemon in the foreground (launchd runs this)
kmalu status [dir]   live status from the daemon
kmalu commands [dir] count the shell commands the agents ran (see "What the agents ran")
kmalu web [dir]      open the web page the daemon serves (see web.md)
kmalu plan start|done  start or end planning mode (see "Planning mode")
```

## Files in `<workspace>/.kmalu/`

| File | What |
|---|---|
| `daemon.lock` | Profile lock (flock). A second daemon for the same workspace is refused. |
| `daemon.sock` | Unix socket, mode 0600. Protocol: `src/daemon/protocol.ts` (NDJSON, versioned). |
| `daemon-state.json` | Agents, tasks, backend session ids, content refusals per agent, waiting messages, approved PR numbers. Mode 0600. |
| `messages.jsonl` | The hash-chained message log. Open asks and open questions are rebuilt from it after a restart. |
| `sessions/<agent>.jsonl` | kmalu's own transcript per agent (and its stored summary). |
| `router-state.json` | Route and request windows. |
| `daemon.log` | Output of a daemon started by `kmalu start`. |
| `web-sessions.json` | Web page sessions: SHA-256 of each cookie and its expiry. Mode 0600. See `web.md`. |
| `projects.json` | GitHub intake results and each project's repos. Mode 0600. See "Intake". |
| `queue.json` | The work queue. Mode 0600. See "Work queue" below. |
| `devices.json` | Paired phones: passkeys and device keys (public keys only). Mode 0600. See `phone.md`. |
| `phone-audit.jsonl` | What phones did: one line per action, no message text. Mode 0600. See `phone.md`. |
| `metrics.jsonl` | One line per day: demand score and counts per project. Mode 0600. See "Metrics and demand". |
| `usage.jsonl` | One line per finished turn: model, tokens, cost. No prompt text. Mode 0600. See "Model usage". |
| `workers.jsonl` | One record per run of a worker or reviewer, with its brief. Mode 0600. See "Worker history". |
| `limits.jsonl` | Readings of the limit windows of each subscription login. Mode 0600. See "Limits and forecast". |

## Agents

Each agent has one loop (`src/daemon/agent.ts`):

1. At each turn edge the router picks the model (`beforeTurn`). The summarizer checks whether old turns need a
   summary.
2. Same model: the backend session goes on. Another model: the old backend stops, a new session starts and its first
   input is a hand-over (system prompt, stored summary, last turns from kmalu's transcript).
3. The turn runs through `runTurn` (same-model retry). Every event goes to the transcript and to the views.
4. Only the final error goes to `router.fail`. A failed or malformed tool call never switches the model: the model
   reads the error and tries again. A content refusal moves only this agent, for its current task, with no global
   cooldown (`retry.md`, "Content refusals").
5. A backend tool call with no result after `daemon.tool_timeout_minutes` (default 20) stops the turn. kmalu's own
   `ask` is not counted: it waits for the orchestrator on purpose.
6. A request that finds no model left is held. The agent is marked failed and the orchestrator is told. When a model
   of its chain is usable again (checked each minute and after each health check), the held request runs.

Bus messages are delivered at turn edges. An idle agent wakes when a message arrives. An `urgent` order interrupts
the running turn. A worker switch is also told to the orchestrator.

In the orchestrator chat, [`/help`, `/version`, `/reload` and `/restart`](chat.md) go directly to the daemon.

Text typed in `kmalu view` while the agent works waits for the turn edge. The view shows it as a gray
`queued you> ...` line. Ctrl-C stops the running turn, and the waiting text then runs at once.

PR and issue references (`owner/repo#123`, GitHub PR or issue URLs, and `#123` when kmalu knows the agent's repo)
are links: OSC 8 hyperlinks in `kmalu view` on a TTY without `NO_COLOR` or `TERM=dumb`, and links on the web page.
`kmalu view` also writes the URL as text after a short reference (`owner/repo#123 https://github.com/owner/repo/pull/123`),
one time for each line, because a terminal multiplexer or an SSH connection can drop an OSC 8 hyperlink. A URL that
does not fit after its reference goes whole to the next row. A table keeps its cells short and shows the URLs on rows
below its box.

The view's input line edits like a shell: Left, Right, Home, End, Delete, Ctrl-A/E/K/U/W, and Alt or Ctrl with Left
or Right to move by word. Up and Down move between the lines of the input, then through what you sent. Enter on a
recalled input that still waits changes it in the queue (`input` with its `id` and `replace`). If it already ran,
Enter sends the text as a new input. The cursor is a steady block while the view is open; the view sets the
terminal's own cursor shape back when it closes.

The mouse wheel scrolls the view one line per step, and Page Up and Page Down move a page. Typing and Enter keep the
scrollback position; Ctrl-End returns to the newest output.

A plain drag selects transcript text and shows it in reverse video. A double click selects a word, a triple click a
whole line. Drag above or below the transcript to scroll while you select. When you let go, the view copies the text
to the clipboard with OSC 52 and shows "Copied N characters" for two seconds. The copy has no styles or links, and a
line that the view wrapped copies as one line. A code block has a line above and below it and nothing beside its
rows, so a selection holds the code alone and a long command copies as one line.
A drag in a question box selects the text of the question and its options: the selection stays in the box, and the
copy has no frame. A click, a key press or a resize clears the selection. The terminal
must allow OSC 52; in tmux, set `set-clipboard on`. Shift-drag (Option in iTerm) still gives the terminal's own
selection. `KMALU_MOUSE=0` gives the mouse back to the terminal.

## Tools

Each backend starts `kmalu tools` as its MCP server, with `KMALU_SOCKET` and a per-agent `KMALU_TOKEN`. The relay
has no state: it sends the tool list and each call to the daemon, which runs the tool as the token's agent. So an
agent can only act as itself, and the tools run next to the bus.

`task_start` makes a git worktree on `kmalu/<id>` (from `origin/HEAD`, else `HEAD`), a pane in the project's work
tab with `kmalu view <id>`, and the worker. `task_close` refuses a dirty worktree without `force`, removes the
worktree kmalu made and deletes the branch only if it is merged (`git branch -d`). `review_run` starts the models of
the `review` chain as reviewer agents in the reviewer tab and sends one summary to the caller. A review model that
is down is left out, and the summary says so. A task review names the commit at its start: reviewers judge that
commit, and the summary says so if the branch moved on during the review. The daemon runs git (or `gh` for a PR
review, with `repo` when the PR is not in the workspace folder's repo) and writes the file list and diff into the
request, because a reviewer's shell has no network (no `gh`). A diff over 60 KB is cut. The request also lists the orchestrator's
`order` and `answer` messages to the worker since the task started, newest last. They change the brief, so reviewers
judge against the newest requirement, not against the first brief.

`ship` pushes the worker's branch and opens its PR. When the PR is open already, `ship` replaces its title and body,
so the PR always says what the branch does now; `ready: true` takes a draft out of draft.

`lgtm` works only after the user typed `lgtm <PR#>` (or `lgtm owner/repo#<PR#>`), and it goes through the
outward-action guard. A draft PR is marked ready first, because a draft never merges. What it does is set per project
in kmalu.toml: `lgtm = "comment"` posts `/lgtm` (default), `"merge"` runs `gh pr merge --squash`, `"off"` refuses.

The orchestrator can call `workspace_read` with no arguments to list the workspace root, with
`{ "path": "notes", "list": true }` to list a subfolder, or with `{ "path": "notes/spec.md" }` to read a file.
A file over 64 KiB (up to 4 MiB) comes in parts of up to 64 KiB. The last line of each part says which lines it holds
and where the next part starts ("[lines 1-949 of 1166. Read on with offset 950.]"). `offset` (first line, from 1) and
`limit` (lines) read any part of any file. A listing marks such files "read in parts".
In an umbrella project (`umbrella = true`) `task_start` takes `repo`, a direct child folder that is a Git repo; the worktree and branch come from it. A read-only task may omit `repo` and then runs in the umbrella folder with no worktree and no branch.

Use `attach` on `task_start` to append up to eight explicitly named workspace files to the worker brief.
Paths are relative to the daemon workspace. Listing, reading, and attaching exclude `.kmalu`, symbolic links,
and protected key and login paths. Follow the workspace's `AGENTS.md` restrictions when selecting files.
Attached files must be regular UTF-8 text up to 64 KiB each. Attachments are limited to 128 KiB combined.

### herdr panes

When `kmalu start` runs in a herdr pane (`HERDR_ENV=1`), the daemon opens agent panes in that herdr workspace. At
start it saves the workspace id (`HERDR_WORKSPACE_ID`) and the workspace's label. herdr workspace ids are not stable:
when the workspace closes or the herdr server restarts, the id is gone, and later it can name another workspace. So
the label counts, not the id. Before each new pane the daemon runs `herdr workspace get <id>`:

- The id exists and has the saved label: the pane goes there.
- The id is gone, or it has another label now: the daemon uses the one workspace with the saved label. If there is
  none, or more than one, it makes a new one: `herdr workspace create --label <label> --cwd <workspace dir> --no-focus`.
  When the first workspace had no label, the new one is `kmalu <workspace name>`.
- A herdr call that still says `workspace_not_found` resolves again once and retries once. A second failure is a
  "no pane" notice. It does not loop.

A new id gives one notice: `kmalu: herdr workspace w1 is gone, now w4 (<label>)`. With no saved label, a reused id
cannot be seen until it is gone; after the first new workspace there is always a label.

Panes of the old workspace are gone with it. The daemon never closes them, because the old id can name another
workspace now. A task keeps its old pane id; `kmalu view <id>` in any terminal still shows the agent. New tasks and
new reviewers get panes in the new workspace.

## Worker sandboxes

`[workers] sandbox` in kmalu.toml: `"fenced"` (default) or `"off"`. Reviewers are always read-only. Every reviewer
gets read, glob, grep and a shell for git and reading, inside a sandbox that cannot write its folder: Claude's Bash
sandbox (no writes, no network), OpenCode under `sandbox-exec` (read-only folder; macOS only, elsewhere OpenCode reviewers have no shell), Codex's read-only sandbox (no
approvals). The reviewer prompt lists these tools and limits, so a reviewer does not try what it cannot do. The orchestrator
is read-only too, unless `[orchestrator] access = "full"` (see below).

| Backend | fenced | off |
|---|---|---|
| Codex | `danger-full-access` (both modes) | same |
| Claude | OS sandbox for the worktree, git common dir, temp and Go cache (below). Built-in hosts plus `[workers] hosts`. Uses `--permission-mode acceptEdits` | no OS sandbox, `--permission-mode bypassPermissions` |
| OpenCode | macOS `sandbox-exec` for the worktree, git common dir, temp, Go cache and its own data. Open network | same |

- Codex: its `workspace-write` sandbox keeps every `.git` folder read-only, also inside extra writable roots, so a
  worker could not commit. Codex workers run with full access (owner's decision, 21 Dec 2026).
- A worktree's `.git` points into the repo's git common dir (`<repo>/.git`), outside the worktree. The daemon finds it
  with `git rev-parse --git-common-dir` and gives it to the fenced sandboxes as an extra writable folder.
- Fenced Claude workers set the sandbox's `enableWeakerNetworkIsolation`. On macOS, Go tools such as `gh` check
  TLS certificates through the system trust service, which the sandbox blocks otherwise ("x509: OSStatus -26276").
  The host list still limits where workers connect. The trust service is a small extra path out of the sandbox.
  Reviewers have no network and do not get it.
- Claude in `claude -p` cannot ask anybody: a step that would prompt is denied. So fenced workers use `acceptEdits`
  (edit tools work in the worktree; sandboxed Bash runs without prompts) and `off` uses `bypassPermissions`. The
  sandbox has no documented "any host" setting, so a fenced worker reaches only the listed hosts.

### Go in fenced workers

Writable fenced workers get Go support by default. To disable it in one workspace, set `go = false` under
`[workers]` in `kmalu.toml`.

```toml
[workers]
sandbox = "fenced"
go = true
```

Run `go build ./...` and `go test -count=1 ./...` directly. Shell environment prefixes can still prompt.
kmalu sets `GOCACHE` to `<workspace>/.kmalu-go-cache/<unique task instance>`. The fence grants writes only
to that task's subdirectory. A task reuses its build outputs across backend switches, grant changes and
daemon restarts. A new task starts with a cold cache, even if it reuses a task name. This uses more disk.
Closing a task leaves its cache on disk. You can remove inactive caches when no workers are running.
The cache root and task folder must be real directories owned by the daemon user with mode 0700,
separate from daemon controls.
If setup fails, kmalu warns and runs the same fenced worker without the Go additions.

Each backend process gets a short private temp directory for `TMPDIR` and `GOTMPDIR`, removed when it stops.
The module cache, Go flags, host rules and grants stay unchanged. Dependencies must already be available
if the module cache is read-only.

Claude gets Bash rules for `go build`, `go test`, `go vet`, `go list`, `go fmt` and `gofmt`. Claude checks shell
segments separately. Tests and tools selected by flags such as `-exec` or `-toolexec` run inside the same fence.
On macOS its sandbox permits Unix sockets under the private temp directory, worktree and
explicit socket grants. **Linux and WSL2 socket tests remain unsupported.** Claude's seccomp filter blocks
`socket(AF_UNIX, ...)` before a path is available and ignores the path list. kmalu keeps that restriction.
The private listen/dial and denied sibling and Docker socket checks have not run on Linux.
OpenCode keeps its macOS fence and open network even with `sandbox = "off"`. Codex, unfenced
workers, read-only tasks and reviewers keep their existing environment and permissions.

## What the agents ran

Every tool call of every agent is in its transcript (`sessions/<agent>.jsonl`). `kmalu commands` reads the
transcripts and counts the shell commands. It needs no daemon. Use it to see what a sandbox or an "ask first" rule
must allow before you change one.

```
kmalu commands [dir] [--since 7d|12h|all] [--agent <id>] [--top 40] [--show <program>] [--json]
```

- The first table counts programs. Some keep their subcommand: `git push`, `gh pr create`, `aws s3 ls`,
  `kubectl get`, `docker compose up`.
- The second table counts host names found in the commands: URLs, and the target of `ssh` and `scp`.
- `calls`: shell calls that start the program. `failed`: calls where the tool reported an error (a call with several
  programs counts for each). `agents`: how many agents used it.
- The default window is the last 7 days.
- `--show aws` or `--show "git push"` lists the matching commands, oldest first. Text that looks like a key or
  token is masked. The masking is a safety net, not a guarantee: the transcripts hold the full commands.

The count is rough. kmalu does not parse a shell script in full: here-document bodies are skipped, `bash -c` is
opened, and a program started by a script file or by another program is not seen.

## Orchestrator access

`[orchestrator] access` in kmalu.toml: `"tools"` (default) or `"full"`. Workers and reviewers are not affected.
`kmalu check` and `kmalu status` show the mode.

| Backend | tools (default) | full |
|---|---|---|
| Codex | read-only sandbox, shell and patch tools off | `danger-full-access`, approval policy `never`, shell and patch tools on |
| Claude | `--restricted`, `--tools ""`, `--permission-mode dontAsk` | no `--restricted`, no `--tools`, `--permission-mode bypassPermissions` |
| OpenCode | all tools off except kmalu's | no sandbox, all normal tools, permission requests allowed |

- In both modes the orchestrator runs in the workspace folder and keeps kmalu's MCP tools.
- Full mode adds one line to the orchestrator prompt: it may run commands and read files itself, and project code
  changes still go to workers.

### The owner's connectors

`connectors = true` (only with `access = "full"`) gives the orchestrator the owner's own MCP servers and connectors,
for example a mail connector, next to kmalu's tools. Workers and reviewers never get them.

- Claude: kmalu leaves out `--strict-mcp-config`, so the owner's MCP servers and claude.ai connectors load.
  claude.ai connectors connect a few seconds after the start: the first turn may not see them yet.
- Codex: kmalu leaves out `-c mcp_servers={}` and `--disable apps`, and adds its own server with a dotted key
  (`mcp_servers.<name>`), because a whole `mcp_servers` table would replace the owner's servers.
- OpenCode: no change.

A connector acts as the owner (it can send mail). Use `[guards] outward_actions = "ask"` and prompt rules for what
needs approval. Text read through a connector (mail from strangers) is untrusted input to an agent with full access.

### Permission prompts

Some tools need approval even in `bypassPermissions` mode, for example a connector tool that an organization rule
gates ("Your organization requires approval for this tool"). kmalu starts the Claude orchestrator with
`--permission-prompt-tool stdio`, so the CLI sends each such prompt to kmalu as a `can_use_tool` request:

- `kmalu view` shows it as a yes/no question in the orchestrator's pane, with the tool, the reason and the input.
  The web page shows it under **Needs me** as an approval (see `web.md`).
- In the open questions it has `kind: "approval"`, `agent`, `tool` and `input` (the input as text, up to 4000
  characters).
- In the view, type `y` or `n` and then Enter: no answer goes out before Enter.
- `y` lets the tool run with its input unchanged. `n` denies it, and the model gets "The user said no.". The answer
  "no: <reason>" denies it with a reason: the model gets "The user said no: <reason>".
- The answer goes back to the waiting tool call. It is not a message to the orchestrator.
- The tool's timeout does not run while the prompt waits. If the turn ends first (Ctrl-C), the prompt closes with a no.
- Claude's own question tool (`AskUserQuestion`) is not an approval: each of its questions shows as a normal
  question with numbered options ("label: description"). Your picks go back to the tool as its `answers`.
  In the view, type the number of an option and then Enter. A number alone is that option. Other text goes as you
  typed it, so "1 but keep the old name" is a possible answer.
  When an option has a preview (the text that the option is about, such as a PR title and body), the question shows
  it under the option's number, up to 8000 characters.
- You can see a question alone (in the view's box, on the web page, on a phone), so the orchestrator's prompt always
  has a "Questions" part: a question that asks you to approve a text must hold the full text, in the option's preview
  (`AskUserQuestion`) or in the question (`ask_user`). It must not point at text that it does not hold ("as shown").
- Workers and reviewers do not get the flag. The phone does not show these prompts yet.

## Planning mode

Plan work with the orchestrator before it starts, on a stronger model, without stopping other work.

1. Tell the orchestrator that you want to plan something ("let's plan the login flow"). It calls `plan_start` with a
   one-line `topic`.
2. From its next turn the orchestrator runs on the `plan` chain (Opus first by default). If every plan model is out, it
   falls back to its normal chain, so it never stops. kmalu queues one turn, so the planning model opens the planning.
3. The planning model asks questions and gives options. After each decision it saves the whole plan with `plan_save`.
4. When you say "go" (or "start the work", "planning done"), it calls `plan_done` and starts the tasks with the plan
   file in `attach`. From its next turn it runs on its normal model again.

You can also start and end planning yourself, without asking the orchestrator:

```
kmalu plan start "<topic>" [--file plans/x.md] [dir]   like plan_start; the orchestrator opens the planning
kmalu plan done [dir]                                   like plan_done; the orchestrator starts the work for the plan
kmalu plan done --force [dir]                           drop the plan: planning ends and no work starts
```

The web page has the same buttons (see `web.md`). They send `plan_start { topic, file? }` and
`plan_done { force? }` over the socket and run the same daemon code as the tools. The orchestrator gets a kmalu
input that says you started or ended planning. `plan_done` without `force` is refused while the plan file is not
saved. The answer is `ok`, or `error` with the reason. The `status` reply has `planning` (`{ topic, file, since }`)
while it is on, and every view gets `{ type: "planning", planning }` when it starts or ends (`null` when off).

- The orchestrator keeps every tool during planning: it still answers workers, runs reviews and starts other tasks.
- The plan file is the record. A long chat gets summarized; the file does not. Workers read the file, not the chat.
- New plan files go to `<plans>/<YYYY-MM-DD>-<topic>.md`. `[orchestrator] plans` in kmalu.toml sets the folder
  (relative to the workspace, default `plans`). `plan_start` with `file` goes on with an existing plan (read first).
- `plan_save` writes only the plan file: a `.md` file inside the workspace, up to 64 KiB, never through a symbolic link
  or into `.kmalu`. It works only while planning mode is on.
- `plan_done` refuses when no plan was saved, unless `force: true`.
- The view header shows the mode next to the model ("Opus (high) · planning"). `kmalu status` shows it too.
- Planning mode is saved in `daemon-state.json`: a restart keeps it.
- Planning mode changes the model and the prompt only. The orchestrator gets no shell and no edit tool.

## Work queue

The work queue says what is queued, next, being worked, in review and done. The web page shows it. The orchestrator
and the user fill it. kmalu moves an item when its task starts and closes.

Each item has an id (`q1`, `q2`, ...; never used twice), a project key (or none), a one-line title (200 characters at
most), a source (a GitHub issue or PR, a plan file, or `asked`) and a state:

| State | What |
|---|---|
| `queued` | Waits. The default for a new item. |
| `next` | To do next, in order. |
| `working` | A task works on it. Only `task_start` sets this. |
| `review` | The task closed with a PR. |
| `done` | Finished. |
| `dropped` | Will not be done. |

- The orchestrator has `queue_add`, `queue_move` and `queue_list`. Its prompt tells it to keep the queue in order.
- `queue_move` with `before` puts an item just before another item of the same state. Without `before`, the item
  goes to the end of its state.
- An item with a GitHub URL is in the queue only once while it is open: a second add gets "already in the queue as q7".
- `task_start` with `queue: "q3"` makes the item `working` and links it to the task and its worker.
- When `ship` opens or finds the task's PR, the item shows it at once.
- `task_close` moves the item on. With a PR (from `ship`, or found with `gh pr view <branch>` at close): `review`.
  Without a PR, when the worker reported done: `done`. Else the task counts as cancelled: back to `next`, unlinked.
- A worker with no model left puts its item back to `next`. When the worker runs again, the item is `working` again.
- `done` and `dropped` items go away after 30 days. A broken `queue.json` is kept aside as `queue.json.bad-<time>`, and
  the queue starts empty.
- Views and the web page get a `queue` message with all items on each change, and `queue` in the `status` reply. They
  may send `queue_add` and `queue_move` (`src/daemon/protocol.ts`). An item they add counts as added by the user.
- `kmalu status` shows a `Next:` line: the first 3 items in `next`, then in `queued`. Without a daemon it reads
  `queue.json`. `kmalu view` shows the same line under its status line when the pane has room.

## Restart

After a restart the daemon re-registers the saved agents, rebuilds the message index, the open asks and the open
questions from the log, and puts the waiting messages back in their queues. A blocking ask comes back
non-blocking: the answer is delivered to the worker as a message. Each agent resumes its backend session on the same
model (`resumeId`); if the backend cannot resume, the new session gets a hand-over. An agent that died in the
middle of a turn gets a "carry on" notice. An open review resumes once its reviewers are back; a reviewer that cannot resume is reported to the orchestrator as lost.

`kmalu restart [dir]` does this in one step. The daemon saves its state, stops its agents, and starts a replacement
from the binary that is on disk now, also when `kmalu update` replaced the running one. The replacement waits up to a
minute for the old daemon to release the workspace lock and socket. The command ends when the new daemon answers, or
says what to do (the error, or `.kmalu/daemon.log`). If the replacement cannot be launched, the old daemon keeps
running. A daemon run by `kmalu service` refuses and prints the service manager command to use instead (systemd or
launchd would not keep a replacement started by the old daemon). It finds the service by the unit `kmalu.<name>.service`
or the launchd job `kmalu.<name>`; save the unit under that name. The orchestrator has the same step as the `restart_daemon` tool. It works only when the user's latest message
to the orchestrator said "restart", and only once.

A self-managed daemon can also accept a [separate phone restart](phone.md#restart-from-android)
when enabled for both the workspace and the paired passkey.

Open views show `reconnecting` while the daemon is away and retry for up to 30 seconds. When it is back they follow
the same agent again and show only transcript they have not shown. Text typed while the daemon was away is not sent.
After 30 seconds the view restores the terminal and exits.

### Automatic updates

The workspace owner can authorize the daemon to install published releases and restart this workspace.
Add this to `kmalu.toml` and start the daemon with the new configuration. The default is off.

```toml
[daemon]
auto_update = true
```

On startup and every six hours, a standalone release build checks the latest stable GitHub release through
`gh`. The daemon needs a working GitHub CLI login and write access to the binary's directory. Checks use
the same cache as viewers and send no workspace data. Source and local development builds skip updates.
The daemon downloads the exact tag for macOS arm64 or Linux x64 and checks GitHub's SHA-256 digest,
size when present, executable format and version before replacing the file atomically. Both automatic
and manual upgrades keep the previous executable beside it (`.kmalu.previous` for `kmalu`).

One installation serves all workspaces using that path. An opted-out daemon keeps running its current
version, but new processes use the installed file. Each enabled daemon checks that file under a shared
lock and waits independently for an idle workspace. It checks every 30 seconds while waiting for turns,
reviews, tool calls, questions, queued agent inputs, phone approvals and pairing to finish. Failed agents
also need to recover or close. Saved backlog items can stay on the work queue. The daemon checks for
opt-out again before applying an update. The replacement must pass `kmalu check` for the workspace. Automatic updates grant no permission
to call `restart_daemon`.

Ordinary daemons use the same detached replacement and state recovery as `kmalu restart`. For a managed
daemon, generate the service definition with a release build **after** enabling updates. When idle,
regenerate the systemd user unit or, on macOS, run `kmalu service uninstall <dir>` followed by
`kmalu service install <dir>`. A matching systemd user unit or
launchd job restarts the daemon after it saves state and exits with code 75. Workspace-specific hard links
beside the binary pin the running and selected versions across that delay, even if another workspace
installs a later release. During a managed update, `kmalu start` waits for the service to answer.
If the running version cannot be retained safely, the daemon keeps serving and logs the need for a
manual restart. This also applies to older recognized services, system units and unverified supervisors,
including terminals that pass on a launchd job name. These modes can still update the shared file.
The startup guard checks both the current opt-in and evidence of an automatic update. A pending
handoff identifies this workspace's update. A hard link beside the installation (`.kmalu.automatic`
for `kmalu`) identifies an automatic installation by another workspace. A manual installation alone
leaves ordinary service retries in place, even if a backup or old workspace pins remain.

Check the daemon log (service stderr for managed daemons) for the installed version and confirmation from
the new daemon's socket. Failures retry at the next six-hour check after a short backoff for lock contention.
`.kmalu/auto-update-pending` records an unconfirmed restart. If the wrong version starts, it will skip
another restart for that release. Check `kmalu status`, the installed `kmalu --version` and the log,
then follow the recovery instructions below if necessary. Confirmation clears the file. A managed pending
file prevents a separate `kmalu start` from launching a second daemon while updates are enabled.

If a detached replacement exits before confirmation, the old process can resume the workspace.
It watches for up to 75 seconds. If the socket still does not answer, recovery can proceed only if the
workspace lock is free. After an update, a generated service allows one startup attempt and, when
available, one fallback to its pinned version. A failed or unconfirmed startup consumes that attempt.
The manager stops retrying after fallback, including on later logins, until the guard is cleared. Recovery pauses updates and leaves the shared installation alone.
Child processes of a recovered detached daemon still use that installation. After fixing the installation,
stop any recovery daemon, remove the pending file and the empty `.kmalu/auto-update-starting/recovery`
and `.kmalu/auto-update-starting` directories if present, then start the daemon normally.

## Intake

The daemon runs GitHub searches for the web page and the orchestrator. Each workspace lists them in kmalu.toml:

```toml
[[intake]]
query = "is:pr is:open author:@me"   # GitHub search syntax
# project = "demo"                   # optional: put every result in this project
```

- The daemon polls at start, every 5 minutes, and when the page sends `intake_refresh`. No `[[intake]]` blocks: no
  polling, and no items.
- Each query is one GraphQL `search` through `gh api graphql`, with the owner's gh login (the daemon's environment).
  It reads up to 300 results per query, in pages of 100.
- kmalu asks only for the fields it shows: kind, repo, number, title, url, labels, milestone, assignees, author and
  times. For PRs also draft, CI (the last commit's check rollup), review decision, mergeable and review requests.
  It never asks for an issue's text, a PR's description or comments.
- The results of all queries are merged, one item per url. Sort order: assigned to you, then needs you, then the
  newest update first.
- "Needs you" on a PR: `review` when a review is asked from your login. `lgtm` when you wrote it, it is not a draft,
  CI passes and it is not approved yet. Only open PRs.
- Project: the result goes to the project whose repo matches. kmalu reads the `origin` remote of each project folder
  (for an umbrella, of each child repo), in ssh or https form. `project` on the block wins. No match: no project
  ("Other" on the page).
- The results and the project repos are saved in `.kmalu/projects.json`, so the page has data at once after a
  restart.
- A failed poll keeps the old items and sets `error` (one line). The next good poll clears it. Intake never stops
  the daemon.
- The orchestrator has the `intake_list` tool (`project`, `kind`: "issue" or "pr"). It gives a short table: kind,
  repo#number, project, title and flags. To read one item, it uses `gh_read`.

## Metrics and demand

The daemon keeps a demand score per project and daily counts. The web page draws charts from them. The orchestrator
reads them with the `demand` tool.

The demand score of a project is the sum of five parts. Each part counts 1 per thing:

| Part | What |
|---|---|
| `incoming` | Intake issues of the project whose url is not in the queue (any state but done or dropped). |
| `prs` | Intake PRs of the project that need action: needs you, CI failing, or changes requested. |
| `queued` | Queue items of the project in `queued` or `next`. |
| `questions` | Open questions whose asking agent works on the project. Questions of the orchestrator have no project. |
| `assigned` | Intake issues and PRs of the project assigned to you. |

- Projects are in kmalu.toml order. "Other" (no project, key `""`) is a row only when one of its parts is not 0.
- The daemon computes the score again on each change of the intake, the queue and the open questions.
- `.kmalu/metrics.jsonl` has one line per day (local time). A line holds, per project, the last score and parts of the
  day, the open issue and PR counts, and the day's counts: items started, done and merged, questions asked, and the
  wait of each answered question. The line for today is written again when it changes (temp file + rename). Days older
  than 90 go.
- History: 14 daily scores, oldest first. The last one is today, the score now. A day with no line (the daemon was
  off) takes the last known score before it. Before the first line it is 0.
- Project stats (14 days, today included): items started, done and merged, and the median wait of answered questions.
- Views and the web page get a `metrics` message when the numbers change, at most once every 10 seconds, and
  `metrics` in the `status` reply. The shapes (`Metrics`, `DemandRow`, `ProjectStats`) are in
  `src/daemon/protocol.ts`.
- The orchestrator's `demand` tool gives a short table: project, score, the parts, and the change over 14 days.

Review to done: each intake poll asks GitHub for the state of the PR of every queue item in `review`. It is one
GraphQL query through `gh api graphql`, with one alias per PR, and it asks for `state` and `mergedAt` only. A merged
PR moves its item to `done` and counts as merged. A closed PR moves it to `dropped`. An open PR, or one GitHub does
not find, leaves the item in `review`. Without `[[intake]]` blocks this runs only at start and on `intake_refresh`.

## Model usage

The daemon writes one line per finished turn to `.kmalu/usage.jsonl` (mode 0600, append only). The web page shows
trends from it.

A line has: the time, agent id, role, work, project, backend, provider, roster key, model id, auth (`login` or
`api_key`), the token counts, the cost in USD when known, where the cost came from, the turn's length in ms and its
stop reason (`done`, `interrupted`, `error`). It never has prompt text, model text or tool input.

`work` says what the model was used for. It is the agent's chain: a work type (`plan`, `hard`, `build`, `quick`,
`scan`, `docs`, `ui`), `review` or `orchestrator`. A transcript summary is a model call too: it gets its own line with
`work: "summary"`, under the agent whose transcript it shortens. The report keeps `work` on each row, and gives each
agent's totals per model, so the page can show what a model is used on. A line from an older kmalu has no `work`.

Tokens, as each CLI reports them for one whole turn (checked against real runs):

| Backend | Source | Notes |
|---|---|---|
| Claude | The `result` frame: `usage` and `model_usage_since_last_result`. | `usage` covers the turn. Its cost is the sum of `costUSD` per model. `total_cost_usd` adds up the whole process, so kmalu does not use it. |
| Codex | `thread/tokenUsage/updated`. | `last` is one request, `total` the whole thread. The turn is the total at its end minus the total at its start. The first turn of a resumed thread adds up its requests. Codex counts cached input in `inputTokens`; kmalu takes it out. |
| OpenCode | The ACP prompt result `usage`, and `usage_update`. | `usage_update` has the session's running cost; the turn's cost is its change. OpenCode Go reports 0: kmalu keeps that as unknown. |

In every line, `input` has no cache reads or writes, and `output` has the reasoning tokens in it (`reasoning` too).

The cost of a turn, in this order:

1. The CLI's own number (Claude, OpenRouter). A 0 with tokens does not count.
2. `price` on the model's roster entry in kmalu.toml, in USD per million tokens:
   `roster.sonnet.price = { input = 2, output = 10, cache_read = 0.1, cache_write = 4 }`.
3. The built-in table in `src/usage/prices.ts`. It has only prices from the official price pages, with their URL and
   date. Open-weights models are not in it.

With no price, or a price that does not cover the turn (cache tokens with no cache price, a prompt over the price's
size limit), the cost is unknown: never 0. A `login` turn keeps its cost too, but a subscription pays a flat fee: the
page labels it "estimated at API prices".

- The page sends `{ type: "usage", days?: 7 | 14 | 30 | 90 }` (default 30) and gets `{ type: "usage", usage }`. The
  shapes (`UsageReport`, `UsageRow`, `UsageAgent`) are in `src/daemon/protocol.ts`.
- `{ type: "usage", hours: 24 }` (not with `days`) gives the last 24 hours in the same shape. `unit` is `hour`, and
  `days`, `rows[].day`, `workersPerDay` and `byDay` use local hours (`YYYY-MM-DDTHH`). The last one is the current
  hour. Hours with no turns are in `days` too. The hours are real steps of one hour: when the clock goes forward the
  missing hour is not there; when it goes back, the two equal hours are one bucket, so `days` has 23.
- Rows add up the turns per local day, model, provider, backend, role, project and auth. `costUsd` adds only the priced
  turns; `unpricedTurns` counts the rest.
- The daemon keeps the turns of the last 90 days in memory and reads only the bytes added since the last report. At
  start, once the file has lines older than 100 days, it is written again with the last 90 days (temp file + rename).

## Worker history

The daemon keeps one record per run of a worker or reviewer in `.kmalu/workers.jsonl` (mode 0600). It has the brief
(at most 4000 characters), project, branch, base, worktree, work type, queue item, PR, start, close and outcome. The
title is the first line of the brief, or "Review of <task or PR>" for a reviewer. The orchestrator has no record.

- A run starts with `task_start` or `review_run`. It gets a new line at each change, and the last line per key wins.
- It closes with `task_close` or at the end of the review. The outcome is `done` (it reported done), `failed` (it had
  no model left) or `closed` (anything else).
- The key is `<agent id>@<start>`. An agent id can come back: that is a new run.
- A closed run is kept for 30 days. An open run never expires. At start the file is written again without the lines
  it does not need. Session files and usage lines are not touched.
- After a restart, open runs stay open. A run whose agent is gone is closed with the time of its last transcript entry.
- Agents with turns in the last 30 days but no record ran before kmalu kept records. They show as closed runs with
  `recorded: false`, made from `usage.jsonl`: no title, branch or outcome.

The web page has three requests:

| Request | Answer |
|---|---|
| `{ type: "workers" }` | Open runs and closed runs, each with its usage totals. An open run has `live`: its state, model, last activity and `doing`, one line on its last tool call or text. Text that looks like a key is masked in `doing`. |
| `{ type: "worker", key }` | One run: its brief, its turns and its totals per model. `transcript` says if a chat log exists. |
| `{ type: "worker_history", key, before?, limit? }` | The chat log between the start and the close of the run, from `sessions/<agent>.jsonl`. The newest `limit` entries (default 200, at most 500), or those before `before`. `more` says if older ones exist. Entries with the same time stay on one page, so a page can be a little shorter, or longer when they all have one time. |

Totals count only the turns between the start and the close of the run. A `key` that matches no run gets `error`. The
agent id for the file comes from the record, never from the request. A phone cannot send these requests. The shapes
(`WorkerRecord`, `WorkersReport`, `WorkerDetail`) are in `src/daemon/protocol.ts`.

### Worker task lists

Some workers keep a task list in their own tool. kmalu reads it from the run's transcript and gives it as `tasks`: the
items (`todo`, `doing`, `done`), `done`, `total` and the time of the last change. An open run has it in `live`; the
`worker` answer has it for closed runs too. A run without a list has no `tasks`.

| Tool | What kmalu reads |
|---|---|
| `TodoWrite` (Claude) | Each call has the whole list. The last one counts. |
| `TaskCreate`, `TaskUpdate` (Claude) | One task per call. The id of a new task is in the tool's result ("Task #1 created successfully"). An id that comes back starts a new list. |
| `update_plan` (Codex) | Codex sends its plan as `turn/plan/updated`. kmalu writes it to the transcript as a call of `update_plan` with the whole plan. |

Claude Code decides if a session has its list tools. Some versions do not give them to a session without a terminal: then
the worker keeps no list. Texts are cut at 200 characters, and text that looks like a key is masked. The daemon reads
the file of an open run once, and then only the bytes that were added.

## Limits and forecast

The daemon keeps readings of each subscription login's limit windows (for example 5 hours and 1 week) in
`.kmalu/limits.jsonl` (mode 0600), at most one per minute and login. At start, readings older than 35 days are dropped.

| Backend | Source |
|---|---|
| Codex | `account/rateLimits/read` at each health check, and `account/rateLimits/updated` during a turn. Only the plan's own limit: a model with a limit of its own is left out. |
| Claude | `unifiedWindows` in the `rate_limit_event` of a turn. The health check (`claude auth status`) has no limits, so there is no reading before the first turn. A rejected request means 100% for the window it names. |
| OpenCode | None. The login is listed with a `note` and no windows. |

An API key has no limit window and is not listed. `{ type: "limits" }` gives `{ type: "limits", limits }`. Per window:

- `pacePercent`: what an even use would have reached now.
- `percentPerHour`: the last reading minus the first one, over the readings of the last 3 hours, or since the window
  began if that is shorter. It needs two readings at least 10 minutes apart, because providers round to whole percents.
- `projectedPercent`: the last reading plus that rate until the reset. `runsOutAt`: when it reaches 100%, if that is
  before the reset.
- `risk`: `exhausted` (100% used), `over` (projected 100% or more), `tight` (85% or more), `ok`, or `unknown` (not
  enough readings, or the window has reset and no reading came since).
- `history`: the readings since the window began, at most 200.

A reset starts a new history. A provider can report a wrong window for a moment, so a reading with another reset time
(more than 10 minutes off) or with less use (more than 2 points) waits for a second one that agrees. Until then the
report keeps the old window. A window at 0% may move its reset time.

## Burn rate

`{ type: "burn" }` gives `{ type: "burn", burn }`: the projects and the worker runs that finished a turn in the last 60
minutes, from `usage.jsonl`. A turn that still runs is not in it. The window is one hour, so the sums are rates per hour.

- `tokensPerHour` has all tokens, cache reads too. `costPerHour` adds only the priced turns; `unpricedTurns` counts the
  rest. Without a priced turn there is no cost.
- `limits`: the row's part of each limit window's `percentPerHour`. It is an estimate: the rate is shared by the cost of
  each row's turns on that login, or by tokens when one of the turns has no price.
- The orchestrator has no worker row. Its turns are in the project row with the key "".
- Project rows and worker rows show the same turns. Do not add them up.

## Machine stats

While it runs, the daemon samples the computer once a minute: CPU, memory, the disk of the workspace and the load. It
keeps 24 hours in memory as 5-minute averages; a restart starts again. `{ type: "machine" }` gives
`{ type: "machine", machine }`: `host`, `now` and `history`. There is no `now` in the first seconds, or when reading fails.

| Value | Linux | macOS |
|---|---|---|
| CPU | Change of the CPU times between two samples. | The same. |
| Memory | `/proc/meminfo`: total minus available. | `vm_stat`: programs, wired and compressed. The file cache does not count. |
| Disk | Used part, as `df` counts it. | The same, for the whole APFS container. |
| Power | Not given: the system lets only root read it. | `ioreg`, on laptops. |
| Temperature | The CPU's zone in `/sys/class/thermal`, if there is one. | Not given: it needs root. |

A value that the system does not give is left out. A phone cannot ask for `limits`, `burn` or `machine`. The shapes are
in `src/daemon/protocol.ts`.

## Health and covered escalation

Each backend login is checked at start and every `daemon.health_minutes` (default 60); the result goes to the router
and to `kmalu status`. A worker on a model in `models.covered_escalation.from` (default GLM-5.3 Flash and DeepSeek
V4.1 Flash) that is stuck (asks `blocked` or `escalation`, or has no model left) while
every OpenAI and Anthropic model of its chain is out moves once to `covered_escalation.to` (default Grok 4.7 high).
The orchestrator is told.
