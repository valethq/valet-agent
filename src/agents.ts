import type { AgentProvider, AgentSession, ModelOptions, SkillSummary } from "@valethq/sdk";
import type { AgentCtx } from "./env";
import type { ToolRouter } from "./surface";

export interface AgentEntry {
  providerId: string;
  model: string;
  cwd: string;
  options: ModelOptions;
  session: AgentSession;
  needsPreamble: boolean;
  notedCompactions: number;
  resumeId: string;
  skills?: SkillSummary[];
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
    if (
      this.#ctx.store.sessions.get(sessionId)?.settings?.chauffeurWorktree === true &&
      !("supportsRunnerWorktree" in provider && provider.supportsRunnerWorktree === true)
    ) {
      throw new Error(`The ${provider.label} provider does not support isolated Runner worktrees`);
    }
    let reseed = false;
    const existing = this.#entries.get(sessionId);
    if (existing?.providerId === provider.id) {
      if (existing.cwd === cwd && existing.model === model && sameOptions(existing.options, options))
        return existing;
      if (existing.cwd === cwd && existing.session.setModel) {
        await existing.session.setModel(model, options);
        existing.model = model;
        existing.options = options;
        return existing;
      }
      reseed = true;
    }
    await this.drop(sessionId);
    const state = this.#ctx.store.sessions.get(sessionId)?.providerState[provider.id] as
      | { resumeId?: string; cwd?: string; seeded?: boolean; skills?: SkillSummary[] }
      | undefined;
    const resumeId = reseed || (state?.cwd !== undefined && state.cwd !== cwd) ? undefined : state?.resumeId;
    const session = await provider.open({
      sessionId,
      cwd,
      model,
      ...options,
      ...(resumeId ? { resumeId } : {}),
      tools: this.#tools.surface(sessionId),
      signal: this.#ctx.signal,
    });
    const skills = session.resumeId === resumeId ? state?.skills : undefined;
    const entry: AgentEntry = {
      providerId: provider.id,
      model,
      cwd,
      options,
      session,
      resumeId: session.resumeId,
      needsPreamble: session.resumeId !== resumeId || state?.seeded === false,
      notedCompactions: 0,
      ...(skills ? { skills } : {}),
    };
    this.#save(sessionId, entry);
    this.#entries.set(sessionId, entry);
    return entry;
  }

  rememberSkills(sessionId: string, entry: AgentEntry, skills: SkillSummary[]): void {
    entry.skills = skills;
    this.#save(sessionId, entry);
  }

  promptAccepted(sessionId: string, entry: AgentEntry): void {
    if (!entry.needsPreamble && entry.resumeId === entry.session.resumeId) return;
    entry.resumeId = entry.session.resumeId;
    entry.needsPreamble = false;
    this.#save(sessionId, entry);
  }

  #save(sessionId: string, entry: AgentEntry): void {
    this.#ctx.store.sessions.setProviderState(sessionId, entry.providerId, {
      resumeId: entry.resumeId,
      cwd: entry.cwd,
      seeded: !entry.needsPreamble,
      skills: entry.skills,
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
