// Live OpenRouter test through opencode. Key comes from env OPENROUTER_API_KEY only (never printed or stored).
import { runOnce } from "./run.ts";
const slug = process.argv[2] ?? "deepseek/deepseek-v4.1-flash";
const routing: any = { zdr: true, data_collection: "deny", require_parameters: true };
if (process.env.PROBE_BAD_ORDER) { routing.order = ["no-such-host"]; routing.allow_fallbacks = false; }
const config = {
  provider: { openrouter: { models: { [slug]: { options: { provider: routing } } } } },
};
const r = await runOnce(`openrouter/${slug}`, undefined, {
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
});
console.log(JSON.stringify({ ...r, stderr: r.stderr.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]") }, null, 1));
