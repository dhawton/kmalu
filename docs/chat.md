# Owner chat commands

Send a command by itself in the orchestrator chat in `kmalu view`, the signed-in web page or a paired phone.
The daemon replies directly in the current chat, even while the agent works. These replies stay out of the model's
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
project registered while tasks still need it.

If validation fails, the active configuration stays in place. Run `kmalu check` in the workspace for details,
correct the file and send `/reload` again. The chat command never grants the orchestrator permission to restart.
