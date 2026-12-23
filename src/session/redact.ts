import type { Entry } from "./store";

/** Simple patterns for things that look like keys or tokens. Not a guarantee: a safety net before a model call. */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI-style and OpenRouter-style keys
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\s*[=:]\s*["']?[^\s"']{8,}/, // API_KEY=value
];

export const looksSecret = (s: string) => SECRET_PATTERNS.some((p) => p.test(s));

export const DROPPED = "[tool output dropped: it looked like a key or token]";
export const MASK = "[secret removed]";

function mask(s: string): string {
  let out = s;
  for (const p of SECRET_PATTERNS) out = out.replace(new RegExp(p.source, `${p.flags.replace("g", "")}g`), MASK);
  return out;
}

/**
 * Entries that are safe to show a summary model. A tool result that looks like a secret is dropped whole;
 * secret-looking text elsewhere (user text, tool inputs, answers) is masked. `dropped` counts the tool outputs removed.
 */
export function redactEntries(entries: Entry[]): { entries: Entry[]; dropped: number; masked: number } {
  let dropped = 0;
  let masked = 0;
  const out = entries.map((e): Entry => {
    switch (e.type) {
      case "tool_result":
        if (looksSecret(e.output)) {
          dropped++;
          return { ...e, output: DROPPED };
        }
        return e;
      case "user":
      case "assistant": {
        const text = mask(e.text);
        if (text !== e.text) masked++;
        return { ...e, text };
      }
      case "tool_call": {
        const raw = JSON.stringify(e.input);
        if (!looksSecret(raw)) return e;
        masked++;
        try {
          return { ...e, input: JSON.parse(mask(raw)) as unknown };
        } catch {
          return { ...e, input: MASK };
        }
      }
      default:
        return e;
    }
  });
  return { entries: out, dropped, masked };
}

export const maskSecrets = mask;
