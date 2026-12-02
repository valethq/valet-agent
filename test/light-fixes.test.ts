import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "@valethq/sdk";
import { copyMessages } from "../src/copy";
import { presentedOf, presentTool } from "../src/present";
import type { AgentCtx } from "../src/env";
import { aclParts, callerOf, principals } from "./acl";
import type { Role, ToolCall } from "@valethq/sdk";

const tmp = () => mkdtempSync(join(tmpdir(), "valet-light-"));

function presentHarness(config: Record<string, unknown> = {}) {
  const ctx = {
    ...aclParts,
    config,
    store: {
      principals,
      sessions: { get: () => undefined },
      blobs: {
        put: async (_b: Blob) => ({ id: "blb_1" }),
      },
    },
  } as unknown as AgentCtx;
  const tool = presentTool(ctx);
  return (cwd: string, path: string, role: Role = "owner") =>
    tool.invoke({ path }, { cwd, role, sessionId: "ses_1", caller: callerOf(role) } as ToolCall);
}

describe("light fixes", () => {
  test("A1: a workspace file named ..notes.txt is not treated as outside", async () => {
    const ws = tmp();
    writeFileSync(join(ws, "..notes.txt"), "note");
    const res = await presentHarness()(ws, "..notes.txt");
    expect(res.isError).toBeUndefined();
    expect(presentedOf(res)).toHaveLength(1);
  });

  test("A2: relative presentRoots entries are ignored", async () => {
    const ws = tmp();
    const other = tmp();
    writeFileSync(join(other, "secret.txt"), "s");
    const invoke = presentHarness({ presentRoots: ["."] });
    expect((await invoke(ws, join(other, "secret.txt"))).isError).toBe(true);
    writeFileSync(join(ws, "ok.txt"), "ok");
    expect(presentedOf(await invoke(ws, "ok.txt"))).toHaveLength(1);
  });

  test("copies history through the Core primitive without recreating input", async () => {
    const copies: unknown[] = [];
    const store = {
      messages: {
        copy: async (input: unknown) => {
          copies.push(input);
          return { copied: 1 };
        },
      },
    } as unknown as Store;
    expect(await copyMessages(store, "src", "dst", 1)).toBe(1);
    expect(copies).toEqual([{ fromSessionId: "src", toSessionId: "dst", throughSeq: 1 }]);
  });
});
