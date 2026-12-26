import { createHash, createPrivateKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AcmeConfig, WebListenerConfig } from "../config/schema";
import { issueCertificate } from "./acme";
import { dnsProvider } from "./dns";
import { atomicWrite, certificateInfo, certificateNotes, DAY, loadKey, localCertificate, matchesNames, needsRenewal, readPair, type TlsPair } from "./tls";

interface State {
  retryAt?: number;
  /** The ACME settings the backoff belongs to (see `settingsKey`). */
  settings?: string;
  error?: string;
  staging?: boolean;
  fingerprint?: string;
}

/** The ACME settings that decide whether an order can work. A change ends the backoff of a failed order. */
function settingsKey(c: AcmeConfig): string {
  const { names, provider, email, staging, ...rest } = c as AcmeConfig & Record<string, unknown>;
  const parts = { names: [...names].sort(), provider, email, staging: !!staging, ...rest };
  return createHash("sha256").update(JSON.stringify(parts, Object.keys(parts).sort())).digest("base64url").slice(0, 16);
}

/** One per daemon. Persist the retry deadline before contacting the CA, including across rapid restarts. */
export class Renewal {
  private dir: string;
  private state: State = {};
  private timer?: ReturnType<typeof setInterval>;
  private controller = new AbortController();
  private running?: Promise<void>;
  private stateFile: string;
  private certFile: string;
  private keyFile: string;

  constructor(dir: string, private config: AcmeConfig, private log: (line: string) => void, private issue = issueCertificate) {
    this.dir = join(dir, "acme");
    this.certFile = join(this.dir, "cert.pem");
    this.keyFile = join(this.dir, "key.pem");
    this.stateFile = join(this.dir, "state.json");
    if (existsSync(this.stateFile)) {
      try {
        this.state = JSON.parse(readFileSync(this.stateFile, "utf8")) ?? {};
      } catch {
        this.state.error = "could not read ACME renewal state";
      }
    }
    // A failed order waits before the next try. When the settings changed since (a fixed token path, say), try now.
    if (this.state.retryAt !== undefined && this.state.settings !== settingsKey(config)) {
      delete this.state.retryAt;
      delete this.state.error;
      delete this.state.settings;
      this.log("kmalu web: ACME settings changed since the last failed order. Trying again now.");
    }
  }

  get error() { return this.state.error; }

  saved(now = Date.now()) {
    if (!existsSync(this.certFile) || !!this.config.staging !== this.state.staging) return;
    const pair = readPair(readFileSync(this.certFile, "utf8"), loadKey(this.keyFile, false));
    const cert = pair.x509;
    if (cert.fingerprint256 !== this.state.fingerprint || !matchesNames(cert, this.config.names)) return;
    if (Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo)) return pair;
  }

  start(activate: (pair: TlsPair) => Promise<void>) {
    const run = () => {
      this.running ??= this.check().then((pair) => {
        if (pair && !this.controller.signal.aborted) return activate(pair);
      }).finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(run, DAY / 2);
    this.timer.unref();
    run();
  }

  stop() {
    clearInterval(this.timer);
    this.controller.abort();
    return this.running;
  }

  private save() {
    atomicWrite(this.stateFile, JSON.stringify(this.state));
  }

  async check(now = Date.now()) {
    if (now < (this.state.retryAt ?? 0)) return;
    const { signal } = this.controller;
    const before = this.state.retryAt;
    try {
      let pair;
      try {
        pair = this.saved(now);
      } catch (e) {
        this.log(`kmalu web: cannot use saved ACME pair: ${(e as Error).message}`);
      }
      // Retry an earlier failed listener swap with the saved pair, without placing another order.
      if (pair && !needsRenewal(pair.x509, this.config.names, now)) return pair;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.state.retryAt = now + DAY / 3;
      this.state.settings = settingsKey(this.config);
      this.save();
      const present = dnsProvider(this.config, join(this.dir, "../.."));
      const account = createPrivateKey(loadKey(join(this.dir, "account.pem"), true));
      const key = loadKey(this.keyFile, true);
      const pem = await this.issue({ config: this.config, account, key: createPrivateKey(key), present, signal });
      const issued = readPair(pem, key);
      const { x509 } = issued;
      if (!matchesNames(x509, this.config.names) || Date.parse(x509.validTo) <= now || Date.parse(x509.validFrom) > now) {
        throw new Error("issued certificate has unexpected names or validity");
      }
      atomicWrite(this.certFile, pem);
      this.state = { staging: !!this.config.staging, fingerprint: x509.fingerprint256 };
      this.save();
      return issued;
    } catch (e) {
      // Stopped by a daemon stop or restart: not a failure. Drop the backoff, so the next daemon orders at once.
      if (signal.aborted) {
        this.state.retryAt = before;
        this.log("kmalu web: ACME order stopped with the daemon. The next start tries again.");
        try {
          this.save();
        } catch {
          this.log("kmalu web: could not save ACME renewal state");
        }
        return;
      }
      this.state.error = (e as Error).message;
      this.log(`kmalu web: ACME renewal failed: ${this.state.error}. Keeping the current certificate.`);
      try {
        this.save();
      } catch {
        this.log("kmalu web: could not save ACME renewal state");
      }
    }
  }
}

export function tlsNotes(dir: string, web: WebListenerConfig, names: string[]) {
  const notes: string[] = [];
  try {
    const source = web.tls_cert ? "own" : "self-signed";
    if (web.acme) {
      const renewal = new Renewal(dir, web.acme, () => {});
      notes.push(`web: ACME${web.acme.staging ? " staging" : ""} for ${web.acme.names.join(", ")}`);
      if (renewal.error) notes.push(`web: last renewal error: ${renewal.error}`);
      try {
        dnsProvider(web.acme, join(dir, ".."));
      } catch (e) {
        notes.push(`web: DNS-01: ${(e as Error).message}`);
      }
      const saved = renewal.saved();
      if (saved) return [...notes, ...certificateNotes(certificateInfo(saved.x509, "acme"))];
      notes.push("web: no usable ACME certificate yet. The daemon will use a self-signed certificate.");
    }
    const cert = localCertificate(dir, web);
    if (!cert) return [...notes, "web: the daemon will create a self-signed certificate on start."];
    notes.push(...certificateNotes(certificateInfo(cert, source)));
    const now = Date.now();
    if (!web.tls_cert && needsRenewal(cert, names, now)) notes.push("web: the daemon will renew the certificate on start.");
    if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) <= now) notes.push("web: TLS certificate is outside its validity period.");
  } catch (e) {
    notes.push(`web: cannot load TLS certificate and key: ${(e as Error).message}`);
  }
  return notes;
}
