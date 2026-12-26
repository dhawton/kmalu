# Phones

A phone app can talk to the daemon. The phone pairs once, on the LAN, with a passkey. After that it proves itself with
a device key. This page covers pairing, the device list and the config. The app itself is not part of kmalu.

## Config

```toml
[phone]
enabled     = true
rp_id       = "relay.example.com"   # WebAuthn relying party id: the host that serves the app's assetlinks.json
app_origins = ["android:apk-key-hash:<b64u SHA-256 of the app signing certificate>"]
device_days = 30                    # device key lifetime, 1 to 365
```

- `[phone]` is off unless `enabled = true`.
- `enabled` needs `rp_id` and at least one entry in `app_origins`.
- Each origin starts with `android:apk-key-hash:` or `https://`. An `https://` origin has no path.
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
- The code uses Crockford base32: the app may send it in lower case, with or without the dash. `O` counts as `0`,
  `I` and `L` count as `1`.
- `--name` sets the name. Without it, the daemon takes the name the app sends, if it is free, else `phone1`,
  `phone2` and so on. A name has 1 to 32 letters, digits, dots, dashes or underscores.
- On the first visit, check the certificate as for the web page. The app keeps a pin of the certificate key.
- When the phone is added, `kmalu view` and the web page show "Phone '<name>' added".

## Devices

```
kmalu devices [dir]                  list passkeys and device keys
kmalu devices revoke <name> [dir]    remove the passkeys and device keys with that name
```

- The list shows the name, when it was made, when it was last used and, for a device key, when it expires. It
  never shows keys.
- A device key expires after `device_days`. The app then signs in with the passkey again and gets a new device key.
  That new key replaces the old device keys of that passkey.
- Revoke removes the passkey with its device keys, and closes the phone's open sessions at once. Views show
  "Phone '<name>' revoked". To use that phone again, pair it again.

The daemon keeps the list in `.kmalu/devices.json` (mode 0600). It holds only public keys, the passkey sign
counters and a random WebAuthn user id. The daemon writes it to a temporary file and then renames it, so a crash
never leaves half a file. A broken file is kept aside as `devices.json.bad-<time>`, and all phones must pair again.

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

The code is in `src/phone/` (`pair.ts` for pairing, `devices.ts` for the device list).
