import {
  AgentOperationError,
  type AgentInteraction,
  type AgentInteractionRequest,
  type AgentInteractionResponse,
} from "@valethq/sdk";
import type { RunCtx } from "./run-types";

interface Pending {
  interaction: AgentInteraction;
  respond(response: AgentInteractionResponse): void | Promise<void>;
  rc: RunCtx;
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

  create(
    rc: RunCtx,
    init: AgentInteractionRequest & { id?: string },
    respond: (response: AgentInteractionResponse) => void | Promise<void>,
  ): string {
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

  pending(sessionId: string): AgentInteraction[] {
    return [...(this.#pending.get(sessionId)?.values() ?? [])].map((p) => p.interaction);
  }

  async respond(
    sessionId: string,
    interactionId: string,
    response: AgentInteractionResponse,
    principalId: string,
  ): Promise<void> {
    const session = this.#pending.get(sessionId);
    const pending = session?.get(interactionId);
    if (!pending) throw new AgentOperationError("conflict", "the interaction is already resolved or expired");
    validate(pending.interaction, response);
    session?.delete(interactionId);
    pending.rc.parts.part({
      type: "interaction-response",
      interactionId,
      response,
      resolvedByPrincipalId: principalId,
    });
    await pending.rc.parts.flush();
    await pending.respond(response);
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
