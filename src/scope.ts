import {
  AgentOperationError,
  type AgentCall,
  type AgentSubject,
  type Caller,
  can,
  type ResourceScope,
  ServiceDeniedError,
  type Session,
  sessionResource,
} from "@valethq/sdk";
import { compactSession } from "./compact";
import type { Env } from "./env";
import { forkSession } from "./fork";
import { resolveModel } from "./model";
import { moveDenied, moveSession } from "./move";
import type { RunQueue } from "./queue";

/** The provider's own caller combined with the subject the consuming plugin delegated. */
const callerOf = (caller: Caller, subject: AgentSubject): Caller => ({ ...subject, plugin: caller.plugin });

function subjectOf(opts: AgentCall | undefined): AgentSubject {
  const subject = opts?.subject;
  if (subject?.actor?.principalId === undefined)
    throw new AgentOperationError("bad_request", "agent scope calls need an authenticated subject");
  return subject;
}

const storeFor = (env: Env, subject: AgentSubject) =>
  env.ctx.store.principals.get(subject.actor.principalId)
    ? env.ctx.store.as({ principalId: subject.actor.principalId })
    : env.ctx.store;

function requireAllow(env: Env, caller: Caller, permission: string, resource?: ResourceScope): void {
  const decision = can(env.ctx, caller, permission, resource);
  if (!decision.allow) throw new ServiceDeniedError(decision.reason);
}

/** Store and harness failures keep their meaning across the scope boundary instead of surfacing as 500s. */
const operational = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AgentOperationError || error instanceof ServiceDeniedError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/^unknown (session|message|project)/.test(message) || /has no messages/.test(message))
      throw new AgentOperationError("not_found", message);
    if (/turn is running/.test(message)) throw new AgentOperationError("busy", message);
    if (/already in that project/.test(message)) throw new AgentOperationError("bad_request", message);
    throw error;
  }
};

function descendants(store: Env["ctx"]["store"], session: Session): Session[] {
  const children = store.sessions
    .list({ projectId: session.projectId })
    .filter((s) => s.parentSessionId === session.id);
  return children.flatMap((child) => [child, ...descendants(store, child)]);
}

/** agent@1: session operations any consumer can use without naming this provider. */
export function provideAgent(env: Env, queue: RunQueue): void {
  const { ctx } = env;
  ctx.scopes.define({ name: "agent", version: 1, cardinality: "one" });
  ctx.scopes.provide("agent", (caller) => ({
    models: async (opts) => {
      subjectOf(opts);
      return env.catalog.providers();
    },

    state: async (sessionId, opts) => {
      const subject = subjectOf(opts);
      requireAllow(env, callerOf(caller, subject), "core:session.read", sessionResource(ctx, sessionId));
      const session = ctx.store.sessions.get(sessionId);
      if (!session) return undefined;
      const usage = env.lastUsage.get(sessionId);
      const { fallbacks: _f, ...model } = env.catalog.normalize(
        resolveModel(session, ctx.store.projects.get(session.projectId), ctx.config),
      );
      const snapshot = queue.snapshot(sessionId);
      return {
        ...(snapshot.activeRunId ? { activeRunId: snapshot.activeRunId } : {}),
        compacting: queue.compacting(sessionId),
        pendingInputs: (snapshot.pendingInputs ?? []).map((input) => ({
          inputId: input.inputId,
          delivery: input.delivery ?? ctx.config.queueMode ?? "queue",
        })),
        pendingInteractions: env.interactions.pending(sessionId),
        model,
        ...(usage ? { usage } : {}),
      };
    },

    cancel: (sessionId, opts) =>
      operational(async () => {
        const subject = subjectOf(opts);
        requireAllow(env, callerOf(caller, subject), "core:run.cancel", sessionResource(ctx, sessionId));
        if (!ctx.store.sessions.get(sessionId)) throw new AgentOperationError("not_found", "unknown session");
        const cancelling = queue.cancelSession(sessionId, subject.actor.principalId);
        env.compactions.get(sessionId)?.abort();
        const [cancelled, expiredInteractionIds] = await Promise.all([
          cancelling,
          env.interactions.expire(sessionId),
        ]);
        return {
          ...(cancelled.cancelledRunId ? { cancelledRunId: cancelled.cancelledRunId } : {}),
          droppedInputIds: cancelled.droppedInputIds,
          expiredInteractionIds,
        };
      }),

    fork: (sessionId, opts) =>
      operational(async () => {
        const subject = subjectOf(opts);
        const effective = callerOf(caller, subject);
        requireAllow(env, effective, "core:session.read", sessionResource(ctx, sessionId));
        const source = ctx.store.sessions.get(sessionId);
        if (!source) throw new AgentOperationError("not_found", "unknown session");
        const targetProject = opts.projectId ?? source.projectId;
        requireAllow(env, effective, "core:session.write", { id: `project:${targetProject}` });
        return forkSession(storeFor(env, subject), sessionId, opts.at, opts.projectId, opts.title);
      }),

    move: (sessionId, projectId, opts) =>
      operational(async () => {
        const subject = subjectOf(opts);
        const effective = callerOf(caller, subject);
        const source = ctx.store.sessions.get(sessionId);
        if (!source) throw new AgentOperationError("not_found", "unknown session");
        const denied = moveDenied(ctx, effective, ctx.store, source, projectId);
        if (denied) throw new ServiceDeniedError(denied.reason);
        const { activeRunId, queued } = queue.snapshot(sessionId);
        const tree = descendants(ctx.store, source);
        const moved = await moveSession(
          storeFor(env, subject),
          sessionId,
          projectId,
          activeRunId !== undefined || queued > 0 || queue.compacting(sessionId),
        );
        for (const session of [source, ...tree]) {
          await env.agents.drop(session.id);
          for (const provider of Object.keys(session.providerState))
            ctx.store.sessions.setProviderState(session.id, provider, {});
        }
        return moved;
      }),

    compact: (sessionId, opts) =>
      operational(async () => {
        const subject = subjectOf(opts);
        requireAllow(env, callerOf(caller, subject), "core:session.write", sessionResource(ctx, sessionId));
        const result = await compactSession(env, queue, sessionId, opts.instructions, "manual");
        if (result.text === undefined) return;
        throw new AgentOperationError(result.unsupported ? "unsupported" : "bad_request", result.text);
      }),

    respond: (sessionId, interactionId, response, opts) =>
      operational(async () => {
        const subject = subjectOf(opts);
        requireAllow(env, callerOf(caller, subject), "core:message.write", sessionResource(ctx, sessionId));
        await env.interactions.respond(sessionId, interactionId, response, subject, (text) =>
          queue.postReply(sessionId, text, { ...subject, plugin: caller.plugin }),
        );
      }),
  }));
}
