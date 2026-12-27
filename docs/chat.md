# Owner chat commands

Send a command by itself in the orchestrator chat in `kmalu view`, the signed-in web page or a paired phone.
Terminal and signed-in web chat accept all four commands. Paired phone chat accepts `/help`, `/version` and `/reload`.
On a [grouped web page](web.md#grouped-pages), commands including `/restart` apply to the selected workspace.
Each workspace must list the other in `web.group`. The raw protocol `restart` message remains CLI-only.
The daemon replies only in the sending chat, even while the agent works. These replies stay out of the model's
transcript. Commands are lowercase and take no arguments. Unknown commands, edits to queued input, worker messages
and replies to questions follow their usual paths. In the terminal, answer an open question first.
Terminals supporting bracketed paste keep pasted lines together until Enter. In the web page, use
the question's reply field to answer it. The separate chat box still accepts commands.

| Command | Result |
| --- | --- |
| `/help` | List the commands. |
| `/version` | Show the running daemon's version, build and commit, plus the orchestrator backend and model when known. |
| `/reload` or `/reload-config` | Read and validate `kmalu.toml`, apply safe project changes and list active projects and pending settings. |
| `/restart` | Use the [normal daemon restart](daemon.md#restart). Phone chat refuses `/restart`, even with a passkey. A managed service returns its restart command. |

## Reloading projects

After adding a project to `kmalu.toml`, send `/reload`. Check the **Active projects** list in the reply before
starting a task. `kmalu check` reads the file on disk. A successful check alone leaves the running daemon unchanged.

New projects and changes to folders, worktree templates, umbrella mode and read-only defaults take effect for
future tasks. Running tasks keep their worktrees, access and model policy. Project removals and changes outside
`[projects]` require a restart. A project with a changed model deny list, approval rule or per-project route stays
as it was until restart. A new project that depends on a pending route or model definition also waits. Keep a
project registered while tasks still need it. Intake keeps a removed project's last repository mappings until
restart or re-registration.

If an outstanding numeric PR approval such as `lgtm 7` could point to a different repository after a change,
finish that approval first. Both `/reload` and `/restart` refuse the change until then.

If validation fails, the active configuration stays in place. Run `kmalu check` in the workspace for details,
correct the file and send `/reload` again. Sending `/restart` never grants the orchestrator permission to restart.

## Restarting from chat

Terminal and signed-in web commands need no extra passkey. Sending a command clears any earlier
natural-language restart approval. Restore any missing task projects in `kmalu.toml` or close their tasks first.

`/restart` refuses while a task is starting or closing, or while an agent has input waiting to be recorded.
This includes input held by a failed agent. Retry the agent when a model is available and let that input run.
An active turn whose input is already recorded can be interrupted. The replacement restores saved tasks and
sessions, but an interrupted operation may need follow-up. Wait for sensitive operations to finish first.

During shutdown the daemon rejects new messages, replies and requests to start or end planning. After
reconnecting, retry the request or answer the question if it is still open.

Answering a question with `/restart` sends the literal reply. The existing plain `restart` answer from
terminal or signed-in web still authorizes the orchestrator to call `restart_daemon`. Neither reply launches
a replacement on its own.
