// Message types of the bus (plan section 3). All of them go into the hash-chained log with full text.

/** Sender / receiver ids. The orchestrator and Daniel have fixed ids; every other id is a worker or reviewer. */
export const ORCH = "orch";
export const DANIEL = "daniel";
/** Receiver for "every worker". */
export const ALL = "@all";

export type MessageType =
  | "order"
  | "ask"
  | "answer"
  | "report"
  | "msg"
  | "claim"
  | "release"
  | "ask_daniel"
  | "daniel_reply"
  | "notice";

export type AskKind = "question" | "blocked" | "escalation";
export type ReportKind = "progress" | "done";

interface Base {
  id: string;
  from: string;
  /** An agent id, "@all", or "daniel". */
  to: string;
  /** Reply chain. A message that starts a chain has thread === id. */
  thread: string;
  /** ISO time. */
  at: string;
  text: string;
}

export interface Order extends Base {
  type: "order";
  /** Stop the receiver's turn now and deliver this at once. */
  urgent: boolean;
}
export interface Ask extends Base {
  type: "ask";
  kind: AskKind;
  /** The asker keeps working and gets the answer at its next turn edge. */
  nonblocking: boolean;
}
export interface Answer extends Base {
  type: "answer";
  /** Id of the ask it answers. */
  re: string;
}
export interface Report extends Base {
  type: "report";
  kind: ReportKind;
}
export interface Msg extends Base {
  type: "msg";
  /** Optional id of a message this one replies to. */
  re?: string;
}
export interface Claim extends Base {
  type: "claim";
  paths: string[];
}
export interface Release extends Base {
  type: "release";
  paths: string[];
}
export interface AskDaniel extends Base {
  type: "ask_daniel";
  options: string[];
}
export interface DanielReply extends Base {
  type: "daniel_reply";
  /** Id of the ask_daniel it answers. */
  re: string;
}

/** A note from kmalu itself (reminder, "stopped without report"). Logged as kind "event". */
export interface Notice extends Base {
  type: "notice";
}

export type Message = Order | Ask | Answer | Report | Msg | Claim | Release | AskDaniel | DanielReply | Notice;

/** What a sender gives to `bus.post`: the bus fills `id`, `thread` (if absent) and `at`. */
export type Draft = Message extends infer M
  ? M extends Message
    ? Omit<M, "id" | "at" | "thread"> & { thread?: string }
    : never
  : never;

export type AgentRole = "orchestrator" | "worker" | "reviewer";
export type AgentState = "working" | "waiting_ask" | "waiting_dialog" | "idle" | "failed";
