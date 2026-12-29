# The web page

The daemon serves a web page for its workspace. The page shows the same agents, questions and live output as
`kmalu view`, and you can type to agents and answer questions there. It runs inside the daemon: no other process.
PR and issue references in agent text and notices open GitHub in a new tab.

## Open it

```
kmalu web [dir]             print a login link and open it in the browser
kmalu web [dir] --no-open   only print the link
kmalu status [dir]          shows the page URL and any TLS certificate
```

The login link works once and for 10 minutes. It gives the browser a session cookie for 30 days. The session
stays valid when the daemon restarts. Run `kmalu web` again for a new link, or for another browser.

On macOS `kmalu web` opens the link with `open`. On Linux it uses `xdg-open` when a display is set. Otherwise it
only prints the link.

## Config

```toml
[web]
listen = "127.0.0.1:3860"   # default. "off": no web page. Port 0: any free port
group = ["../work"]         # optional: other workspaces on this machine on the same page (see "Grouped pages")
```

- No `[web]` block: the page is on, at `127.0.0.1:3860`. When 3860 is in use, the daemon tries 3861, 3862 and so on
  up to 3869.
- A port you set is used as it is. When it is in use, the daemon logs it and runs without the web page.
- Loopback addresses such as `127.0.0.1`, `[::1]` and `localhost` use HTTP. A LAN address always uses HTTPS.
- The web page never stops the daemon. A port it cannot open is one line in `.kmalu/daemon.log`.

## Open the page on the LAN

Set the address of the machine that runs the daemon. List the **clients** that may connect, one IP address
or CIDR range per entry. Keep the list as small as possible.

```toml
[web]
listen = "192.168.1.20:3860"
allow = ["192.168.1.0/24", "10.0.0.5", "fd00::/8"]
```

Use `0.0.0.0:3860` or `[::]:3860` to listen on all interfaces. Put brackets around an IPv6 listen address.
A LAN listener needs at least one entry in `allow`. Loopback clients are always allowed. An IPv4 address
mapped into IPv6 counts as IPv4. The daemon checks the peer on each request, including WebSocket upgrades.
A firewall may also need to allow the port from these clients.

Restart the daemon. Run `kmalu web --no-open` on that machine and open the first line on the other machine.
Keep the login link private. If the `.local` name does not resolve, replace it with a listed LAN address.
On the first visit, compare the browser's SHA-256 certificate fingerprint with the one from `kmalu web`
or `kmalu status`. Accept the self-signed certificate only if they match.

The daemon keeps the key in `.kmalu/web.key` (mode 0600) and the certificate in `.kmalu/web.crt`.
On start it signs a new certificate with the same key if the names or addresses changed or fewer than
30 days remain. Check the new fingerprint before accepting it. To supply your own PEM files, set both
`tls_cert` and `tls_key` in `[web]`. Relative paths start at the workspace folder.

## Let's Encrypt with DNS-01

Use a domain you control. In your internal DNS, point the page name at the daemon's LAN address with an A
or AAAA record. The daemon needs to write temporary TXT records in public DNS and query the authoritative
name servers directly. The page can stay on the LAN.

**Certificate Transparency logs are public.** Anyone can see the names in a Let's Encrypt certificate.
A wildcard such as `*.lan.example.com` keeps individual host names out of the logs.

