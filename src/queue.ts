import type { MessageDelivery } from "@valethq/sdk";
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
  /** Sessions with a compaction in flight; their pending jobs wait for it. */
  readonly #compacting = new Map<string, Promise<void>>();

  constructor(env: Env) {
    this.#env = env;
  }

  enqueue(job: Job): void {
    const delivery = job.delivery ?? this.#env.ctx.config.queueMode ?? "queue";
    job = { ...job, delivery };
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
    for (
      let previous = this.#compacting.get(sessionId);
      previous;
      previous = this.#compacting.get(sessionId)
    ) {
      await previous;
    }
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
    this.dropPending(sessionId);
    this.#queues.get(sessionId)?.active?.controller.abort();
  }

  dropPending(sessionId: string): string[] {
    const queue = this.#queues.get(sessionId);
    if (!queue) return [];
    const dropped = queue.pending;
    queue.pending = [];
    for (const job of dropped) for (const fn of this.#listeners) fn({ sessionId, messageId: job.message.id });
    return dropped.map(({ message }) => message.id);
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
    compacting: boolean;
    pendingInputs: { inputId: string; delivery: MessageDelivery }[];
  } {
    const queue = this.#queues.get(sessionId);
    return {
      ...(queue?.active?.runId ? { activeRunId: queue.active.runId } : {}),
      queued: queue?.pending.length ?? 0,
      compacting: this.#compacting.has(sessionId),
      pendingInputs:
        queue?.pending.map(({ message, delivery }) => ({
          inputId: message.id,
          delivery: delivery ?? "queue",
        })) ?? [],
    };
  }

  async #drain(sessionId: string, queue: SessionQueue): Promise<void> {
    if (queue.draining) return;
    queue.draining = true;
    await this.#setStatus(sessionId, "running");
    try {
      while (queue.pending.length > 0) {
        for (
          let compacting = this.#compacting.get(sessionId);
          compacting;
          compacting = this.#compacting.get(sessionId)
        ) {
          await compacting;
        }
        const job = queue.pending.shift();
        if (!job) break;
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
