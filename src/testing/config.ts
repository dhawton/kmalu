import { DEFAULTS_PATH, parseConfig, type Config } from "../config";

export const defaultsRaw = Bun.TOML.parse(await Bun.file(DEFAULTS_PATH).text());

/** A config in memory: the default roster plus a kmalu.toml given as an object. */
export function makeConfig(workspace: Record<string, unknown>, dir = "/tmp/kmalu-test"): Config {
  // Tests never serve the web page unless they ask (no fixed ports in tests).
  return parseConfig(dir, { name: "test", prompt: "AGENTS.md", web: { listen: "off" }, ...workspace }, defaultsRaw);
}

export const ALL = ["openai", "anthropic", "openrouter", "opencode-go"];

/** A profile with open-weights fallback: all providers, OpenRouter first, a client project that denies Grok. */
export const openProfile = () =>
  makeConfig({
    providers: ALL,
    projects: {
      app: { folder: "/tmp" },
      "client-a": { folder: "/tmp", deny_models: ["grok-4.7"] },
    },
    open_weights: { route: "openrouter", when_openrouter_spent: "opencode-go" },
  });

/** A work profile: OpenAI and Anthropic only. */
export const workOnly = () => makeConfig({ providers: ["openai", "anthropic"], projects: { "client-b": { folder: "/tmp" } } });
