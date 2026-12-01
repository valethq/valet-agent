import {
  type AgentEvent,
  type AgentInteraction,
  type AgentInteractionResponse,
  AgentOperationError,
} from "@valethq/sdk";
import type { RunCtx } from "./run-types";

type Event = Extract<AgentEvent, { type: "interaction" }>;
type Pending = { record: AgentInteraction; event: Event; run: RunCtx };

/** Tracks responses for live provider callbacks. The request and its outcome also live in the transcript. */
export class Interactions {
  readonly #pending = new Map<string, Pending>();

  async open(run: RunCtx, event: Event): Promise<void> {
    if (run.signal.aborted) {
      event.cancel?.();
      return;
    }
    const id = crypto.randomUUID();
    const record: AgentInteraction = {
      ...event.request,
      id,
      sessionId: run.sessionId,
      runId: run.runId,
      status: "pending",
      createdAt: Date.now(),
    };
    try {
      await run.parts.persist({ type: "interaction-request", interactionId: id, request: event.request });
    } catch (error) {
      event.cancel?.();
      throw error;
    }
    this.#pending.set(id, { record, event, run });
    if (run.signal.aborted) await this.expire(run.sessionId, run.runId);
  }

  list(sessionId: string): AgentInteraction[] {
    return [...this.#pending.values()]
      .filter(({ record, run }) => record.sessionId === sessionId && !run.signal.aborted)
      .map(({ record }) => record);
  }

  async respond(
    sessionId: string,
    id: string,
    response: AgentInteractionResponse,
    principalId?: string,
  ): Promise<void> {
    const pending = this.#pending.get(id);
    if (pending?.record.sessionId !== sessionId || pending.run.signal.aborted)
      throw new AgentOperationError("conflict", "this interaction is no longer awaiting a response");
    const { record, event, run } = pending;
    const valid =
      response.type === "option"
        ? record.options?.some((option) => option.id === response.optionId)
        : response.type === "values"
          ? record.inputSchema !== undefined
          : record.kind !== "permission" && !record.inputSchema;
    if (!valid || event.validateResponse?.(response) === false)
      throw new AgentOperationError("bad_request", "the response does not match this interaction");
    this.#pending.delete(id);
    try {
      await run.parts.persist({
        type: "interaction-response",
        interactionId: id,
        response,
        ...(principalId ? { resolvedByPrincipalId: principalId } : {}),
      });
    } catch (error) {
      if (run.signal.aborted) event.cancel?.();
      else this.#pending.set(id, pending);
      throw error;
    }
    await event.respond(response);
  }

  async expire(sessionId: string, runId?: string): Promise<string[]> {
    const expired: string[] = [];
    const writes: Promise<void>[] = [];
    for (const [id, { record, event, run }] of this.#pending) {
      if (record.sessionId !== sessionId || (runId !== undefined && record.runId !== runId)) continue;
      this.#pending.delete(id);
      expired.push(id);
      writes.push(
        run.parts.persist({ type: "interaction-expired", interactionId: id }).finally(() => event.cancel?.()),
      );
    }
    const failed = (await Promise.allSettled(writes)).find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return expired;
  }
}
