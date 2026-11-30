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
  replying?: boolean;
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
    if (request.kind === "permission")
      throw new AgentOperationError("bad_request", "a permission interaction needs an option response");
    return;
  }
  if (request.kind !== "input" || typeof response.values !== "object" || response.values === null)
    throw new AgentOperationError("bad_request", "an input interaction needs a values response");
}

/** Provider-neutral interaction requests for one runtime. Requests are written to the run's assistant message and answered exactly once. */
export class Interactions {
  readonly #pending = new Map<string, Map<string, Pending>>();

  create(rc: RunCtx, init: AgentInteractionRequest & { id?: string }, respond: Pending["respond"]): string {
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
    session.set(id, { interaction, respond, rc });
    this.#pending.set(rc.sessionId, session);
    rc.parts.part({ type: "interaction-request", interactionId: id, request });
    return id;
  }

  createAsync(
    rc: RunCtx,
    request: AgentInteractionRequest & { kind: "question" },
    steer: (text: string) => Promise<boolean>,
  ): void {
    this.create(rc, { ...request, delivery: "async" }, async (response, followUp, maySteer) => {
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
    if (!pending || pending.replying)
      throw new AgentOperationError(
        "conflict",
        "the interaction is already being answered, resolved or expired",
      );
    validate(pending.interaction, response);
    const asyncQuestion = pending.interaction.delivery === "async";
    if (asyncQuestion) {
      pending.replying = true;
      try {
        const original = pending.rc.caller;
        const { runId: _originalRun, ...originalActor } = original.actor ?? {};
        const { runId: _replyRun, ...replyActor } = subject.actor;
        // Steered input uses the original run's tool permissions.
        const maySteer =
          original.credentialId === subject.credentialId && isDeepStrictEqual(originalActor, replyActor);
        await pending.respond(
          response,
          followUp &&
            ((text) => {
              if (this.#pending.get(sessionId)?.get(interactionId) !== pending)
                throw new AgentOperationError(
                  "conflict",
                  "the interaction expired before the reply could be queued",
                );
              return followUp(text);
            }),
          maySteer,
        );
      } catch (error) {
        pending.replying = false;
        throw error;
      }
    }
    session?.delete(interactionId);
    if (session?.size === 0 && this.#pending.get(sessionId) === session) this.#pending.delete(sessionId);
    pending.rc.parts.part({
      type: "interaction-response",
      interactionId,
      response,
      resolvedByPrincipalId: subject.actor.principalId,
    });
    await pending.rc.parts.flush();
    if (!asyncQuestion) await pending.respond(response);
  }

  /** Drops every pending request after cancellation. The provider callback is not answered with a fake approval. */
  expire(sessionId: string): string[] {
    const session = this.#pending.get(sessionId);
    if (!session) return [];
    this.#pending.delete(sessionId);
    return [...session.keys()];
  }
}

export function legacyPermissionResponse(response: AgentInteractionResponse): boolean {
  return (
    response.type === "option" &&
    (response.optionId === "allow" ||
      (!OPTION_RESPONSE.test(response.optionId) && response.optionId !== "deny"))
  );
}
