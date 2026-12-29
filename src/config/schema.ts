import { z } from "zod";
import { RelayConfigSchema } from "../relay/config";
import { isLoopback, parseNetwork } from "../web/ip";
import { parseListen } from "../web/listen";

export const PROVIDERS = ["openai", "anthropic", "openrouter", "opencode-go"] as const;
export const ROUTES = ["openrouter", "opencode-go"] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const ROLES = ["orchestrator", "worker", "reviewer"] as const;
/** Work types the orchestrator can pick, plus the fixed chains. */
export const WORK_TYPES = ["plan", "hard", "build", "quick", "scan", "docs", "ui"] as const;
export const CHAIN_NAMES = [...WORK_TYPES, "review", "orchestrator", "summary"] as const;

export type Route = (typeof ROUTES)[number];
export type Effort = (typeof EFFORTS)[number];
export type WorkType = (typeof WORK_TYPES)[number];
export type ChainName = (typeof CHAIN_NAMES)[number];

const effort = z.enum(EFFORTS);

/** "sonnet" or "grok-4.7:high". */
const chainItem = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(:(low|medium|high|xhigh))?$/, 'expected "<model>" or "<model>:<low|medium|high|xhigh>"');

export const RosterEntrySchema = z
  .strictObject({
    name: z.string().min(1),
    backend: z.enum(["codex", "claude", "opencode"]),
    provider: z.enum(["openai", "anthropic"]).optional(),
    model: z.string().min(1).optional(),
    routes: z.strictObject({ openrouter: z.string().min(1).optional(), "opencode-go": z.string().min(1).optional() }).optional(),
    effort: effort.optional(),
    /** Transcript size (estimated tokens) where kmalu summarizes the older turns. Default 60000. */
    summary_at_tokens: z.number().int().positive().optional(),
    limit: z.string().regex(/^[a-z_]+\.[a-z0-9_]+_per_\d+h$/, 'expected "<table>.<name>_per_<N>h"').optional(),
    /** USD per million tokens, for the usage report's estimated cost. Goes before the built-in table. */
    price: z.strictObject({
      input: z.number().nonnegative(),
      output: z.number().nonnegative(),
      cache_read: z.number().nonnegative().optional(),
      cache_write: z.number().nonnegative().optional(),
    }).optional(),
  })
  .superRefine((e, ctx) => {
    const fixed = e.provider !== undefined || e.model !== undefined;
    if (fixed && e.routes) ctx.addIssue({ code: "custom", message: "give either provider + model, or routes, not both" });
    if (!fixed && !e.routes) ctx.addIssue({ code: "custom", message: "give provider + model, or routes" });
    if (fixed && (!e.provider || !e.model)) ctx.addIssue({ code: "custom", message: "provider and model go together" });
    if (e.routes && !e.routes.openrouter && !e.routes["opencode-go"])
      ctx.addIssue({ code: "custom", path: ["routes"], message: "needs at least one route" });
  });

export type RosterEntry = z.infer<typeof RosterEntrySchema>;

/** The shape of defaults/models.toml, after a workspace's [models] overrides are merged in. */
export const ModelsSchema = z.strictObject({
  cooldown_minutes: z.number().positive(),
  openrouter_key_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  opencode_go: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /** Covered escalation: a stuck worker on one of `from`, with the OpenAI and Anthropic models out, moves to `to`. */
  covered_escalation: z.strictObject({ from: z.array(z.string()), to: chainItem }).optional(),
  roster: z.record(z.string().regex(/^[A-Za-z0-9._-]+$/), RosterEntrySchema),
  chains: z.strictObject(Object.fromEntries(CHAIN_NAMES.map((c) => [c, z.array(chainItem)])) as Record<ChainName, z.ZodArray<typeof chainItem>>),
});

export type Models = z.infer<typeof ModelsSchema>;

const ProjectSchema = z
  .strictObject({
    folder: z.string().min(1),
    /** Where task worktrees go. `{id}` is the task id; `{repo}` the repo folder name (required for an umbrella). */
    worktrees: z.string().includes("{id}", { message: 'must contain "{id}"' }).optional(),
    /** An umbrella: `folder` holds several repos (direct children with a .git), not one. `task_start` picks one with `repo`. */
    umbrella: z.boolean().default(false),
    read_only: z.boolean().default(false),
    deny_models: z.array(z.string()).default([]),
    /** What the `lgtm` tool does: post a "/lgtm" comment, squash-merge the PR, or nothing (refused). */
    lgtm: z.enum(["comment", "merge", "off"]).default("comment"),
  })
  .superRefine((p, ctx) => {
    if (p.umbrella && p.worktrees && !p.worktrees.includes("{repo}"))
      ctx.addIssue({ code: "custom", path: ["worktrees"], message: 'an umbrella project needs "{repo}" in worktrees' });
  });

const ToolSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/, "use lower_snake_case"),
  role: z.enum(ROLES),
  command: z.array(z.string().min(1)).min(1),
  input: z.string().min(1),
});

/** One GitHub search (`[[intake]]`). `project`: put every result in this project. */
const IntakeSchema = z.strictObject({
  query: z.string().trim().min(1).max(1000),
  project: z.string().optional(),
});

const dnsName = z.string().toLowerCase().max(253)
  .regex(/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "expected a DNS name or *.example.com");
const acme = z.strictObject({
  names: z.array(dnsName).min(1).refine((names) => new Set(names).size === names.length, "duplicate DNS name"),
  email: z.email().optional(),
  provider: z.enum(["cloudflare", "exec"]),
  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  token_file: z.string().min(1).optional(),
  hook: z.string().min(1).optional(),
  staging: z.boolean().optional(),
}).superRefine((a, ctx) => {
  if (a.provider === "cloudflare" && (a.hook || !!a.token_env === !!a.token_file)) {
    ctx.addIssue({ code: "custom", message: "cloudflare needs either token_env or token_file and no hook" });
  }
  if (a.provider === "exec" && (!a.hook || a.token_env || a.token_file)) {
    ctx.addIssue({ code: "custom", message: "exec needs a hook and no token settings" });
  }
});

export type AcmeConfig = z.infer<typeof acme>;

/** `[phone]`: pairing a phone app with a passkey and its device keys (docs/phone.md). Off unless `enabled = true`. */
export const PhoneConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    restart: z.boolean().default(false),
    /** WebAuthn relying party id: the host that serves the app's assetlinks.json. */
    rp_id: dnsName.refine((n) => !n.startsWith("*."), "no wildcard").optional(),
    /** Allowed clientDataJSON origins: only `android:apk-key-hash:<b64u>` (the app's signing key). No web origins. */
    app_origins: z
      .array(z.string().refine((o) => /^android:apk-key-hash:[A-Za-z0-9_-]+$/.test(o), 'must be "android:apk-key-hash:<b64u of the app signing key hash>" (web origins are not allowed)'))
      .default([]),
    /** Device key lifetime in days. */
    device_days: z.number().int().min(1).max(365).default(30),
  })
  .superRefine((p, ctx) => {
    if (!p.enabled) return;
    if (!p.rp_id) ctx.addIssue({ code: "custom", path: ["rp_id"], message: "enabled needs rp_id" });
    if (!p.app_origins.length) ctx.addIssue({ code: "custom", path: ["app_origins"], message: "enabled needs at least one entry" });
  });

export type PhoneConfig = z.infer<typeof PhoneConfigSchema>;

