# Terms check

All pages read 2026-12-23 by a research pass. Quotes are short and as read. "Unsure" = pages do not say.
This is not legal advice. None of the pages names "a personal program on my own subscription" directly.

## Summary

| Route | May a personal program drive it with the user's own login? |
|---|---|
| Codex CLI / ChatGPT plan | **Unsure, leans toward API key.** No page allows or bans a personal program on a ChatGPT login. Consumer terms ban "programmatically extracting data or Output"; the Codex docs point automation to API keys. |
| Claude Code / Claude subscription | **Unsure, leans no for building on it.** Docs say API keys for developers building on the Agent SDK; a user signing in to the unmodified Claude Code binary is allowed. Consumer Terms ban scripts except with an API key. |
| OpenCode Go | **Unsure.** "Designed for OpenCode and other coding agents"; no page names `opencode acp`. Own use only; no key sharing. |
| OpenRouter API | **Yes in practice.** No rule against programmatic API use found. |

## OpenAI: Codex CLI, ChatGPT plan (`codex app-server`)

- Terms of Use (EEA version, updated Jan 16, 2026; RoW version not read): "You may not share your account credentials or make your account available to anyone else"; prohibits "Automatically or programmatically extracting data or Output". https://openai.com/policies/terms-of-use/
- Services Agreement "does not apply to OpenAI services used by consumers or individuals unless specified above" (it covers API and business plans). https://openai.com/policies/services-agreement/
- Usage Policies (effective Dec 17, 2026): intermediaries that "enable third parties to directly access OpenAI models" need prior review. https://openai.com/policies/usage-policies/
- app-server README says other clients may enable experimental APIs. https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
- Codex docs, read 2026-12-23 (developers.openai.com redirects to learn.chatgpt.com). Most points below come from a model summary of the page, not verbatim text, so re-read before relying on them:
  - Auth page: "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs." Access tokens are for "trusted scripts, schedulers, and private CI runners". Login is cached in plaintext in `auth.json` or the OS credential store; the page says to treat it like a password and not share it. https://learn.chatgpt.com/docs/auth
  - Non-interactive page: ChatGPT login for `codex exec`: "Use this path only if you specifically need to run as your Codex account." Also: "Do not use this workflow for public or open-source repositories." https://learn.chatgpt.com/docs/non-interactive-mode
  - Pricing page: Codex access tokens for trusted automation are listed as not on Plus or Pro; `codex exec` is listed as available on Plus. These conflict: unsure. https://learn.chatgpt.com/docs/pricing
  - app-server page: described as the interface for rich clients; terms for building on it are not stated. Enterprise use needs the client on a "known clients list". About 40k of 169k characters were read. https://learn.chatgpt.com/docs/app-server
  - Reselling or sharing a login: not stated on these pages (the consumer terms above forbid sharing credentials).
  - Reading: a personal harness on a ChatGPT login is not clearly permitted; the documented route for automation is an API key. Confirm with OpenAI before relying on it.

## Anthropic: Claude Code, `claude -p`, Agent SDK

- "OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra"; developers "including those using the Agent SDK" should use API key authentication; "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications"; carve-out for "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription". https://code.claude.com/docs/en/legal-and-compliance
- Agent SDK: "Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products". https://code.claude.com/docs/en/agent-sdk/overview
- `claude setup-token` is "for CI pipelines and scripts where browser login isn't available" and uses the subscription. https://code.claude.com/docs/en/authentication
- Limits "assume ordinary, individual usage". Same legal page.
- Consumer Terms (Oct 8, 2025), section 3: no access "through automated or non-human means, whether through a bot, script, or otherwise", except via an API key. https://www.anthropic.com/legal/consumer-terms
- Usage Policy (Dec 8, 2026) prohibits "services that route requests through consumer subscriptions". https://www.anthropic.com/legal/aup
- Conflict: Agent SDK page points to Commercial Terms; consumer plans fall under Consumer Terms. Which applies: unsure.
- Plan impact: running the `claude` binary itself (`claude -p`) is closest to the allowed case. A harness that wraps it for others is not. Using an API key is the safe route.

