// The small subset of DER needed for a v3 TLS certificate. The public key and signature
// already come from node:crypto in DER form.
export function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  let length = body.length;
  const bytes = [];
  if (length < 128) bytes.push(length);
  else {
    while (length) {
      bytes.unshift(length & 255);
      length >>>= 8;
    }
    bytes.unshift(0x80 | bytes.length);
  }
  return Buffer.concat([Buffer.from([tag, ...bytes]), body]);
}

export const sequence = (...items: Buffer[]) => der(0x30, ...items);
export const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
export const bitString = (data: Buffer) => der(0x03, Buffer.from([0]), data);

export function time(ms: number): Buffer {
  const date = new Date(ms);
  const digits = date.toISOString().slice(0, 19).replace(/[-T:]/g, "");
  const utc = date.getUTCFullYear() < 2050;
  return der(utc ? 0x17 : 0x18, Buffer.from(digits.slice(utc ? 2 : 0) + "Z"));
}
