import {
  type AclContext,
  type Caller,
  can,
  type Decision,
  type Session,
  sessionResource,
  type Store,
} from "@valethq/sdk";

function childrenOf(store: Store, session: Session): Session[] {
  return store.sessions
    .list({ projectId: session.projectId })
    .filter((s) => s.parentSessionId === session.id)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function descendants(store: Store, session: Session): Session[] {
  return childrenOf(store, session).flatMap((child) => [child, ...descendants(store, child)]);
}

/**
 * The first `core:session.write` denial over the move: the source, each descendant (a session grant on the
 * parent does not cover a child) and the destination project. Both entry points check it before moving.
 */
export function moveDenied(
  ctx: AclContext,
  caller: Caller,
  store: Store,
  source: Session,
  projectId: string,
): Extract<Decision, { allow: false }> | undefined {
  for (const s of [source, ...descendants(store, source)]) {
    const d = can(ctx, caller, "core:session.write", sessionResource(ctx, s.id));
    if (!d.allow) return d;
  }
  const d = can(ctx, caller, "core:session.write", { id: `project:${projectId}` });
  return d.allow ? undefined : d;
}

/** Moves a session and its subagent children to another project while preserving every session id. */
export async function moveSession(
  store: Store,
  sessionId: string,
  projectId: string,
  busy: (session: Session) => boolean,
): Promise<Session> {
  const source = store.sessions.get(sessionId);
  if (!source) throw new Error("unknown session");
  if (!store.projects.get(projectId)) throw new Error("unknown project");
  if (source.projectId === projectId) throw new Error("the session is already in that project");
  const tree = descendants(store, source);
  if ([source, ...tree].some((s) => s.status === "running" || busy(s)))
    throw new Error("a turn is running; move once it finishes");
  const moved = await store.sessions.move(sessionId, projectId);
  if ("cancelled" in moved) throw new Error(`move refused: ${moved.cancelReason ?? "cancelled"}`);
  return moved;
}
