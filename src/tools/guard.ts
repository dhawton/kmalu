// Outward actions (GitHub write, mail, issues) and `guards.outward_actions = "ask"`.
// In "ask" mode the first call raises an `ask_user` and returns "waiting for the user". When the user says yes, the
// front end calls `approve(askId)`; the next identical call goes through once.
import { USER, type Bus } from "../bus";

export type OutwardMode = "allow" | "ask";

export class OutwardGuard {
  /** key -> ask_user id */
  private pending = new Map<string, string>();
  private approved = new Set<string>();

  constructor(
    private bus: Bus,
    readonly mode: OutwardMode = "allow",
  ) {}

  /** Null when the call may run. Otherwise the text to return to the model. */
  check(tool: string, input: unknown): string | null {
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
    return `waiting for the user (asked as ${r.message.id}). Do not retry until the user answers.`;
  }

  /** The user said yes to this ask_user id. */
  approve(askId: string): boolean {
    for (const [key, id] of this.pending) {
      if (id === askId) {
        this.pending.delete(key);
        this.approved.add(key);
        return true;
      }
    }
    return false;
  }

  /** The user said no. */
  deny(askId: string): boolean {
    for (const [key, id] of this.pending) {
      if (id === askId) return this.pending.delete(key);
    }
    return false;
  }
}