/** A workspace's kmalu.toml. */
export const WorkspaceSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lower-case letters, digits and dashes"),
  prompt: z.string().min(1),
  prompts_dir: z.string().min(1).default("prompts"),
  /** How tool text names the person kmalu works for. */
  owner_name: z.string().min(1).default("the user"),
  providers: z.array(z.enum(PROVIDERS)).min(1),
  herdr: z.strictObject({ work_tab: z.string().optional(), reviewer_tab: z.string().optional() }).optional(),
  projects: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), ProjectSchema).default({}),
  /** Deep-merged over defaults/models.toml. Validated after the merge. */
  models: z.record(z.string(), z.unknown()).default({}),
  open_weights: z
    .strictObject({
      route: z.enum(ROUTES),
      when_openrouter_spent: z.enum(ROUTES).default("opencode-go"),
      projects: z.record(z.string(), z.enum(ROUTES)).default({}),
    })
    .optional(),
  guards: z.strictObject({ outward_actions: z.enum(["allow", "ask"]).default("allow") }).default({ outward_actions: "allow" }),
  tools: z.array(ToolSchema).default([]),
  /** GitHub searches the daemon runs every 5 minutes for the web page and the orchestrator (`intake_list`). */
  intake: z.array(IntakeSchema).default([]),
  /** The phone path (relay client). Off unless `enabled = true`. */
  relay: RelayConfigSchema.optional(),
  /** Phone pairing and device keys (docs/phone.md). */
  phone: PhoneConfigSchema.default({ enabled: false, restart: false, app_origins: [], device_days: 30 }),
  /**
   * "fenced": Claude and OpenCode workers get their worktree, git common dir, temp and optional Go cache.
   * "off": Claude workers run without the OS sandbox. OpenCode keeps its macOS sandbox in both modes. Codex
   * workers always run with full access (its sandbox keeps .git read-only); reviewers stay sandboxed.
   */
  workers: z
    .strictObject({
      sandbox: z.enum(["fenced", "off"]).default("fenced"),
      /** Give writable fenced workers a per-task Go build cache and private temp directory. */
      go: z.boolean().default(true),
      /** More hosts a fenced Claude worker may reach (git hosts and common package registries are built in). */
      hosts: z.array(z.string().regex(/^(\*\.)?[a-z0-9.-]+$/, "a host name, or *.example.com")).default([]),
    })
    .default({ sandbox: "fenced", hosts: [], go: true }),
  /**
   * The orchestrator's access. "tools" (default): only kmalu's own tools. "full": the same native capabilities as an
   * ordinary interactive CLI session (shell, file reads and edits, no sandbox), in the workspace folder. Workers and
   * reviewers are not affected.
   * `connectors = true` (full access only): the orchestrator also gets the owner's own MCP servers and connectors
   * (claude.ai connectors in Claude, MCP servers and apps in Codex), for example mail. Workers never get them.
   */
  orchestrator: z
    .strictObject({
      access: z.enum(["tools", "full"]).default("tools"),
      connectors: z.boolean().default(false),
      /** Planning mode: the workspace folder (relative) where plan_start puts new plan files. */
      plans: z
        .string()
        .min(1)
        .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), { message: "use a relative folder inside the workspace" })
        .default("plans"),
    })
    .refine((o) => !o.connectors || o.access === "full", { message: 'connectors = true needs access = "full"', path: ["connectors"] })
    .default({ access: "tools", connectors: false, plans: "plans" }),
  /** Daemon settings. All optional. */
  daemon: z
    .strictObject({
      /** A backend tool call with no result for this long is stopped. kmalu's own `ask` is not counted. */
      tool_timeout_minutes: z.number().positive().default(20),
      /** How often each backend's health is checked. */
      health_minutes: z.number().positive().default(60),
      auto_update: z.boolean().default(false),
    })
    .default({ tool_timeout_minutes: 20, health_minutes: 60, auto_update: false }),
  /**
   * The daemon serves HTTP on loopback. A LAN address requires an allow list and always uses HTTPS.
   * listen takes an IP (bracket IPv6) or localhost and a port, or "off". Port 0 picks a free port.
   * Default: 127.0.0.1:3860, trying through 3869. Use ACME, supply both PEM paths or let the daemon sign a certificate.
   * `group`: other workspaces on this machine to show on the same page (folders, relative to this workspace, `~`
   * expanded). Both sides must list each other. See docs/web.md, "Grouped pages".
   */
  web: z
    .strictObject({
      listen: z.string().optional(),
      group: z.array(z.string().min(1)).default([]),
      acme: acme.optional(),
      allow: z.array(z.string().refine((v) => !!parseNetwork(v), "expected an IP address or CIDR")).optional(),
      tls_cert: z.string().trim().min(1).optional(),
      tls_key: z.string().trim().min(1).optional(),
    })
    .superRefine((web, ctx) => {
      const r = web.listen === undefined ? "off" : parseListen(web.listen);
      if (r !== "off") {
        if ("error" in r) ctx.addIssue({ code: "custom", path: ["listen"], message: r.error });
        else if (!isLoopback(r.host) && !web.allow?.length) {
          ctx.addIssue({ code: "custom", path: ["allow"], message: "LAN listening requires at least one client address or CIDR" });
        }
      }
      if (web.acme && (web.tls_cert || web.tls_key || r === "off" || ("host" in r && isLoopback(r.host)))) {
        ctx.addIssue({ code: "custom", path: ["acme"], message: "ACME needs a LAN listener without tls_cert or tls_key" });
      }
      if (!!web.tls_cert !== !!web.tls_key) {
        ctx.addIssue({ code: "custom", message: "set both tls_cert and tls_key or neither" });
      }
    })
    .default({ group: [] }),
});

export type Workspace = z.infer<typeof WorkspaceSchema>;
export type WebListenerConfig = Omit<Workspace["web"], "group">;
export type ProjectConfig = Workspace["projects"][string];
export type ToolConfig = Workspace["tools"][number];
export type IntakeConfig = Workspace["intake"][number];
