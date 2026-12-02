import type { AgentEvent, AgentProvider, ModelInfo } from "@valethq/sdk";
import { CompactionRecorder, compactionNote, harnessCompactions } from "./compactions";
import type { Env } from "./env";
import { historyNote } from "./history";
import { runOptions } from "./catalog";
import type { ModelRef } from "./model";
import type { Outcome, RunCtx } from "./run-types";
import { legacyPermissionResponse } from "./interactions";
import { emitToolCall } from "./tools";

async function refusePermission(event: Extract<AgentEvent, { type: "interaction" }>): Promise<void> {
  if (event.cancel) {
    event.cancel();
    return;
  }
  const optionId = event.request.options?.find((option) => option.tone === "deny")?.id ?? "deny";
  await event.respond({ type: "option", optionId });
}

/** Runs one agent turn with the session's tools bound to this run. */
export async function runAgent(
  env: Env,
  provider: AgentProvider,
  cand: ModelRef,
  rc: RunCtx,
  info: ModelInfo,
): Promise<Outcome> {
  await env.tools.enter(rc);
  try {
    return await promptAgent(env, provider, cand, rc, info);
  } finally {
    env.tools.leave(rc);
  }
}

async function promptAgent(
  env: Env,
  provider: AgentProvider,
  cand: ModelRef,
  rc: RunCtx,
  info: ModelInfo,
): Promise<Outcome> {
  const { ctx } = env;
  const entry = await env.agents.acquire(provider, rc.sessionId, rc.cwd, cand.model, runOptions(cand, info));
  const context = ctx.scopes.get("context");
  const replaced = entry.historyResumeId !== entry.session.resumeId;
  const getPreamble = () =>
    context.preamble({
      sessionId: rc.sessionId,
      role: rc.role,
      model: { id: info.id, contextWindow: info.contextWindow || undefined },
    });
  const preamble = entry.needsPreamble || replaced ? await getPreamble() : undefined;
  const compactions = harnessCompactions(rc.store, rc.sessionId);
  const note = compactions.length > entry.notedCompactions;
  const through = replaced ? undefined : entry.historyThrough;
  let handoffPending = false;
  const buildContent = async (position: number | undefined, includeCompactions = note) => {
    const history = await historyNote(
      rc.store,
      rc.sessionId,
      rc.triggerSeq,
      position,
      context.handoff,
      rc.runId,
    );
    if (history && through !== undefined && !handoffPending) {
      // An interrupted restore may already have reached the native thread. Rebuild after an unconfirmed restore.
      env.agents.checkpoint(rc.sessionId, entry, undefined);
      handoffPending = true;
    }
    return [
      ...(history ? [history] : []),
      ...(includeCompactions ? [compactionNote(compactions)] : []),
      ...rc.content,
    ];
  };
  const content = await buildContent(through);
  if (note) entry.notedCompactions = compactions.length;
  const input = {
    content,
    ...(preamble ? { preamble } : {}),
    ...(through === undefined
      ? {}
      : {
          reseed: async () => {
            const seed = await getPreamble();
            return [
              ...(seed ? [{ type: "text" as const, text: seed }] : []),
              ...(await buildContent(undefined, compactions.length > 0)),
            ];
          },
        }),
  };
  const recorder = new CompactionRecorder(ctx, rc.sessionId, provider.label);
  let finishCancelled = false;
  let completed = false;
  const checkpoint = (seq: number) => env.agents.checkpoint(rc.sessionId, entry, seq);
  try {
    for await (const ev of entry.session.prompt(input, rc.signal)) {
      entry.needsPreamble = false;
      switch (ev.type) {
        case "text-delta":
        case "reasoning-delta":
          rc.parts.text(ev.type === "text-delta" ? "text" : "reasoning", ev.text);
          break;
        case "tool-start":
          rc.parts.start({ ...ev, status: "running" });
          break;
        case "tool-update":
          rc.parts.update(ev.callId, { outputDelta: ev.outputDelta, status: ev.status });
          break;
        case "tool-end":
          rc.parts.end(ev.callId, ev.status, {
            output: ev.output,
            ...(typeof ev.exitCode === "number"
              ? {
                  result: {
                    content: [],
                    isError: ev.status === "error",
                    meta: { exitCode: ev.exitCode },
                  },
                }
              : {}),
          });
          break;
        case "permission": {
          const { callId, title } = ev.request;
          const gate = await emitToolCall(ctx, rc, { callId, name: title, input: { title } });
          if (gate.cancelled) {
            ev.respond(false);
            rc.parts.update(callId, { status: "denied" });
            break;
          }
          await env.interactions.create(
            rc,
            {
              kind: "permission",
              title,
              summary: title,
              callId,
              detail: { title },
            },
            (response) => ev.respond(legacyPermissionResponse(response)),
            { cancel: () => ev.respond(false) },
          );
          break;
        }
        case "interaction": {
          // Policy and tool-role gates run before a user is asked; a denial is final and never answerable.
          if (ev.request.kind === "permission") {
            const callId = ev.request.callId ?? ev.request.id ?? crypto.randomUUID();
            const gate = await emitToolCall(ctx, rc, {
              callId,
              name: ev.request.title,
              input: ev.request.detail ?? { title: ev.request.title },
            });
            if (gate.cancelled) {
              await refusePermission(ev);
              rc.parts.update(callId, { status: "denied" });
              break;
            }
          }
          await env.interactions.create(rc, ev.request, ev.respond, ev);
          break;
        }
        case "async-question":
          await env.interactions.createAsync(rc, ev.request, ev.steer);
          break;
        case "usage":
          rc.usage(ev);
          break;
        case "notice":
          rc.parts.notice(ev.level === "warning" ? "warn" : ev.level, ev.text);
          break;
        case "compaction-start":
          // the harness compacts its own context; valet only marks it in the chat
          await recorder.start();
          break;
        case "compaction-end":
          await recorder.end(ev.status, ev.error);
          break;
        case "finish":
          finishCancelled = ev.reason === "cancelled";
          if (rc.signal.aborted || ev.reason === "cancelled") {
            if (handoffPending && !rc.parts.output) await env.agents.drop(rc.sessionId);
            return { status: "cancelled", ...(rc.parts.output ? { checkpoint } : {}) };
          }
          if (ev.reason === "error") return { status: "error", error: ev.error ?? "agent error" };
          completed = true;
          return { status: "stop", checkpoint };
      }
    }
    // spec-gap: an agent prompt that ends with no finish event is an error unless the run was aborted.
    if (rc.signal.aborted) {
      if (handoffPending) await env.agents.drop(rc.sessionId);
      return { status: "cancelled" };
    }
    return { status: "error", error: "agent stream ended without a finish event" };
  } finally {
    await env.interactions.expire(rc.sessionId, rc.runId, completed).catch((error: unknown) => {
      ctx.log.warn("could not persist interaction expiry", { runId: rc.runId, error: String(error) });
    });
    await recorder.end(
      rc.signal.aborted || finishCancelled ? "cancelled" : "failed",
      "the turn ended before the compaction finished",
    );
  }
}
