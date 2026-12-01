import type { AgentProvider, AgentSession, ModelOptions, SkillSummary } from "@valethq/sdk";
import type { AgentCtx } from "./env";
import type { ToolRouter } from "./surface";

export interface AgentEntry {
  providerId: string;
  model: string;
  options: ModelOptions;
  session: AgentSession;
  needsPreamble: boolean;
  notedCompactions: number;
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
    if (this.#ctx.store.sessions.get(sessionId)?.settings?.chauffeurWorktree === true &&
        !("supportsRunnerWorktree" in provider && provider.supportsRunnerWorktree === true)) {
      throw new Error(`The ${provider.label} provider does not support isolated Runner worktrees`);
    }
    let reseed = false;
    const existing = this.#entries.get(sessionId);
    if (existing?.providerId === provider.id) {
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
      | { resumeId?: string; skills?: SkillSummary[] }
      | undefined;
    const resumeId = reseed ? undefined : state?.resumeId;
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
    this.#ctx.store.sessions.setProviderState(sessionId, provider.id, { resumeId: session.resumeId, skills });
    const entry: AgentEntry = {
      providerId: provider.id,
      model,
      options,
      session,
      needsPreamble: session.resumeId !== resumeId,
      notedCompactions: 0,
      ...(skills ? { skills } : {}),
    };
    this.#entries.set(sessionId, entry);
    return entry;
  }

  rememberSkills(sessionId: string, entry: AgentEntry, skills: SkillSummary[]): void {
    entry.skills = skills;
    this.#ctx.store.sessions.setProviderState(sessionId, entry.providerId, {
      resumeId: entry.session.resumeId,
      skills,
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
