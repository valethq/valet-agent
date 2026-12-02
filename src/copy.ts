import type { Message, Store } from "@valethq/sdk";

/** valet-agent's own keys in `message.meta.agent`. */
export interface AgentMeta {
  /** The message this one was copied from by a fork or move. Copies never start a run. */
  copiedFrom?: string;
  /** The run whose subagent tool posted this prompt into a child session. */
  parentRunId?: string;
}

export const agentMeta = (message: Message): AgentMeta => {
  const meta = message.meta.agent;
  const nested = typeof meta === "object" && meta !== null ? (meta as AgentMeta) : {};
  const copied = typeof message.meta.copiedFrom === "string" ? { copiedFrom: message.meta.copiedFrom } : {};
  return { ...nested, ...copied };
};

/** Copies the messages of `fromId` up to and including `throughSeq` into `toId`, in order, without waking them. */
export async function copyMessages(
  store: Store,
  fromId: string,
  toId: string,
  throughSeq: number,
): Promise<number> {
  const res = await store.messages.copy({ fromSessionId: fromId, toSessionId: toId, throughSeq });
  if ("cancelled" in res) throw new Error(`copy of messages refused: ${res.cancelReason ?? "cancelled"}`);
  return res.copied;
}
