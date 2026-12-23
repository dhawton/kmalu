// Outward actions (GitHub write, mail, issues) and `guards.outward_actions = "ask"`.
// In "ask" mode the first call raises an `ask_daniel` and returns "waiting for Daniel". When Daniel says yes, the
// front end calls `approve(askId)`; the next identical call goes through once.
import { DANIEL, type Bus } from "../bus";

export type OutwardMode = "allow" | "ask";

export class OutwardGuard {
  /** key -> ask_daniel id */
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
    if (pending) return `waiting for Daniel (question ${pending} is open). Do not retry until he answers.`;
    const r = this.bus.post({
      type: "ask_daniel",
      from: this.bus.orchestratorId,
      to: DANIEL,
      text: `Allow the outward action "${tool}"?\nInput: ${JSON.stringify(input)}`,
      options: ["yes", "no"],
    });
    this.pending.set(key, r.message.id);
    return `waiting for Daniel (asked as ${r.message.id}). Do not retry until he answers.`;
  }

  /** Daniel said yes to this ask_daniel id. */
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

  /** Daniel said no. */
  deny(askId: string): boolean {
    for (const [key, id] of this.pending) {
      if (id === askId) return this.pending.delete(key);
    }
    return false;
  }
}
