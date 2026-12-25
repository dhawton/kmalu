// Login links and browser sessions for the web page.
//
// A login token is 32 random bytes (base64url), valid once and for 10 minutes. It lives only in memory.
// A session is 32 random bytes in the cookie. Only its SHA-256 is stored, in `.kmalu/web-sessions.json` (mode 0600),
// so a session survives a daemon restart and the file alone cannot log in.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

export const TOKEN_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 3_600_000;
/**
 * The session cookie's name for a port. Browsers do not keep cookies apart by port, so two workspaces on
 * localhost:3860 and localhost:3861 need different names, or a login to one logs the other out.
 */
export const sessionCookie = (port: number) => `kmalu_session_${port}`;

interface SessionFile {
  v: 1;
  /** SHA-256 (hex) of the cookie value → expiry (ms since epoch). */
  sessions: Record<string, number>;
}

const random = () => randomBytes(32).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class WebAuth {
  private tokens = new Map<string, number>();
  private sessions = new Map<string, number>();

  constructor(readonly file: string, private now: () => number = Date.now) {
    this.load();
  }

  /** A new one-time login token. */
  newToken(): string {
    this.prune(this.tokens);
    const token = random();
    this.tokens.set(token, this.now() + TOKEN_TTL_MS);
    return token;
  }

  /** True once for a token that is known and not old. The token is gone after this call. */
  useToken(token: string | null | undefined): boolean {
    if (!token) return false;
    const expires = this.tokens.get(token);
    this.tokens.delete(token);
    return expires !== undefined && expires > this.now();
  }

  /** Makes a session and returns the cookie value. */
  newSession(): string {
    const value = random();
    this.prune(this.sessions);
    this.sessions.set(sha256(value), this.now() + SESSION_TTL_MS);
    this.save();
    return value;
  }

  /** True when the cookie value names a session that is not old. */
  check(value: string | null | undefined): boolean {
    if (!value) return false;
    const key = sha256(value);
    const expires = this.sessions.get(key);
    if (expires === undefined) return false;
    if (expires > this.now()) return true;
    this.sessions.delete(key);
    this.save();
    return false;
  }

  private prune(map: Map<string, number>) {
    const now = this.now();
    for (const [k, expires] of map) if (expires <= now) map.delete(k);
  }

  private load() {
    let raw: SessionFile;
    try {
      raw = JSON.parse(readFileSync(this.file, "utf8")) as SessionFile;
    } catch {
      return; // no file yet, or a broken one: start with no sessions
    }
    const now = this.now();
    for (const [hash, expires] of Object.entries(raw.sessions ?? {})) {
      if (typeof expires === "number" && expires > now && /^[0-9a-f]{64}$/.test(hash)) this.sessions.set(hash, expires);
    }
  }

  private save() {
    const data: SessionFile = { v: 1, sessions: Object.fromEntries(this.sessions) };
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** The value of one cookie in a `Cookie` header. */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
