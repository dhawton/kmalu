// The phone audit log: `.kmalu/phone-audit.jsonl` (docs/phone.md, "Audit log"). One JSON line per phone action,
// appended, mode 0600. It holds who did what and how it ended, never what was said: no message text, codes,
// assertions or tokens.
import { appendFileSync, chmodSync } from "node:fs";

export interface AuditEntry {
  /** The device (and passkey) name. */
  device: string;
  /** The phone session, or null for pairing. */
  session: string | null;
  route: "lan" | "relay";
  /** `pair`, `login`, `close`, or the message type (`input`, `user_reply`, ...). */
  action: string;
  /** `ok`, or why it was refused (`not_allowed`, `approval_needs_passkey`, `bad_passkey`, `error`, ...). */
  outcome: string;
  /** A passkey assertion was checked and held for this action. */
  passkey: boolean;
}

export class PhoneAudit {
  private checked = false;

  constructor(readonly file: string, private opts: { now?: () => number; log?: (line: string) => void } = {}) {}

  write(entry: AuditEntry) {
    const line = { time: new Date((this.opts.now ?? Date.now)()).toISOString(), ...entry };
    try {
      appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      if (!this.checked) {
        // The mode above holds only for a new file.
        chmodSync(this.file, 0o600);
        this.checked = true;
      }
    } catch (e) {
      this.opts.log?.(`kmalu phone: could not write ${this.file}: ${(e as Error).message}`);
    }
  }
}
