# Phones

A phone app can talk to the daemon. The phone pairs once, on the LAN, with a passkey. After that it proves itself with
a device key. This page covers pairing, the device list, sessions, the relay pipe and the config. The app itself is not part of kmalu.

## Config

```toml
[phone]
enabled     = true
rp_id       = "relay.example.com"   # WebAuthn relying party id: the host that serves the app's assetlinks.json
app_origins = ["android:apk-key-hash:<b64u SHA-256 of the app signing certificate>"]
device_days = 30                    # device key lifetime, 1 to 365
restart     = false                 # also needs local permission for each passkey
```

- `[phone]` is off unless `enabled = true`.
- `enabled` needs `rp_id` and at least one entry in `app_origins`.
- Each origin is `android:apk-key-hash:<b64u>`: the hash of the app's signing key. Web (`https://`) origins are
  refused, so a page on another host can never stand in for the app.
- Pairing needs the web page on a LAN address, with HTTPS and an `allow` list (see "Open the page on the LAN" in
  `web.md`). A loopback page has no pairing.
- `kmalu check` shows the phone settings and how many phones are paired.

## Pair a phone

```
kmalu pair [dir] [--name <name>]   a one-time code and a QR code (needs the daemon)
```

`kmalu pair` prints the LAN page host, an 8-character code such as `7KQ3-M9XD`, the name of the phone and a QR code.
In the app, scan the QR code or type the host and the code. The QR code is only a typing shortcut. The code is what
counts.

- The code works once and for 10 minutes. A new `kmalu pair` replaces a code that is not used yet.
- 5 wrong codes kill the code. Run `kmalu pair` again.
- One client address may send 3 wrong codes in 10 minutes. After that, the daemon refuses that address (also with the
  right code), and its tries no longer count against the code. So one device or web page on the LAN cannot kill the
  code. All addresses together may send 12 wrong codes in 10 minutes; then every start is refused until the 10
  minutes end.
- The code uses Crockford base32: the app may send it in lower case, with or without the dash. `O` counts as `0`,
  `I` and `L` count as `1`.
- `--name` sets the name. Without it, the daemon takes the name the app sends, if it is free, else `phone1`,
  `phone2` and so on. A name has 1 to 32 letters, digits, dots, dashes or underscores. Each name is used once.
- On the first visit, check the certificate as for the web page. The app keeps a pin of the certificate key.
- When the phone is added, `kmalu view` and the web page show "Phone '<name>' added".

## Devices

```
kmalu devices [dir]                  list passkeys and device keys
kmalu devices allow-restart <name> [dir]   enable restart for one passkey
kmalu devices deny-restart <name> [dir]    disable restart for one passkey
kmalu devices revoke <name> [dir]    remove the passkeys and device keys with that name
```

- The list shows the name, when it was made, when it was last used and, for a device key, when it expires. It
  shows restart permission for each passkey and never shows keys.
- Both restart permission commands require the local CLI and a running daemon. Only the named passkey
  gets permission. A device key renewal keeps it. Revoking the passkey removes it, even if a phone pairs
  again with the same name. A failed removal applies in memory until a save works. Retry before stopping.
  While stopped, set `[phone] restart = false` before starting or use `devices revoke` to unpair offline.
- A device key expires after `device_days`. The app then signs in with the passkey again and gets a new device key.
  That new key replaces the old device keys of that passkey. It always takes the passkey's name, whatever name the
  app sends. So the name in the list and in the notices is always the name to revoke.
- Revoke removes the passkey with its device keys, and closes the phone's open sessions at once. A device key's name
  also takes its passkey with it. Views show "Phone '<name>' revoked". To use that phone again, pair it again.
- When no daemon runs, `kmalu devices revoke` changes `.kmalu/devices.json` itself and says so. It takes the
  daemon's lock first, so no daemon starts while it writes. If a daemon is starting or stopping, try again.
- Do not edit `devices.json` by hand while a daemon runs: the daemon keeps the list in memory and writes it back.

The daemon keeps the list in `.kmalu/devices.json` (mode 0600). It holds only public keys, the passkey sign
counters, restart permissions and a random WebAuthn user id. The daemon writes it to a temporary file and then renames it, so a crash
never leaves half a file. A broken file is kept aside as `devices.json.bad-<time>`, and all phones must pair again.

