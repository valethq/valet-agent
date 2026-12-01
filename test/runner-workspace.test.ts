import { expect, test } from "bun:test";
import type { AgentProvider, PluginContext, Session } from "@valethq/sdk";
import { AgentSessions } from "../src/agents";
import type { AgentCtx } from "../src/env";
import { sessionProject } from "../src/session-project";
import type { ToolRouter } from "../src/surface";

test("an isolated Runner uses its trusted directory and refuses a harness that ignores it", async () => {
  const session = {
    id: "runner",
    projectId: "project",
    settings: { chauffeurWorktree: true },
  } as unknown as Session;
  const project = { id: "project", settings: { sessionWorkspaces: {} }, workspaceDir: "/project" };
  const requested: string[] = [];
  const ctx = {
    store: { projects: { get: () => project }, sessions: { get: () => session } },
    scopes: {
      get(name: string) {
        requested.push(name);
        return {
          directory: () => (name === "chauffeur-workspace" ? "/worktrees/runner" : "/project/imported"),
        };
      },
    },
  } as unknown as PluginContext;
  expect(sessionProject(ctx, session)?.workspaceDir).toBe("/worktrees/runner");
  expect(sessionProject(ctx, { ...session, settings: {} })?.workspaceDir).toBe("/project/imported");
  expect(requested).toEqual(["chauffeur-workspace", "session-workspace"]);
  let opened = false;
  const provider = {
    label: "Older harness",
    open: () => {
      opened = true;
    },
  } as unknown as AgentProvider;
  const pool = new AgentSessions(ctx as AgentCtx, {} as ToolRouter);
  await expect(pool.acquire(provider, session.id, "/worktrees/runner", "model")).rejects.toThrow(
    "does not support",
  );
  expect(opened).toBe(false);
});
