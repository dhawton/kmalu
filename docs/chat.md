# Owner chat commands

Send a command by itself in the orchestrator chat in `kmalu view`, the signed-in web page or a paired phone.
On a [grouped web page](web.md#grouped-pages), commands including `/restart` apply to the selected workspace.
The daemon replies only in the sending chat, even while the agent works. These replies stay out of the model's
transcript. Commands are lowercase and take no arguments. Unknown commands, edits to queued input, worker messages
and replies to questions follow their usual paths. In the terminal, answer an open question first.

| Command | Result |
| --- | --- |
| `/help` | List the commands. |
| `/version` | Show the running daemon's version, build and commit, plus the orchestrator backend and model when known. |
| `/reload` or `/reload-config` | Read and validate `kmalu.toml`, apply safe project changes and list active projects and pending settings. |
| `/restart` | Use the [normal daemon restart](daemon.md#restart). The phone protocol refuses restarts, even with a passkey. A managed service returns its restart command. |

## Reloading projects

After adding a project to `kmalu.toml`, send `/reload`. Check the **Active projects** list in the reply before
starting a task. `kmalu check` reads the file on disk. A successful check alone leaves the running daemon unchanged.

New projects and changes to folders, worktree templates, umbrella mode and read-only defaults take effect for
future tasks. Running tasks keep their worktrees, access and model policy. Project removals and changes outside
`[projects]` require a restart. A project with a changed model deny list, approval rule or per-project route stays
as it was until restart. A new project that depends on a pending route or model definition also waits. Keep a
project registered while tasks still need it. Chat restart checks for missing task projects before stopping.
It also refuses to drop queued agent input. Wait for those messages to run before trying again.
Terminal and signed-in web commands need no extra passkey. Sending a command clears any earlier
natural-language restart approval.

If an outstanding numeric PR approval such as `lgtm 7` could point to a different repository after a change,
finish that approval first. Both `/reload` and `/restart` refuse the change until then.

If validation fails, the active configuration stays in place. Run `kmalu check` in the workspace for details,
correct the file and send `/reload` again. Sending `/restart` never grants the orchestrator permission to restart.