Each change is saved first and used only after the save worked. A change that cannot be saved (a full disk, for
example) changes nothing and fails. A revoke that cannot be saved still closes the sessions, and the daemon refuses
that passkey and its device keys until a save works. `kmalu devices revoke` then fails with the reason: fix the
problem and run it again. If the daemon stops before a save works, the old file comes back: revoke again.

## How it works

Pairing uses two HTTPS requests on the web listener. They take JSON and need no cookie. The browser `Origin` check
does not apply, because the app is not a browser. The `allow` list and the host check do apply. A request that came
through the relay pipe is refused.

1. `POST /phone/pair/start` `{ "code", "name" }` answers `{ "pairing", "options" }`. `options` are WebAuthn creation
   options: relying party `rp_id`, ES256 only, a resident key and user verification required, no attestation. They
   list the daemon's own passkeys in `excludeCredentials`. The code is used up now.
2. The app makes a passkey with these options and a device key (EC P-256 or P-384).
3. `POST /phone/pair/finish` `{ "pairing", "credential", "device": { "name", "publicKey" } }` checks the passkey: type
   `webauthn.create`, the challenge, the origin in `app_origins`, the relying party id hash, user verification and
   ES256. It saves the passkey and the device key and answers `{ "workspace", "host", "certPin", "pipe", "deviceId",
   "expires" }`. `certPin` is the base64url SHA-256 of the TLS certificate's public key.

A pairing is tried once: after a failed finish, run `kmalu pair` again. Errors are `400` or `403` with
`{ "error": "<reason>" }`:

| Reason | What |
|---|---|
| `bad_code` | The code is wrong, or no code is open. |
| `code_used` | The code or the pairing was used already, or killed by wrong codes. |
| `expired` | The code is older than 10 minutes, or the pairing is old or unknown. |
| `bad_credential` | The passkey, the challenge or the device key did not pass the checks. |
| `bad_origin` | The origin is not in `app_origins`, or the request came through the relay pipe. |

## Sessions

After pairing, the app opens a session. On the LAN it connects to `wss://<host>:<port>/phone` on the web listener.
Away from the LAN it goes through the relay pipe (see "Relay pipe"). Both carry the same frames.

- `/phone` takes binary WebSocket frames. It needs no cookie and has no `Origin` check. The `allow` list and the
  host check apply. A loopback (HTTP) page has no `/phone`.
- The daemon signs the handshake with the web listener's TLS key: the ACME, own or self-signed key, the one in use
  now. Phone sessions need a LAN page, also for the relay pipe. The key must be EC P-256 or P-384.
- After the handshake the phone is a view client. It may send what the web page may send, plus `history_before`
  and `grant_confirm`, but not worker history (`workers`, `worker`, `worker_history`) or the insights (`limits`, `burn`, `machine`). Never `shutdown`, `restart`, `web_login` or tool messages. It cannot authorize the
  orchestrator's restart tool. The separate phone action below runs only within the sealed session.
- The phone talks to its own workspace only, not to the grouped workspaces of the web page.
- Views show "Phone '<name>' connected (LAN)" or "(relay)" when a session opens, and "disconnected" when it ends.
- A session lives at most 24 hours, and ends when its device key expires. Then the daemon closes it and the app
  connects again. A revoke closes it at once.
- At most 16 sessions are open (logged in) at once. One more gets `busy`.
- At most 4 sessions may be in the handshake at once, apart from the open ones. One more gets `busy` at once. The
  phone has 10 seconds to finish the handshake, so sockets that never log in cannot fill the 16 places. With the
  passkey (H1 has `cred`), it has 60 seconds after H2 for H3, because the person must unlock the passkey first.

### Approvals need the passkey

A device key opens a session. It never approves anything alone: each approval needs a fresh passkey assertion in
`"webauthn"`. The challenge is `SHA-384( lp(LA) || lp(TH3) || lp(id) || lp(text) )`.

| What the phone sends | `id` | `text` |
|---|---|---|
| `user_reply` to an approval (`kind: "approval"`): a tool permission, an outward-action ask or a worker's grant request | the question id | the reply |
| `user_reply` whose text approves something (below), to any question | the question id | the reply |
| `input` to the orchestrator whose text approves something (below) | `"input"` | the text |
| `grant_confirm` | the grant id | `""` |

