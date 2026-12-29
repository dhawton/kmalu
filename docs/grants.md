# Temporary task permissions

**Grants guard against worker mistakes.** A full-access orchestrator runs as the owner and
is trusted like the owner. Grants offer no protection against a full-access orchestrator.
The same applies to other processes with full account access. They can create a terminal,
change their environment, speak the local socket protocol or edit local state. The interactive
check helps prevent accidental changes. It cannot prove who is at the keyboard.

A grant starts in one of two ways. You run `kmalu grant` in a terminal (below). Or a worker asks
with `request_grant`, and you approve its question in `kmalu view`, on the web page or on the
phone (see "Worker requests").

## CLI

Use the CLI for grants you start yourself, and to list and revoke grants. Run these commands against a running daemon. The workspace defaults to the current folder.

```sh
kmalu grant <task> <grant> [--for 2h] [dir]
kmalu grants [dir]
kmalu revoke <task> <grant|all> [dir]
```

Run `grant` and `revoke` yourself in a terminal. The CLI shows the exact command, task start
time, and scope or list of permissions to withdraw. Check the workspace, task, canonical
destination and duration before typing the displayed phrase, such as `grant build-1 admin` or
`revoke build-1 all`. The phrase includes the permission kind. Check the full destination
in the displayed command. The daemon allows one pending change per workspace. It waits up to two minutes
for confirmation on the same connection.

Both stdin and stdout must be TTYs. The CLI reads confirmation directly from `/dev/tty`.
An unavailable terminal, a wrong or incomplete reply, or a tool environment aborts the
change. The daemon marks backend processes and their child shells with the agent ID and
role. The CLI refuses even empty values for `KMALU_AGENT`, `KMALU_ROLE`, `KMALU_SOCKET`,
`KMALU_TOKEN` and `KMALU_TOKEN_FILE`. The read-only `grants` command works in a pipe.

A grant lasts two hours by default. Use a positive whole
number followed by `s`, `m` or `h`, up to 24 hours. Granting the same permission again replaces
its deadline. `grants` lists the task, permission, UTC deadline and backend scope. Revoke one
entry by its listed name or use `all` for one task.

```sh
kmalu grant build-1 'host:packages.example.org' --for 30m
kmalu grant build-1 'write:/opt/build cache'
kmalu grant build-1 'socket:/var/run/example'
kmalu grant build-1 admin --for 10m
kmalu grants
kmalu revoke build-1 admin
kmalu revoke build-1 all
```

- `admin` removes the worker sandbox. A read-only task refuses this and `write:`.
- `write:` permits writes under one additional folder. `socket:` allows Unix socket
  connections under one folder. A socket may control a privileged service, so review what
  the service can do. Use existing absolute directories. Root, traversal, control characters
  and glob patterns are rejected. The daemon resolves symlinks before approval and stores the
  canonical folder. A missing or redirected destination loses its permission on recheck.
  Neither grant may cover the daemon state or socket folder, their parents or their
  descendants. The daemon checks aliases too, including symlinks. The local socket is for
  processes running under the same account. Keep it outside worker access.
  Avoid granting writes to folders holding kmalu configuration, tool scripts, schemas
  or prompts. The daemon may execute or load changed files outside the worker sandbox.
- `host:` takes one host name without a scheme, port or wildcard. This can be an IPv4
  address, a loopback host or a private network name. Review the destination carefully.
- Read-only tasks may request host and socket access. Consider whether a service allows
  indirect writes before approving. These permissions only extend fenced Claude workers.

## Worker requests

Only workers get `request_grant`. Supply `grant` and `why`, and optionally `for` (default `2h`,
at most `24h`). The daemon binds the request to the calling task. It checks the grant at once
with the CLI rules: the syntax, symlinks, the daemon folders, read-only tasks and the duration.
A bad request fails at once and opens nothing. The peer message rate limit also applies to
requests. One request per task and grant can wait at a time.

A good request opens an approval question for you. It shows the task, its start time, the
exact canonical grant, the duration, the backend scope and the worker's reason. A host or
socket grant also says when it is inactive on the worker's current backend. The orchestrator
gets a message that the request is open, and later the result. It has nothing to relay.

- In `kmalu view`, type `y` to approve or `n` to deny, then Enter.
- On the web page, click **Allow** or **Deny**. **Reason…** sends a reason with a deny.
- On the phone, each answer needs a fresh passkey assertion, like every approval (see
  "Approvals need the passkey" in `phone.md`). Without one the daemon answers
  `approval_needs_passkey` and does nothing.

An approval applies the grant exactly like `kmalu grant`. The audit record, the task state,
the notice to the worker and the turn-edge change are the same. The grant lasts from the moment
you approve. The daemon resolves the destination again first. If it changed, the daemon refuses,
shows you a notice and tells the worker. A deny writes a `deny` record to
`.kmalu/messages.jsonl` and tells the worker and the orchestrator.

Only a `user_reply` from a human client (a view, the CLI, the web page or a phone) to that exact
question id answers it. No model tool can answer it. The orchestrator's `answer` and `ask_user`
cannot, a bus message cannot, and text such as "approve the grant" typed to the orchestrator
does not grant. A worker's tools connection cannot send `user_reply`.

A request expires after one hour without an answer, and when its task closes or its worker goes
away. The question then disappears from all clients. The worker and the orchestrator get a
notice. Requests live in memory only: a daemon restart drops them, and the worker asks again.

The threat model stays the same. Grants guard against worker mistakes. A fenced Claude worker
cannot reach the daemon socket: its sandbox allows Unix sockets only in its worktree, its
temporary folder and granted socket folders, and a grant may never cover the daemon socket
folder. So it cannot answer its own question. A Codex worker on a writable task already runs
with `danger-full-access`. It runs as your account and could reach the socket like any other
local process. An OpenCode worker has open networking, which includes local sockets. A worker
with `admin`, or a Claude worker with `sandbox = "off"`, is not fenced either. These workers can
reach the socket. Grants never protected against them.

## Backend scope

| Backend | Regular worker | Temporary changes |
|---|---|---|
| Claude | Fenced by default | Adds literal write folders, hosts and Unix socket folders to the existing sandbox. Admin uses `bypassPermissions` without sandbox settings. |
| Codex | Already `danger-full-access` for writable tasks | Admin keeps full access. No selective host or socket support. Read-only stays read-only. |
| OpenCode | macOS sandbox-exec with open networking | Adds write folders. Admin skips sandbox-exec. No selective host or socket support. |

A narrow grant never switches a worker to full access. A grant can be inactive on a backend
without selective support and take effect on a later switch to a supporting backend. Revoking
admin restores the underlying policy with any unexpired narrower permissions. Existing
workspace settings still apply, including Claude's `sandbox = "off"`. Read-only workers retain
their backend restrictions even with that setting.

## Lifetime and audit

Changes take effect at a turn boundary. The daemon notifies the worker, retires the previous
backend and resumes its session ID with the new policy. The usual model-switch and failed-resume
handover rules still apply. A running turn may finish. Revocation cannot undo earlier actions
or stop independent processes already launched by an unsandboxed worker.

The task record in `.kmalu/daemon-state.json` holds absolute issue and expiry times. Downtime
counts. Restart checks the log chain and matches each saved permission to the latest audit
record for that task instance before workers resume. Closing a task retires its grants,
and reusing its name starts with the normal policy. The hash-chained bus log in
`.kmalu/messages.jsonl` records grants, revocations and expiry, including the task start time
and affected permissions. The log and daemon state share the same local account trust boundary.