Add this block below the LAN settings. Leave out `tls_cert` and `tls_key`. Enabling ACME registers an
account and agrees to the [Let's Encrypt subscriber agreement](https://letsencrypt.org/repository/).

```toml
[web.acme]
names = ["kmalu.lan.example.com"]
email = "ops@example.com"            # optional
provider = "cloudflare"
token_env = "CLOUDFLARE_API_TOKEN"
# staging = true                     # test certificates are untrusted
```

Give the daemon a Cloudflare API token with DNS Edit and Zone Read for this zone. Set the named
environment variable or replace `token_env` with `token_file = "~/.config/kmalu/cf-token"` (mode 0600).
Never put the token in `kmalu.toml`.

For another DNS provider, set `provider = "exec"` and `hook = "/path/to/dns-hook"` and omit both token
settings. The hook gets `set <fqdn> <txt-value>` to add a TXT record and `unset <fqdn> <txt-value>` to
remove just that value. Exit with zero on success.

The first name goes in the login link. For a wildcard the link uses `kmalu` as the first label.
Choose one label under the wildcard and make sure the name resolves before opening the link.

The daemon checks on start and every 12 hours. It renews with fewer than 30 days left and backs off
after errors (8 hours). A change to `[web.acme]` ends that wait: the next start tries again at once. Until the first certificate is ready it serves a self-signed one. It saves the account key,
server key and certificate in `.kmalu/acme/`. The web listener reopens on the same port with the new
certificate. The page reconnects and your session stays signed in. If the new listener fails, the daemon
tries the previous certificate again and logs the result. `kmalu check` reports the files on disk.
`kmalu status` shows the active certificate and the last renewal error, if any.

## Ports below 1024

The default port needs no setup. This part is only for a port below 1024 that you set in `[web] listen`.

Linux lets only root open ports below 1024. The daemon then logs the fix and runs without the web page.
`kmalu check` shows the same hint. For example, to allow normal users to open port 443 and up, run once:

```
echo 'net.ipv4.ip_unprivileged_port_start=443' | sudo tee /etc/sysctl.d/90-kmalu.conf && sudo sysctl --system
```

macOS lets a normal user open a port below 1024 only on all addresses, never on `127.0.0.1` or `::1`. So on macOS,
use a port of 1024 or more. `kmalu check` says so too.

## Security

Other programs and web pages on the same machine can reach loopback too.

- To guard against DNS rebinding, the server checks the host and port. It accepts loopback names. A LAN listener
  also accepts the machine's name, its `.local` name, its addresses and any configured ACME names.
- After 10 failed login attempts in a minute, that address must wait for the rest of the minute.
- HTTPS sessions have a `Secure` cookie and use `wss://` for the WebSocket.
- `Origin` must be the page's own origin on the WebSocket and on every request that is not GET or HEAD. Else 403.
- `/api/*` and `/ws` need the session cookie (`HttpOnly`, `SameSite=Strict`). Else 401. The cookie is named
  `kmalu_session_<port>`: browsers share cookies across ports, so each workspace's page needs its own name.
- Every response has `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and
  a Content-Security-Policy that allows only the page's own scripts and connections.
- A WebSocket frame may be at most 1 MiB.
- The browser may send only `status`, `subscribe`, `unsubscribe`, `input`, `interrupt`, `user_reply`,
  `intake_refresh`, `queue_add`, `queue_move`, `plan_start`, `plan_done`, `history_before`, `usage`, `workers`,
  `worker`, `worker_history`, `limits`, `burn` and `machine`. Anything else (for example `shutdown` or grants) gets an error and is not passed on. The server checks the field types first; the daemon checks the rest.

Sessions are in `.kmalu/web-sessions.json` (mode 0600). The file holds only the SHA-256 of each cookie, so the file
alone cannot log in. Delete the file and restart the daemon to end all sessions.

## How it works

- `GET /login?token=...`: a good token sets the cookie and redirects to `/`.
- `GET /api/info`: the workspace, owner, machine, version and pid. `workspaces` lists every workspace of the page,
  the own one first: `{ name, machine, local, own?, dir, state, online, grouped, reason? }` (see "Grouped pages").
- `GET /ws`: a WebSocket. The server does the protocol `hello` as a `view` client. The first message is the
  daemon's `welcome`, then the same messages `kmalu view` gets. One text frame is one JSON message
  (`src/daemon/protocol.ts`).
- The work queue (see "Work queue" in `daemon.md`): the `status` reply has `queue`, and each change comes as
  `{ type: "queue", items }`. The page changes it with:
  - `{ type: "queue_add", project, title, source?, state? }`: a new item, added by the user. `state` is `queued`
    (default) or `next`. `source` defaults to `{ kind: "asked" }`.
  - `{ type: "queue_move", id, state?, before? }`: a new state (`queued`, `next`, `review`, `done` or `dropped`)
    and/or a new place: just before item `before`, or at the end of the state.
  - Both are answered with `ok` (`re` is the message type) and a `queue` message, or with `error`.
- `POST /phone/pair/start` and `/phone/pair/finish`: phone pairing, on a LAN listener with `[phone] enabled` only
  (see `phone.md`). No cookie and no `Origin` check.
- `/assets/*`: the hashed build files. A missing one is a 404.
- Other paths: the built page (`web/`, built into `src/web/assets.generated.ts`). Without a build, `/` shows a short
  note: run `bun run build:web`.

## Approvals

A CLI tool call that waits for your yes or no (see "Permission prompts" in `daemon.md`) is an approval. So is a
worker's grant request (see "Worker requests" in `grants.md`): it shows as `kmalu grant` with the exact command, the
scope and the worker's reason. Questions from agents and from Claude's own question tool stay questions.

- **Needs me** on the Overview shows approvals first, apart from the questions. Each shows the agent, the tool and
  its input in a small code block. Long input is folded: click **Input** to open it.
- **Allow** sends `user_reply` with "yes". **Deny** sends "no". **Reason…** opens a field: **Deny** then sends
  "no: <reason>", and the agent gets "The user said no: <reason>".
- For a grant request, **Allow** grants it at once, like `kmalu grant`. Nothing else to type.
- An agent's page shows its own approvals the same way.
- The tab title starts with the count of open questions and approvals, for example `(2) kmalu · Overview`.

## Planning

Planning mode of the orchestrator (see "Planning mode" in `daemon.md`) shows on the page:

- The workspace card and the orchestrator's page show a **Planning: <topic>** badge and the plan file.
- On the orchestrator's page, **Plan** asks for a topic and, if you want, an existing plan file. It sends
  `plan_start`.
- **Start the work** sends `plan_done`: the orchestrator starts the work for the plan.
- **Drop plan** asks you to confirm on the page, then sends `plan_done` with `force: true`. Planning ends and no work
  starts. A saved plan file stays.
- When the plan file is not saved yet, **Start the work** shows the reason and offers **Drop plan**.
- The server checks the fields: `topic` must be a string, `file` a string, `force` true or false.

## GitHub data

The daemon's GitHub intake (see "Intake" in `daemon.md`) reaches the page in these messages:

- The `status` reply has `intake` (`{ fetched?, items, error? }`) and `projects` (each project key from kmalu.toml
  with its GitHub repos, in kmalu.toml order). `projects` is there also without intake.
- `{ type: "intake", intake }` is pushed to every page after each poll, good or failed.
- The page sends `{ type: "intake_refresh" }` to poll now. The daemon answers `ok` at once; the `intake` push comes
  when the poll ends.

The shapes (`IntakeItem`, `IntakeState`) are in `src/daemon/protocol.ts`. Items never hold an issue's text, a PR's
description or comments.

## Metrics

The daemon's metrics and demand score (see "Metrics and demand" in `daemon.md`) reach the page in these messages:

- The `status` reply has `metrics`: `{ demand, projects, updated }`.
- `{ type: "metrics", metrics }` is pushed to every page when the numbers change, at most once every 10 seconds.
- `demand` has one row per project: `{ project, score, parts, history }`. `parts` has `incoming`, `prs`, `queued`,
  `questions` and `assigned`. `history` has 14 daily scores, oldest first; the last one is today. `project` is `""`
  for Other.
- `projects` has the stats for the project page: `{ project, openIssues, openPrs, started14, done14, merged14,
  questionWaitMs14? }`. The 14-day counts include today.

The shapes are in `src/daemon/protocol.ts`.

## Model usage

**Limits** shows each subscription login. The solid bar shows how much you have used. The mark shows
where you would be at an even pace. The stripes show how much more you may use by the reset at the
recent rate. In the chart, the solid line shows readings, dots show even pace and dashes show the forecast.
Hover over a chart or focus it and use the arrow keys to read a sample.

**Tight** means the forecast reaches at least 85%. If the limit may run out, the page shows when.
If it has run out, it shows the reset time. Readings older than 30 minutes show their age.
The Overview links the most urgent limit to the top of Usage.

**Burning now** lists the projects and workers that used a model in the last hour. It shows tokens
(including cache reads and writes), estimated cost and models. Where a limit has a known rate, it also
estimates how much of that limit each row uses per hour. Project totals include workers.
The page asks for `limits` and `burn` every minute. The date range applies to **Totals** and the charts below.

**Usage** opens on the last 7 days, including today. You can also pick 14, 30 or 90 days.
Pick **24 hours** to see each hour through the current one. The hours use the workspace's local time.
When the clock goes back, the two hours with the same label share one bucket.
The page refreshes every minute while open.
Changes compare the range with the one just before it, where the reports cover both.
For **24 hours**, the page can compare after it has seen the full previous 24 hours in this tab.
Workers count once per workspace, even if they worked on several projects or days.

Open a row in **By model** to see where its tokens went. The page shows each use, each project and the
five agents with the most tokens on that model. **Summaries** means transcript summaries. Older turns
show **Not recorded**. Each agent's use is its last recorded work across models, excluding summaries.

Pick a model under **Daily trends** or click **Show daily trends** in its row. This filters tokens and cost
and groups them by use. **Clear** brings back all models. Worker counts and the rest of the page always
cover all models.

The lines show tokens in, out and combined. Hover or focus the chart and use the arrow keys to read a day or hour.
Group estimated cost and **Daily values** by model, use, project or role. Open **Daily values** for exact
token counts and cost. Input excludes cache reads and writes. Output includes reasoning.
Each table has its own hourly or daily token and cost charts. Pick a name in the legend to highlight it in both
charts. Pick it again to clear the highlight. Click a table heading to sort. The worker charts show the
first ten workers in that order and group the rest as **Other**.

Estimated cost includes only turns with a known price. The model and project tables show whether the CLI
reported the cost or the daemon estimated it from rates. Mixed rows give the turn count for each source.
Subscription usage is estimated at API prices. A model without a price shows **unknown**.

The page asks for model usage with `{ type: "usage", days?: 7 | 14 | 30 | 90 }` and gets `{ type: "usage", usage }`:
turns, tokens and estimated cost per day, model, use, role and project, workers per day, and totals by model
and by day for each agent. For hourly usage it sends `{ type: "usage", hours: 24 }`. The report has
`unit: "hour"` and uses `YYYY-MM-DDTHH` keys in place of dates. See "Model usage" in `daemon.md`.

## Workers

**Workers** shows open runs and runs that closed in the last 30 days. The totals cover both lists.
Each open card shows the last step, the branch and worktree, and tokens for up to 50 recent turns.
If the worker keeps a task list, the card shows the number done and the task in progress.
Open the run to see the checklist. Pick **Show all** for a long list.
**Live agent** opens the agent's page where you can send a message.

Search closed runs by title, agent id or branch. Filter by project, role, model or outcome. Click a heading
to sort within each day. **Limited data** means only usage records were available for the run.

Open a title to see the brief, timing, models, tokens and estimated cost. Switch between **Per turn** and
**Running total** for tokens. Dashed vertical lines mark model changes. Cost adds up priced turns only.
The chat log is read-only. **Load older entries** adds earlier messages above the ones on screen.
The list and open runs refresh every 30 seconds. Closed runs stay as loaded.

The page asks for `workers`, then `worker` by run key for the turn data. It reads `worker_history` by the
same key, with `before` set to the oldest time on screen for earlier entries. The key includes the start
time, so two runs of the same agent have separate links. `bun run mock:web` serves sample runs and usage.

## Health

**Machine** shows CPU, memory and disk use on the machine that runs the daemon. **High** means 85%
or more. The charts cover the last 24 hours. Focus a chart and use the arrow keys to read a sample.
Power and temperature appear when the machine reports them. The page asks for `machine` every minute.

`{ type: "limits" }`, `{ type: "burn" }` and `{ type: "machine" }` ask for the limit forecast, the use of the last hour
and the computer's stats. See "Limits and forecast", "Burn rate" and "Machine stats" in `daemon.md`. The mock server has
invented data for all three.

## Grouped pages

kmalu runs one daemon per workspace, and by default a daemon's page shows only its own workspace. Two or more
workspaces on the same machine can share one page. This needs both sides: each workspace lists the other in
`[web] group`. One side alone does nothing.

```toml
# personal/kmalu.toml: this daemon serves the page
[web]
group = ["../work"]

# work/kmalu.toml: no page of its own, but it agrees to be on personal's page
[web]
listen = "off"
group = ["../personal"]
```

- `group` holds workspace folders. A relative folder is relative to the workspace folder. `~` is your home folder.
  Folders are compared by real path, so a symlink or `../` does not matter.
- Usual setup: one daemon serves the page, the others set `listen = "off"`. Both may serve a page too: each page then
  shows the group.
- A group never spans machines. The serving daemon reaches the others only through their unix sockets
  (`.kmalu/daemon.sock`).
- Nothing is copied between workspaces. Each keeps its own GitHub login, intake, queue, metrics, agents and files.
  The page only shows them side by side.

How it works:

- The serving daemon connects to each workspace in its `group` as a `view` client, like `kmalu view`, with
  `hello { client: "view", group: "<its own folder>" }`. The other daemon refuses unless its own `group` lists that
  folder. Its `welcome` has `group`, the real paths of its own `group` folders, and the serving daemon checks that its
  own folder is in it too. So both sides check. A daemon from before grouped pages sends no `group`: the page shows it
  as not grouped, with the reason.
- The other daemon also takes only the message types the page may send from a grouped connection. Everything else
  gets an error there too.
- Every message between the server and the browser has `workspace`: the label of the workspace it comes from or goes
  to. The label is `name` from that workspace's `kmalu.toml`. In `welcome`, the label replaces the workspace folder.
- The browser adds `workspace` to what it sends (answers, input, interrupt, queue changes, intake refresh, planning).
  The server passes it to that workspace's daemon only. A message without `workspace` goes to the own daemon. An
  unknown workspace, or one that is not online, gets an error.
- The page's login is the serving daemon's login. The other daemons never see browser cookies.
- The `group` check is about consent, not a lock: any program of the same user can open a daemon socket anyway.
- Each workspace has a state: `online`, `not_grouped` (the other side does not list this workspace, or its kmalu is
  too old), `offline` (no daemon answers) or `connecting`. The page shows it on the workspace card with the reason.
  The server sends `{ type: "peer", peer }` when it changes. While a page is open, a workspace that is not online is
  tried again every 10 seconds. A workspace that is down never stops the serving daemon.

On the page, the header, every card, project row and question carry the workspace label. The filter above the
Overview shows All or one workspace. Links to another workspace's agent or project page start with `#/w/<workspace>/`;
the short links (`#/agent/<id>`, `#/project/<name>`) are the own workspace. A page without a group looks as before.

The code is in `src/web/` (`group.ts` for grouped pages).