Text approves something when the daemon would count it as an approval: "lgtm 12" or "lgtm owner/repo#12" approves
that PR for the `lgtm` tool. Questions that the outward-action guard asks (`guards.outward_actions = "ask"`) are
approvals too, with `agent`, `tool` and `input`. So is a worker's grant request (`tool` is `kmalu grant`, see
"Worker requests" in `grants.md`). Its `input` names the task, the exact grant, the duration, the scope and the
worker's reason. "yes" grants it. "no" or "no: <reason>" denies it. Both need the passkey.

Without a valid assertion the daemon answers `{ "type": "error", "re": "<id>", "message": "approval_needs_passkey" }`
and does nothing. For `input`, `re` is the input's `id` (the phone always sends one). The app then asks for the
passkey and sends the same message again with it. Plain questions and plain text need no passkey.

Text that would approve a daemon restart ("restart", "please restart the daemon") is refused from a phone, also with
a passkey. The answer is an `error` with the message "the phone cannot approve a daemon restart. Run kmalu restart on
the computer". Other phone text never approves a restart.

The daemon checks all this itself when the message arrives. The phone hub only checks the passkey.

### Restart from Android

The owner must set `[phone] restart = true` in the workspace, start the daemon with that setting and run
`kmalu devices allow-restart <name> [dir]` locally. Both LAN and paired relay sessions use the same flow.
The relay sees no new fields. No chat, slash command, tool, model output, notification
or deep link may start or confirm it.

1. After the handshake, new apps send sealed `{"type":"status","restart":true}`. This only negotiates
   support. The sealed reply adds `"restart": { "instance": "<uuid>", "mode": "allowed" }`. Only
   `allowed` enables the button. Hide it for `blocked`, unknown or missing modes (older peers). For
   `managed` or a `restart_managed` error, Android must disable the action and direct the owner to
   the service manager on the computer. Never try another command. The three modes have equal byte
   lengths to keep the relay from distinguishing permissions by the size of the status response.
2. On a deliberate tap in the workspace controls, send `{"type":"restart_prepare","workspace":"demo"}`.
   Match the paired workspace and host, certificate pin, signed H2 `ws`, welcome, instance and current
   route before showing a confirmation. An example sealed reply follows.

```json
{"type":"restart_offer","id":"<uuid>","workspace":"demo","instance":"<uuid>","route":"relay","expires":"2026-12-27T12:01:00.000Z","impact":{"agents":3,"busy":1,"tasks":2,"reviews":0,"questions":1}}
```

3. Show the workspace name, paired host, LAN or relay, expiry, total agents, agents in a turn, tasks,
   open reviews and unanswered questions. Announce the interruption to accessibility services. Explain
   that agents stop and resume where possible, blocking asks can become messages, and a failed replacement
   may need local recovery. Offer Cancel and **Restart this daemon**. Cancel or disconnect discards the
   prompt locally. Never keep it for a new session.
4. Only after explicit confirmation request a fresh user-verified assertion from this session's passkey.
   Use `SHA-384(lp(LR) || lp(TH3) || lp(id) || lp(workspace) || lp(instance) || lp(route) || lp(expires)
   || lp(agents) || lp(busy) || lp(tasks) || lp(reviews) || lp(questions))`, with
   `LR = "kmalu-remote/1 restart"`. Use raw TH3, the exact UTF-8 offer strings and unpadded decimal
   counts. Send only `{"type":"restart_confirm","workspace":"demo","id":"<uuid>","webauthn":{...}}`.
   One offer per session lasts 60 seconds. A new prepare replaces it. A confirmation attempt consumes it.
   The daemon checks the session, device, permission, expiry and impact again after verification.
