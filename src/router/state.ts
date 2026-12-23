import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Route } from "../config";

/** Router state that must survive a restart. Lives in `<workspace>/.kmalu/router-state.json`. */
export interface RouterState {
  /** Set by `kmalu route opencode-go`: every project uses this route. */
  route?: Route;
  /** Set when OpenRouter answered "out of credits". Cleared by `kmalu route openrouter`. */
  openrouterSpent?: { at: string };
  /** Request times (ms since epoch) per roster key, for models with a request window. */
  requests: Record<string, number[]>;
}

export interface StateStore {
  load(): RouterState;
  save(state: RouterState): void;
}

export const statePath = (workspaceDir: string) => join(workspaceDir, ".kmalu", "router-state.json");

export class MemoryState implements StateStore {
  constructor(private state: RouterState = { requests: {} }) {}
  load() { return structuredClone(this.state); }
  save(state: RouterState) { this.state = structuredClone(state); }
}

export class FileState implements StateStore {
  constructor(readonly path: string) {}

  load(): RouterState {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { requests: {} };
      throw e;
    }
    const raw = JSON.parse(text) as Partial<RouterState>;
    return { ...raw, requests: raw.requests ?? {} };
  }

  /** Write to a temp file, then rename, so a crash never leaves half a file. */
  save(state: RouterState) {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}
