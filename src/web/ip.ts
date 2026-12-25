// Use the same IP spelling for Host, certificate names, access checks and login limits.
import { isIP } from "node:net";

export function canonicalIP(value: string): string | undefined {
  if (value.includes("%")) return; // no interface scopes in config or URLs
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return;
  const ip = new URL(`http://[${value}]`).hostname.slice(1, -1);
  return /^::ffff:[a-f0-9]+:[a-f0-9]+$/.test(ip) ? ipBytes(ip).subarray(12).join(".") : ip;
}

/** Network byte order for a canonical IP (IPv6 uses hex groups, including the tail). */
export function ipBytes(ip: string): Buffer {
  if (!ip.includes(":")) return Buffer.from(ip.split(".").map(Number));
  const [left, right] = ip.split("::");
  const groups = (s?: string) => s ? s.split(":") : [];
  const bytes = Buffer.alloc(16);
  const tail = groups(right);
  groups(left).forEach((word, i) => bytes.writeUInt16BE(parseInt(word, 16), i * 2));
  tail.forEach((word, i) => bytes.writeUInt16BE(parseInt(word, 16), 16 - (tail.length - i) * 2));
  return bytes;
}

/** Takes a canonical address, or the literal localhost from listen. */
export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || (host.startsWith("127.") && isIP(host) === 4);
}

export function parseNetwork(entry: string) {
  const match = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(entry);
  if (!match) return;
  const ip = canonicalIP(match[1]!);
  if (!ip) return;
  const bytes = ipBytes(ip);
  const bits = bytes.length * 8;
  // A mapped IPv6 prefix includes the 96 bits before the IPv4 address.
  const mapped = bits === 32 && match[1]!.includes(":");
  const prefix = match[2] === undefined ? bits : Number(match[2]) - (mapped ? 96 : 0);
  if (prefix < 0 || prefix > bits) return;
  const shift = BigInt(bits - prefix);
  const network = BigInt("0x" + bytes.toString("hex")) >> shift;
  return (client: Buffer) => client.length === bytes.length && (BigInt("0x" + client.toString("hex")) >> shift) === network;
}

export function allowedClients(entries: string[]) {
  if (!entries.length) throw new Error("LAN listening requires [web] allow");
  const networks = entries.map((entry) => {
    const match = parseNetwork(entry);
    if (!match) throw new Error(`invalid [web] allow address: ${entry}`);
    return match;
  });
  return (address: string) => {
    const ip = canonicalIP(address);
    if (!ip) return false;
    if (isLoopback(ip)) return true;
    const bytes = ipBytes(ip);
    return networks.some((matches) => matches(bytes));
  };
}