5. The sealed receipt `{"type":"restart_accepted","workspace":"demo","id":"<uuid>","instance":"<uuid>"}`
   identifies the offer and **old** daemon. It means the replacement launched. Show and announce
   “Restarting” and reconnect with backoff for up to 90 seconds (the lock wait can take a minute).
   Never resend a confirmation, even after losing the receipt. Report success only after authenticating
   the same paired workspace and seeing a different instance on a fresh status probe. Restore subscriptions.
   A disconnect alone proves nothing. If the instance cannot be verified or the timeout expires, report
   “Restart unconfirmed” and suggest checking `kmalu status`, `.kmalu/daemon.log` and, if stopped,
   `kmalu start` on the computer. See [Restart](daemon.md#restart).

All restart handler replies (offer, receipt and error) use trailing JSON spaces to reach exactly
512 bytes plus the UTF-8 length of the workspace name already in H2, before sealing. Android must
accept this whitespace. The relay can still observe traffic timing, frame sizes and disconnects.

Errors use `type: "error"` and `re` equal to the request type. `restart_disabled`, `restart_denied`,
`restart_managed` and `restart_busy` mean the action is unavailable. Without a negotiated session and
authorized passkey, `restart_denied` takes precedence over workspace settings. For `bad_message`, `restart_expired`,
`restart_mismatch`, `restart_changed` or `bad_passkey`, discard the prompt. Any retry needs a new prepare
and explicit confirmation. Expect `restart_changed` if any count changed during confirmation.
Offer to refresh the impact. `restart_counter_failed` means the assertion passed but the daemon
could not advance or save its counter. Check for concurrent use and local storage errors.
`restart_failed` means the daemon could not launch a replacement and keeps
running. Check the installation on the computer. No launcher output is sent to the phone.

### Audit log

The daemon writes what phones do to `.kmalu/phone-audit.jsonl` (mode 0600). It only adds lines, one JSON object per
action:

```json
{"time":"2026-12-26T10:00:00.000Z","device":"phone1","session":"Xk3vQ9aB","route":"relay","action":"input","outcome":"approval_needs_passkey","passkey":false}
```

- `device`: the device (and passkey) name. `session`: a random id per session (`null` for pairing). `route`: `lan`
  or `relay`.
- `action`: `pair`, `login`, `close`, `revoked`, or the message type (`input`, `user_reply`, `interrupt`, ...).
  Unknown types are logged as `unknown`. Restart entries contain the action and outcome (including
  `accepted` and the error codes above), never the offer, assertion or receipt. Repeated prepares
  and failures with the same action, outcome and passkey flag are logged once per session per 30 seconds.
  Views get a notice on launch.
  Reads (`status`, `subscribe`, `unsubscribe`, `history_before`) are only written when they fail.
- `outcome`: `ok`, or why not: `approval_needs_passkey`, `bad_passkey`, `refused` (a restart), `not_allowed`,
  `bad_message`, `error`, or for `login` the `err` reason (`bad_signature`, `revoked`, ...).
- `passkey`: a passkey assertion was checked and held for this action (and for a passkey login).

It never holds message text, pairing codes, assertions, keys or tokens. The daemon does not trim the file.

### Older history

`{ "type": "history_before", "agent", "before": "<ts>", "limit": 200 }` asks for the entries of an agent's transcript
that are older than `before` (the `ts` of the oldest entry the client has). The daemon answers `history` with those
entries, oldest first, at most `limit` (default 200, at most 500), and the same `before`. The web page and
`kmalu view` may send it too.

### The handshake

All hashes are SHA-384. `lp(x)` is a 4-byte big-endian length and then `x`. Handshake frames are UTF-8 JSON.

1. **H1**, phone to daemon: `{ "t": "h1", "v": 1, "e", "n", "dev", "cred" }`. `e` is a fresh P-384 key
   (uncompressed point, base64url), `n` 32 random bytes. `dev` is the device id, or `cred` the passkey id when the
   device key is missing or expired. The daemon keeps the raw frame as `h1raw`.
2. **H2**, daemon to phone: `{ "t": "h2", "e", "n", "ws", "chain", "sig" }`. `chain` is the TLS chain (DER, leaf
   first). `sig` is ECDSA with the TLS key over `TH2 = SHA-384( lp(L2) || lp(h1raw) || lp(eD) || lp(nD) || lp(ws) ||
   lp(leaf) )`: SHA-256 for a P-256 key, SHA-384 for P-384. The app checks the chain, the pin, the signature and
   the workspace name.
3. **H3**, phone to daemon. `TH3 = SHA-384( lp(L3) || lp(TH2) || lp(sig) || lp(new device key or empty) )`.
   - With the device key: `{ "t": "h3", "sig" }`, ECDSA over TH3 with the device key.
   - With the passkey: `{ "t": "h3", "webauthn", "newDevice": { "name", "publicKey" } }`. The WebAuthn challenge is
     TH3. The daemon checks it as at pairing (type `webauthn.get`, origin, relying party, user verification,
     signature, a sign counter that grows), then saves `newDevice` in place of that passkey's device keys. Their
     open sessions end. `newDevice.name` must be a valid name (as at pairing), but the device takes the passkey's
     name.

Labels: `L2 = "kmalu-remote/1 h2"`, `L3 = "kmalu-remote/1 h3"`, `LK = "kmalu-remote/1 keys"`,
`LA = "kmalu-remote/1 approve"`.

On a problem the daemon sends `{ "t": "err", "reason" }` and closes:

| Reason | What |
|---|---|
| `unknown_device` | No device has this id. The app tries the passkey. |
| `device_expired` | The device key is past `device_days`. The app tries the passkey. |
| `bad_signature` | The device signature or the passkey assertion did not pass. |
| `revoked` | The passkey is gone (revoked). Pair again. |
| `busy` | Too many sessions, open or in the handshake. |

Any other wrong frame (bad JSON, a frame out of order, a bad key) closes the session without a reason.

### Sealed frames

The keys come from `Z = ECDH(eP, eD)` and `HKDF-SHA-384(Z, salt = TH3, info = LK, 64 bytes)`: the first 32 bytes
for phone to daemon, the last 32 for daemon to phone. Each frame after H3 is AES-256-GCM with the nonce
`4 zero bytes || u64be(counter)` and no extra data. Each direction counts from 0, one per frame. The counter is
never sent, so a replayed, lost, reordered or changed frame does not open, and the session closes. A frame holds one
view message (JSON, at most 1 MiB). The first daemon frame is `{ "type": "phone_welcome", "deviceId", "expires",
"workspace" }`, then the usual `welcome`.

## Relay pipe

The relay pipe lets the phone reach the daemon when it is away from the LAN. The daemon keeps one WebSocket open to
the relay. The relay passes the session frames through unchanged: it never sees the keys or the messages.

```toml
[relay]
url            = "https://relay.example.com"
pipe           = true
pipe_token_env = "KMALU_PIPE_TOKEN"   # or: pipe_token_command = ["security", "find-generic-password", "-s", "kmalu-pipe", "-w"]
```

- `pipe` needs `url`, a pipe token and `[phone] enabled`. It does not need `[relay] enabled` (the older inbox path):
  the two are independent.
- Add the token on the relay first. The pipe id is the first 22 characters of base64url(SHA-384(token)). Pairing
  gives the app this id.
- The token stays in memory. It goes only in the `Authorization` header and never into a log or an error.
- The daemon connects to `wss://<relay>/pipe/daemon`. When the socket drops, it tries again after 1 s, 2 s, 4 s and
  so on, up to 60 s. It sends a ping every 25 s and drops a socket that has been quiet for 2 minutes.
- Pairing never goes through the pipe.

Frames on the pipe are `type (1 byte) || session (16 bytes) || payload`:

| Type | Way | What |
|---|---|---|
| `0x01` open | relay to daemon | A phone session started. No payload. |
| `0x02` data | both | One session frame (handshake JSON or sealed frame). |
| `0x03` close | both | The session ended. No payload. |
| `0x10` notify | daemon to relay | `{ "ref", "count" }`, session all zero. |

When the number of open questions and approvals goes up, the daemon sends `notify` with that number and a random
`ref`, at most one every 30 seconds. The relay then sends a push message to the phone. `notify` holds no text.

Sign counters: when a passkey's counter is not 0, each assertion must bring a higher one. The daemon checks this
again at the moment it saves the counter, so two assertions that finish out of order cannot lower it. A passkey
that always says 0 keeps working.

The code is in `src/phone/`: `pair.ts` for pairing, `devices.ts` for the device list, `session.ts` for the handshake
and the sealed frames, `hub.ts` for sessions in the daemon, `audit.ts` for the audit log, `pipe.ts` for the relay
pipe and `testing.ts` for a test phone (with `approve` and `approveInput` for passkey assertions).
