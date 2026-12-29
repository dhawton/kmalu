#!/usr/bin/env bun
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { check } from "./check";
import { ConfigError, loadConfig, ROUTES, type Route } from "./config";
import { FileState, Router, statePath } from "./router";
import { formatVersion, getVersion } from "./version";

const USAGE = `usage:
  kmalu --version | version                 print version, build and commit
  kmalu upgrade | update                    install the latest standalone binary
  kmalu upgrade --check                     check for a newer release without installing it
  kmalu check [dir]                          validate <dir>/kmalu.toml (default: current folder)
  kmalu route <openrouter|opencode-go> [dir] set the open-weights route for the workspace in <dir>
  kmalu status [dir] [--json]              show daemon and routing status
  kmalu commands [dir] [--since 7d]        count the shell commands the agents ran (from the transcripts)
  kmalu grant <task> <grant> [--for 2h] [dir] grant temporary access (interactive)
  kmalu grants [dir]                         list active grants and deadlines
  kmalu revoke <task> <grant|all> [dir]      withdraw access (interactive)
  kmalu service install|uninstall|status [dir] manage the per-user daemon service
  kmalu view <agent> [--dir <workspace>]     follow one agent live and type to it (needs the daemon)
  kmalu start [dir]                          start the daemon in the background and open the orchestrator view
  kmalu stop [dir]                           stop the daemon and all its agents
  kmalu restart [dir]                        restart the daemon on the installed binary; agents and asks come back
  kmalu web [dir] [--no-open]                open the web page (a one-time login link; needs the daemon)
  kmalu pair [dir] [--name <name>]           pair a phone: a one-time code and QR (needs the daemon and [phone])
  kmalu devices [dir]                        list paired phones (passkeys and device keys)
  kmalu devices allow-restart <name> [dir]   allow this passkey to restart when [phone] restart is on
  kmalu devices deny-restart <name> [dir]    remove this passkey's restart permission
  kmalu devices revoke <name> [dir]          remove a phone's passkey and device keys, close its sessions
  kmalu plan start "<topic>" [--file x.md] [dir]  start planning mode with the orchestrator (needs the daemon)
  kmalu plan done [--force] [dir]            end planning mode: start the work, or drop the plan with --force
  kmalu daemon [dir]                         run the daemon in the foreground (one per workspace)
  kmalu tools                                MCP tool relay that backends start (needs KMALU_SOCKET, KMALU_TOKEN_FILE)`;

/** Run the CLI. Returns the exit code. Output goes through `out` / `err` so tests can capture it. */
export async function main(argv: string[], out = console.log, err = console.error): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "--version":
    case "version":
      out(formatVersion(getVersion()));
      return 0;
    case "upgrade":
    case "update": {
      const { updateMain } = await import("./update");
      return updateMain(cmd, rest, out, err);
    }
    case "check": {
      const dir = resolve(rest[0] ?? ".");
      const r = await check(dir, { state: new FileState(statePath(dir)).load() });
      if (r.report.length) out(`chains for ${dir}:\n${r.report.join("\n")}`);
      for (const note of r.notes) out(`note: ${note}`);
      if (!r.ok) {
        err(`kmalu check: ${r.problems.length} problem(s):\n${r.problems.map((p) => `  ${p}`).join("\n")}`);
        return 1;
      }
      out("kmalu check: ok");
      return 0;
    }
    case "route": {
      const route = rest[0] as Route | undefined;
      if (!route || !ROUTES.includes(route)) {
        err(USAGE);
        return 2;
      }
      const dir = resolve(rest[1] ?? ".");
      try {
        const config = await loadConfig(dir);
        if (!config.workspace.providers.includes(route)) {
          err(`kmalu route: provider "${route}" is not in this profile's providers list`);
          return 1;
        }
        const router = new Router(config, {
          state: new FileState(statePath(config.dir)),
          log: (rec) => {
            mkdirSync(join(config.dir, ".kmalu"), { recursive: true });
            appendFileSync(join(config.dir, ".kmalu", "log.jsonl"), `${JSON.stringify(rec)}\n`);
          },
        });
        out(router.setRoute(route).text);
        return 0;
      } catch (e) {
        if (e instanceof ConfigError) {
          err(e.message);
          return 1;
        }
        throw e;
      }
    }
    case "commands": {
      const { commandsMain } = await import("./commands");
      return commandsMain(rest, out, err);
    }
    case "status": {
      const { statusMain } = await import("./status");
      return statusMain(rest, out, err);
    }
    case "grant":
    case "grants":
    case "revoke": {
      const { grantsMain } = await import("./grants/command");
      return grantsMain(cmd, rest, out, err);
    }
    case "service": {
      const { serviceMain } = await import("./service");
      return serviceMain(rest, out, err);
    }
    case "daemon": {
      const { daemonMain } = await import("./daemon/command");
      return daemonMain(rest, out, err);
    }
    case "start": {
      const { startMain } = await import("./daemon/command");
      return startMain(rest, out, err);
    }
    case "stop": {
      const { stopMain } = await import("./daemon/command");
      return stopMain(rest, out, err);
    }
    case "restart": {
      const { restartMain } = await import("./daemon/command");
      return restartMain(rest, out, err);
    }
    case "tools": {
      const { relayMain } = await import("./daemon/relay");
      return relayMain();
    }
    case "web": {
      const { webMain } = await import("./web/command");
      return webMain(rest, out, err);
    }
    case "pair": {
      const { pairMain } = await import("./phone/command");
      return pairMain(rest, out, err);
    }
    case "devices": {
      const { devicesMain } = await import("./phone/command");
      return devicesMain(rest, out, err);
    }
    case "plan": {
      const { planMain } = await import("./daemon/command");
      return planMain(rest, out, err);
    }
    case "view": {
      const { viewMain } = await import("./view/command");
      return viewMain(rest, err);
    }
    case undefined:
    case "-h":
    case "--help":
    case "help":
      out(USAGE);
      return cmd === undefined ? 2 : 0;
    default:
      err(`kmalu: unknown command "${cmd}"\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