## OpenCode Go (`opencode acp`)

- Go docs: "designed for OpenCode and other coding agents that produce similar types of requests. Traffic is monitored for abuse." https://opencode.ai/docs/go/
- Terms (effective Nov 25, 2026): bans "automatically or programmatically extracts data or Output", "processes that run or are activated while you are not logged into the Services", and reselling or sharing "any account, API key, credentials"; use "only for your own internal use". https://opencode.ai/legal/terms-of-service
- `opencode acp` is not mentioned. Unsure if driving it from our program counts as "programmatic".
- Limits: "The 5-hour limit is 20% of your monthly allowance." Weekly 50%, resets Monday 00:00 UTC. Over the limit: use a free model or "Use balance" (pay as you go). Limits "are not guaranteed minimums and may change at any time."

### What OpenCode Go does with prompts and code

- Privacy policy (effective Dec 1, 2026): "Prompts are passed through to the upstream model provider to provide the services and are not stored, except by hosted agents". https://opencode.ai/legal/privacy-policy (text after about 40k chars was only summarized).
- Training: "paid endpoints that train on request data are blocked" by default. Only Beam Contributor (free) trains.
- Retention per model (Go docs table): DeepSeek V4 Pro "0 days*"; DeepSeek V4.1 Flash "0 days*"; GLM-5.3-Flash "0 days"; **Grok 4.7 "30 days"**. DeepSeek footnote: "ZDR agreement is renewed monthly. The current agreement is valid through December 31, 2026." https://opencode.ai/docs/go/
- Regions: default Europe and United States; DeepSeek models need "Global" selected; LongCat is "Hosted in China". In our test DeepSeek V4 Pro was refused until "Allow models hosted in China" is on (account setting).
- Hosts (second look, 2026-12-23): no page names the company or country that serves DeepSeek V4 Pro, DeepSeek V4.1 Flash or GLM-5.3-Flash. The only Go model with a stated country is LongCat 2.5, "Hosted in China". The privacy policy names only "Anomaly Innovations, Inc." and "Hosting, technology and communication providers". models.dev lists the endpoint host as opencode.ai (https://models.dev/providers); `/legal/subprocessors` returns 404. Zen docs say "All our models are hosted in the US and EU" (unsure it applies to Go). The China switch error for V4 Pro suggests it is served outside EU/US; for V4.1 Flash and GLM: unsure. Next step if it matters: ask OpenCode support.
- No zero-retention toggle found. Not read: the console privacy page linked from the Go docs.
- Decision input: client code should not go to Grok 4.7 (30 days). For DeepSeek and GLM, 0 days is stated but the DeepSeek agreement is monthly and the region question is open.

## OpenRouter (API, ZDR)

- Terms section 7 bans scrapers/robots "to scrape or copy any information on the Site or the Services", reselling API access, and multiple accounts to bypass limits. No ban on normal programmatic API calls found. Upstream model terms also apply. https://openrouter.ai/terms
- `zdr: true`: "the request will only be routed to ZDR endpoints". Safety Retention endpoints are still eligible unless account/guardrail is "ZDR only"; they may keep prompts "to detect, investigate, and prevent abuse". Not covered: plugins and tools such as web search. https://openrouter.ai/docs/features/zdr
- `data_collection: "deny"`: "use only providers which do not collect user data". The page calls its tags "not a definitive source". Unsure if deny also excludes Safety Retention. `require_parameters: true` only filters on parameter support. https://openrouter.ai/docs/features/provider-routing
- OpenRouter itself: "OpenRouter does not use your Inputs or Outputs for model training." Prompt logging is opt-in. https://openrouter.ai/privacy
- Errors: body `{"error":{"code","message","metadata"}}`. 402 "insufficient credits" with `metadata.limit_source`; 429 "You are being rate limited" with `Retry-After`; 503 "no available model provider that meets your routing requirements" (likely for strict filters; we saw 404 "No endpoints found" instead). Mid-stream errors can arrive with HTTP 200. https://openrouter.ai/docs/api_reference/errors-and-debugging
