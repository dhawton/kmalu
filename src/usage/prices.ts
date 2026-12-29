// The cost of one turn. Order: the CLI's own number, then a `price` on the roster entry in kmalu.toml, then the
// built-in table below. A model with no price is "unknown", never 0.
import type { TurnUsage } from "../backend/types";

/** USD per million tokens. A missing cache price with tokens of that kind makes the cost unknown. */
export interface Price {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  /** These prices hold only for a request prompt up to this many tokens (input + cache). Over it, or not known: unknown. */
  up_to?: number;
}

/**
 * Built-in API prices, standard tier, USD per million tokens. Taken only from the official price pages, on PRICES_AS_OF:
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing (cache_write = the 1-hour write: Claude Code
 *   writes 1-hour cache entries).
 * - OpenAI: https://developers.openai.com/api/docs/pricing (the short-context prices, up to 272K prompt tokens; no
 *   cache_write: the page has two write prices and Codex does not say which one it used).
 * Models left out (open-weights routes, OpenCode Go) have no price that could be confirmed: their cost is unknown.
 */
export const PRICES_AS_OF = "2026-12-29";
export const BUILTIN_PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 8 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 4 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.2, up_to: 100_000 },
  "gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, up_to: 272_000 },
  "gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.1, up_to: 272_000 },
};

export type CostSource = "cli" | "config" | "builtin" | "unknown";

/** The cost of `usage` at `price`, or undefined when the price does not cover it. */
export function priceCost(usage: TurnUsage, price: Price): number | undefined {
  const { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
  if (cacheReadTokens && price.cache_read === undefined) return undefined;
  if (cacheWriteTokens && price.cache_write === undefined) return undefined;
  if (price.up_to !== undefined && (usage.maxPromptTokens === undefined || usage.maxPromptTokens > price.up_to)) return undefined;
  return (inputTokens * price.input + outputTokens * price.output
    + cacheReadTokens * (price.cache_read ?? 0) + cacheWriteTokens * (price.cache_write ?? 0)) / 1e6;
}

const hasTokens = (u: TurnUsage) => !!(u.inputTokens || u.outputTokens || u.cacheReadTokens || u.cacheWriteTokens);

/** The turn's cost and where it came from. `model` is the CLI model id; a route prefix ("openrouter/") is kept. */
export function turnCost(usage: TurnUsage | undefined, model: string, configPrice?: Price): { costUsd?: number; source: CostSource } {
  if (!usage) return { source: "unknown" };
  if (usage.costUsd !== undefined && (usage.costUsd > 0 || !hasTokens(usage))) return { costUsd: usage.costUsd, source: "cli" };
  if (configPrice) {
    const c = priceCost(usage, configPrice);
    return c === undefined ? { source: "unknown" } : { costUsd: c, source: "config" };
  }
  const builtin = BUILTIN_PRICES[model];
  const c = builtin && priceCost(usage, builtin);
  return c === undefined ? { source: "unknown" } : { costUsd: c, source: "builtin" };
}
