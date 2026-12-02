import type { AgentProvider, AgentSession, ModelOptions } from "@valethq/sdk";
import type { AgentCtx } from "./env";
import type { ToolRouter } from "./surface";

export interface AgentEntry {
  providerId: string;
  cwd: string;
  model: string;
  options: ModelOptions;
  session: AgentSession;
  needsPreamble: boolean;
  historyResumeId: string;
  historyThrough?: number;
  notedCompactions: number;
}

const sameOptions = (a: ModelOptions, b: ModelOptions): boolean => a.effort === b.effort && a.fast === b.fast;

/** One open AgentSession per valet session, kept for the life of the process. */
export class AgentSessions {
  readonly #entries = new Map<string, AgentEntry>();
  readonly #ctx: AgentCtx;
  readonly #tools: ToolRouter;

  constructor(ctx: AgentCtx, tools: ToolRouter) {
    this.#ctx = ctx;
    this.#tools = tools;
  }

  async acquire(
    provider: AgentProvider,
    sessionId: string,
    cwd: string,
    model: string,
    options: ModelOptions = {},
  ): Promise<AgentEntry> {
    let reseed = false;
    const existing = this.#entries.get(sessionId);
    if (existing?.providerId === provider.id && existing.cwd === cwd) {
      if (existing.model === model && sameOptions(existing.options, options)) return existing;
      if (existing.session.setModel) {
        await existing.session.setModel(model, options);
        existing.model = model;
        existing.options = options;
        return existing;
      }
      reseed = true;
    }
    await this.drop(sessionId);
    const state = this.#ctx.store.sessions.get(sessionId)?.providerState[provider.id] as
      | { resumeId?: string; cwd?: string; historyThrough?: number }
      | undefined;
    // spec-gap: a resume id without a history checkpoint or workspace cannot be reused safely.
    const resumeId =
      reseed || state?.historyThrough === undefined || state.cwd !== cwd ? undefined : state.resumeId;
    const session = await provider.open({
      sessionId,
      cwd,
      model,
      ...options,
      ...(resumeId ? { resumeId } : {}),
      tools: this.#tools.surface(sessionId),
      signal: this.#ctx.signal,
    });
    const resumed = session.resumeId === resumeId;
    const historyThrough = resumed ? state?.historyThrough : undefined;
    this.#ctx.store.sessions.setProviderState(sessionId, provider.id, {
      resumeId: session.resumeId,
      cwd,
      historyThrough,
    });
    const entry = {
      providerId: provider.id,
      cwd,
      model,
      options,
      session,
      needsPreamble: !resumed,
      historyResumeId: session.resumeId,
      historyThrough,
      notedCompactions: 0,
    };
    this.#entries.set(sessionId, entry);
    return entry;
  }

  checkpoint(sessionId: string, entry: AgentEntry, through: number | undefined): void {
    const resumeId = entry.session.resumeId;
    entry.historyResumeId = resumeId;
    entry.historyThrough = through;
    this.#ctx.store.sessions.setProviderState(sessionId, entry.providerId, {
      resumeId,
      cwd: entry.cwd,
      historyThrough: through,
    });
  }

  async drop(sessionId: string): Promise<void> {
    const entry = this.#entries.get(sessionId);
    this.#entries.delete(sessionId);
    await entry?.session.close().catch((error: unknown) => {
      this.#ctx.log.warn("agent session close failed", { sessionId, error: String(error) });
    });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#entries.keys()].map((id) => this.drop(id)));
  }
}
