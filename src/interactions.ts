import { isDeepStrictEqual } from "node:util";
import {
  AgentOperationError,
  type AgentInteraction,
  type AgentInteractionRequest,
  type AgentInteractionResponse,
  type AgentSubject,
} from "@valethq/sdk";
import type { RunCtx } from "./run-types";

interface Pending {
  interaction: AgentInteraction;
  respond(
    response: AgentInteractionResponse,
    followUp?: (text: string) => Promise<void>,
    maySteer?: boolean,
  ): void | Promise<void>;
  rc: RunCtx;
  ready: Promise<void>;
  options: InteractionCallbacks;
  replying?: boolean;
  delivered?: { response: AgentInteractionResponse; principalId: string };
}

interface InteractionCallbacks {
  validateResponse?(response: AgentInteractionResponse): boolean;
  cancel?(): void;
}

const OPTION_RESPONSE = /^(allow|deny|yes|no)$/;

function normalized(request: AgentInteractionRequest): AgentInteractionRequest {
  if (typeof request.title !== "string" || request.title.trim() === "")
    throw new AgentOperationError("bad_request", "interaction request has no title");
  const out = structuredClone(request) as AgentInteractionRequest;
  if (out.kind === "permission" && out.options === undefined) {
    out.options = [
      { id: "allow", label: "Allow", tone: "allow", persistence: "once" },
      { id: "deny", label: "Deny", tone: "deny", persistence: "once" },
    ];
  }
  return out;
}

function validate(request: AgentInteractionRequest, response: AgentInteractionResponse): void {
  if (response.type === "option") {
    if (!request.options?.some((option) => option.id === response.optionId))
      throw new AgentOperationError("bad_request", `unknown interaction option "${response.optionId}"`);
    return;
  }
  if (response.type === "text") {
    if (request.kind === "permission" || request.inputSchema !== undefined)
      throw new AgentOperationError("bad_request", "this interaction does not accept a text response");
    return;
  }
  if (
    request.kind !== "input" ||
    request.inputSchema === undefined ||
    response.values === null ||
    Array.isArray(response.values)
  )
    throw new AgentOperationError("bad_request", "an input interaction needs a values response");
}

/** Provider-neutral interaction requests for one runtime. Requests are written to the run's assistant message and answered exactly once. */
export class Interactions {
  readonly #pending = new Map<string, Map<string, Pending>>();

