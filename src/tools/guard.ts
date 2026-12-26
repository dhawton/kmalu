// Outward actions (GitHub write, mail, issues) and `guards.outward_actions = "ask"`.
// In "ask" mode the first call raises an `ask_user` and returns "waiting for the user". When the user says yes, the
// front end calls `approve(askId)`; the next identical call goes through once. The asks show as approvals
// (`kind: "approval"`), so a phone needs its passkey to answer one (docs/phone.md).
import { USER, type Bus } from "../bus";

export type OutwardMode = "allow" | "ask";

/** An open ask: who called which tool with what input (as text, capped at 4000 characters). */
export interface OutwardAsk {
  agent: string;
  tool: string;
  input: string;
}

export class OutwardGuard {
  /** key -> ask_user id */
  private pending = new Map<string, string>();
  private approved = new Set<string>();
  /** ask_user id -> what it asks about */
  private asks = new Map<string, OutwardAsk>();

  constructor(
    private bus: Bus,
    readonly mode: OutwardMode = "allow",
  ) {}

  /** Null when the call may run. Otherwise the text to return to the model. */
  check(tool: string, input: unknown, agent = this.bus.orchestratorId): string | null {
    if (this.mode === "allow") return null;
    const key = `${tool}\n${JSON.stringify(input)}`;
    if (this.approved.delete(key)) return null;
    const pending = this.pending.get(key);
    if (pending) return `waiting for the user (question ${pending} is open). Do not retry until the user answers.`;
    const r = this.bus.post({
      type: "ask_user",
      from: this.bus.orchestratorId,
      to: USER,
      text: `Allow the outward action "${tool}"?\nInput: ${JSON.stringify(input)}`,
      options: ["yes", "no"],
    });
    this.pending.set(key, r.message.id);
    let shown = JSON.stringify(input, null, 2) ?? "";
    if (shown.length > 4000) shown = `${shown.slice(0, 4000)}…`;
    this.asks.set(r.message.id, { agent, tool, input: shown });
    return `waiting for the user (asked as ${r.message.id}). Do not retry until the user answers.`;
  }

  /** The ask behind this ask_user id, while it waits. */
  ask(askId: string): OutwardAsk | undefined {
    return this.asks.get(askId);
  }

  /** The user said yes to this ask_user id. */
  approve(askId: string): boolean {
    for (const [key, id] of this.pending) {
      if (id === askId) {
        this.pending.delete(key);
        this.asks.delete(askId);
        this.approved.add(key);
        return true;
      }
    }
    return false;
  }

  /** The user said no. */
  deny(askId: string): boolean {
    for (const [key, id] of this.pending) {
      if (id === askId) {
        this.asks.delete(askId);
        return this.pending.delete(key);
      }
    }
    return false;
  }
}
