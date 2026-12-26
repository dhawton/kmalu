// The `[relay]` table of kmalu.toml. No URL or host name has a default: the workspace sets them.
import { z } from "zod";

export const REMOTE_MODES = ["full", "names-only", "off"] as const;
export type RemoteMode = (typeof REMOTE_MODES)[number];

export const RelayConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** Base URL of the relay, e.g. `https://relay.example.com`. https only (http only for localhost). */
    url: z.string().url().optional(),
    /** Name of the env var that holds the token. */
    token_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    /** A command (no shell) that prints the token on stdout, e.g. a keychain lookup. */
    token_command: z.array(z.string().min(1)).min(1).optional(),
    /** Profile name sent to the relay. Default: the workspace name. */
    profile: z.string().min(1).optional(),
    /** What leaves the machine: everything, only kinds and task ids, or nothing. */
    remote: z.enum(REMOTE_MODES).default("full"),
    /** Also send a progress event when an agent switches model. */
    notify_model_switch: z.boolean().default(false),
    status_interval_seconds: z.number().positive().default(30),
    /** Long-poll wait for replies, in seconds. */
    reply_wait_seconds: z.number().int().min(1).max(60).default(25),
    /** The relay pipe for phone sessions away from the LAN (docs/phone.md). Needs `[phone] enabled` and `url`. */
    pipe: z.boolean().default(false),
    /** Name of the env var that holds the pipe token. */
    pipe_token_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    /** A command (no shell) that prints the pipe token on stdout. */
    pipe_token_command: z.array(z.string().min(1)).min(1).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.pipe) {
      if (!c.url) ctx.addIssue({ code: "custom", path: ["url"], message: "pipe needs url" });
      if (!c.pipe_token_env && !c.pipe_token_command)
        ctx.addIssue({ code: "custom", path: ["pipe_token_env"], message: "pipe needs pipe_token_env or pipe_token_command" });
    }
    if (!c.enabled) return;
    if (!c.url) ctx.addIssue({ code: "custom", path: ["url"], message: "enabled needs url" });
    else {
      const u = new URL(c.url);
      if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname))
        ctx.addIssue({ code: "custom", path: ["url"], message: "must use https (http only for localhost)" });
    }
    if (!c.token_env && !c.token_command)
      ctx.addIssue({ code: "custom", path: ["token_env"], message: "enabled needs token_env or token_command" });
  });

export type RelayConfig = z.infer<typeof RelayConfigSchema>;