  async create(
    rc: RunCtx,
    init: AgentInteractionRequest & { id?: string },
    respond: Pending["respond"],
    options: InteractionCallbacks = {},
  ): Promise<void> {
    if (rc.signal.aborted) {
      options.cancel?.();
      return;
    }
    const { id: requestedId, ...rest } = init;
    const request = normalized(rest);
    const id = requestedId ?? crypto.randomUUID();
    if (this.#pending.get(rc.sessionId)?.has(id))
      throw new AgentOperationError("conflict", `duplicate interaction "${id}"`);
    const interaction: AgentInteraction = {
      ...request,
      id,
      sessionId: rc.sessionId,
      runId: rc.runId,
      status: "pending",
      createdAt: Date.now(),
    };
    const session = this.#pending.get(rc.sessionId) ?? new Map<string, Pending>();
    const ready = rc.parts.persist({ type: "interaction-request", interactionId: id, request });
    session.set(id, { interaction, respond, rc, ready, options });
    this.#pending.set(rc.sessionId, session);
    try {
      await ready;
    } catch (error) {
      this.#remove(rc.sessionId, id, session);
      options.cancel?.();
      throw error;
    }
  }

  createAsync(
    rc: RunCtx,
    request: AgentInteractionRequest & { kind: "question" },
    steer: (text: string) => Promise<boolean>,
  ): Promise<void> {
    return this.create(rc, { ...request, delivery: "async" }, async (response, followUp, maySteer) => {
      const answer =
        response.type === "text"
          ? response.text
          : request.options?.find((option) => response.type === "option" && option.id === response.optionId)
              ?.label;
      if (answer === undefined || !followUp)
        throw new AgentOperationError("bad_request", "the question needs a text or option answer");
      const text = `Question: ${request.title}\nMy answer: ${answer}`;
      if (!maySteer || !(await steer(text))) await followUp(text);
    });
  }

  pending(sessionId: string): AgentInteraction[] {
    return [...(this.#pending.get(sessionId)?.values() ?? [])].map((p) => p.interaction);
  }

  async respond(
    sessionId: string,
    interactionId: string,
    response: AgentInteractionResponse,
    subject: AgentSubject,
    followUp?: (text: string) => Promise<void>,
  ): Promise<void> {
    const session = this.#pending.get(sessionId);
    const pending = session?.get(interactionId);
    if (!session || !pending || pending.replying)
      throw new AgentOperationError(
        "conflict",
        "the interaction is already being answered, resolved or expired",
      );
    validate(pending.interaction, response);
    if (pending.options.validateResponse?.(response) === false)
      throw new AgentOperationError("bad_request", "the provider rejected this response");
    if (
      pending.delivered &&
      (!isDeepStrictEqual(pending.delivered.response, response) ||
        pending.delivered.principalId !== subject.actor.principalId)
    )
      throw new AgentOperationError("conflict", "the async reply was already delivered");
    pending.replying = true;
    const asyncQuestion = pending.interaction.delivery === "async";
    try {
      await pending.ready;
      if (session.get(interactionId) !== pending || (!asyncQuestion && pending.rc.signal.aborted))
        throw new AgentOperationError("conflict", "the interaction expired before the reply");
      if (asyncQuestion && !pending.delivered) {
        const original = pending.rc.caller;
        const { runId: _originalRun, ...originalActor } = original.actor ?? {};
        const { runId: _replyRun, ...replyActor } = subject.actor;
        const maySteer =
          original.credentialId === subject.credentialId && isDeepStrictEqual(originalActor, replyActor);
        await pending.respond(
          response,
          followUp &&
            ((text) => {
              if (session.get(interactionId) !== pending)
                throw new AgentOperationError(
                  "conflict",
                  "the interaction expired before the reply could be queued",
                );
              return followUp(text);
            }),
          maySteer,
        );
        pending.delivered = { response, principalId: subject.actor.principalId };
      }
      await pending.rc.parts.persist({
        type: "interaction-response",
        interactionId,
        response,
        resolvedByPrincipalId: subject.actor.principalId,
      });
    } catch (error) {
      pending.replying = false;
      throw error;
    }
    this.#remove(sessionId, interactionId, session);
    if (!asyncQuestion) await pending.respond(response);
  }

  #remove(sessionId: string, id: string, session: Map<string, Pending>): void {
    session.delete(id);
    if (session.size === 0 && this.#pending.get(sessionId) === session) this.#pending.delete(sessionId);
  }

  /** Blocking requests expire with their turn. Async questions survive normal turn completion. */
  async expire(sessionId: string, runId?: string, keepAsync = false): Promise<string[]> {
    const session = this.#pending.get(sessionId);
    if (!session) return [];
    const expired: string[] = [];
    const writes: Promise<void>[] = [];
    for (const [id, pending] of session) {
      if (runId !== undefined && pending.rc.runId !== runId) continue;
      if (keepAsync && pending.interaction.delivery === "async") continue;
      if (pending.replying) continue;
      this.#remove(sessionId, id, session);
      expired.push(id);
      writes.push(
        pending.ready
          .then(() =>
            pending.rc.parts.persist({
              type: "interaction-expired",
              interactionId: id,
            }),
          )
          .finally(() => pending.options.cancel?.()),
      );
    }
    const failed = (await Promise.allSettled(writes)).find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return expired;
  }
}

export function legacyPermissionResponse(response: AgentInteractionResponse): boolean {
  return (
    response.type === "option" &&
    (response.optionId === "allow" ||
      (!OPTION_RESPONSE.test(response.optionId) && response.optionId !== "deny"))
  );
}
