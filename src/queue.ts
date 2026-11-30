import { type Caller, type Message, ServiceDeniedError } from "@valethq/sdk";
import type { Env } from "./env";
import { type Active, execute, type Job } from "./runner";

export interface Finished {
  sessionId: string;
  messageId: string;
  runId?: string;
}

interface SessionQueue {
  active?: Active;
  pending: Job[];
  draining: boolean;
}

export class RunQueue {
  readonly #env: Env;
  readonly #queues = new Map<string, SessionQueue>();
  readonly #listeners = new Set<(f: Finished) => void>();
  readonly #replyCallers = new Map<string, Caller>();
  /** Sessions with a compaction in flight; their pending jobs wait for it. */
  readonly #compacting = new Map<string, Promise<void>>();

  constructor(env: Env) {
    this.#env = env;
  }

  async postReply(
    sessionId: string,
    text: string,
    caller: Caller & { actor: NonNullable<Caller["actor"]> },
  ): Promise<void> {
    // Keep the delegated credential and caps available to the message.create hook.
    const id = crypto.randomUUID();
    this.#replyCallers.set(id, caller);
    try {
      const result = await this.#env.ctx.store.as({ principalId: caller.actor.principalId }).messages.create({
        sessionId,
        role: "user",
        authorPrincipalId: caller.actor.principalId,
        delivery: "queue",
        meta: { asyncQuestionReply: id },
        parts: [{ type: "text", text }],
      });
      if ("cancelled" in result) throw new ServiceDeniedError(result.cancelReason ?? "answer was denied");
    } finally {
      this.#replyCallers.delete(id);
    }
  }

  replyCaller(message: Message, writer: Caller): Caller {
    if (writer.plugin !== this.#env.ctx.plugin.id) return writer;
    const id = message.meta.asyncQuestionReply;
    const caller = typeof id === "string" ? this.#replyCallers.get(id) : undefined;
    return caller?.actor && caller.actor.principalId === message.authorPrincipalId ? caller : writer;
  }

  enqueue(job: Job): void {
    const delivery = job.delivery ?? this.#env.ctx.config.queueMode;
    const queue = this.#queues.get(job.sessionId) ?? { pending: [], draining: false };
    this.#queues.set(job.sessionId, queue);
    if (delivery === "interrupt" && queue.active) {
      queue.pending.unshift(job);
      void this.cancelActive(job.sessionId, this.#env.ctx.plugin.id);
    } else queue.pending.push(job);
    void this.#drain(job.sessionId, queue);
  }

  /** Holds the session's queue until the returned function is called; used while a compaction runs. */
  async beginCompact(sessionId: string): Promise<() => void> {
    const previous = this.#compacting.get(sessionId);
    if (previous) await previous;
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#compacting.set(sessionId, promise);
    return () => {
      if (this.#compacting.get(sessionId) !== promise) return;
      this.#compacting.delete(sessionId);
      release();
    };
  }

  async cancelActive(sessionId: string, by: string): Promise<boolean> {
    const runId = this.#queues.get(sessionId)?.active?.runId;
    if (!runId) return false;
    try {
      await this.#env.ctx.store.runs.cancel(runId, by);
      return true;
    } catch (error) {
      this.#env.ctx.log.warn("run cancel refused", { runId, error: String(error) });
      return false;
    }
  }

  abort(runId: string): void {
    for (const queue of this.#queues.values()) {
      if (queue.active?.runId === runId) queue.active.controller.abort();
    }
  }

  dropSession(sessionId: string): void {
    const queue = this.#queues.get(sessionId);
    if (!queue) return;
    const dropped = queue.pending;
    queue.pending = [];
    queue.active?.controller.abort();
    for (const job of dropped) for (const fn of this.#listeners) fn({ sessionId, messageId: job.message.id });
  }

  /** The user message the active job is answering, if a job is in progress. */
  activeMessageId(sessionId: string): string | undefined {
    return this.#queues.get(sessionId)?.active?.messageId;
  }

  /** A message that will never run (derived work without a valid origin): ends the wait of whoever posted it. */
  refuse(sessionId: string, messageId: string): void {
    for (const fn of this.#listeners) fn({ sessionId, messageId });
  }

  /** Removes one pending job and notifies listeners. The active run and every other job stay. */
  dropJob(sessionId: string, messageId: string): boolean {
    const queue = this.#queues.get(sessionId);
    if (!queue) return false;
    const index = queue.pending.findIndex((job) => job.message.id === messageId);
    if (index < 0) return false;
    queue.pending.splice(index, 1);
    for (const fn of this.#listeners) fn({ sessionId, messageId });
    return true;
  }

  /** Calls `fn` after each job ends, whatever its outcome. Returns the unsubscribe. */
  onFinished(fn: (f: Finished) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  snapshot(sessionId: string): {
    activeRunId?: string;
    queued: number;
    pendingInputs?: { inputId: string; delivery?: Job["delivery"] }[];
  } {
    const queue = this.#queues.get(sessionId);
    return {
      ...(queue?.active?.runId ? { activeRunId: queue.active.runId } : {}),
      queued: queue?.pending.length ?? 0,
      pendingInputs: (queue?.pending ?? []).map((job) => ({
        inputId: job.message.id,
        ...(job.delivery === undefined ? {} : { delivery: job.delivery }),
      })),
    };
  }

  compacting(sessionId: string): boolean {
    return this.#compacting.has(sessionId);
  }

  /** agent@1 cancel: drops queued input and hard-cancels the active run. */
  async cancelSession(
    sessionId: string,
    by: string,
  ): Promise<{ cancelledRunId?: string; droppedInputIds: string[] }> {
    const queue = this.#queues.get(sessionId);
    if (!queue) return { droppedInputIds: [] };
    const dropped = queue.pending.map((job) => job.message.id);
    queue.pending = [];
    for (const inputId of dropped) for (const fn of this.#listeners) fn({ sessionId, messageId: inputId });
    const runId = queue.active?.runId;
    if (runId === undefined) return { droppedInputIds: dropped };
    try {
      await this.#env.ctx.store.runs.cancel(runId, by);
      queue.active?.controller.abort();
      return { cancelledRunId: runId, droppedInputIds: dropped };
    } catch (error) {
      this.#env.ctx.log.warn("run cancel refused", { runId, error: String(error) });
      return { droppedInputIds: dropped };
    }
  }

  async #drain(sessionId: string, queue: SessionQueue): Promise<void> {
    if (queue.draining) return;
    queue.draining = true;
    await this.#setStatus(sessionId, "running");
    try {
      for (let job = queue.pending.shift(); job; job = queue.pending.shift()) {
        const compacting = this.#compacting.get(sessionId);
        if (compacting) await compacting;
        queue.active = { controller: new AbortController(), messageId: job.message.id };
        try {
          await execute(this.#env, job, queue.active);
        } catch (error) {
          this.#env.ctx.log.error("run failed", { sessionId, error: String(error) });
        }
        const runId = queue.active.runId;
        for (const fn of this.#listeners)
          fn({ sessionId, messageId: job.message.id, ...(runId ? { runId } : {}) });
        queue.active = undefined;
      }
    } finally {
      if (queue.pending.length === 0) await this.#setStatus(sessionId, "idle");
      queue.draining = false;
      if (queue.pending.length === 0) this.#queues.delete(sessionId);
      else void this.#drain(sessionId, queue);
    }
  }

  /** The session's status is owned by the agent: running while a run is active or queued. */
  async #setStatus(sessionId: string, status: "running" | "idle"): Promise<void> {
    const { store } = this.#env.ctx;
    const session = store.sessions.get(sessionId);
    if (session === undefined || session.status === "archived") return;
    await store.sessions.update(sessionId, { status }).catch(() => {});
  }
}
