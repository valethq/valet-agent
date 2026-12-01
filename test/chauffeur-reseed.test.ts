import { expect, test } from "bun:test";
import type { Store } from "@valethq/sdk";
import { historyNote } from "../src/history";

function entry(seq: number, role: string, data: unknown[], runId?: string, filtered?: boolean) {
  return {
    message: {
      id: String(seq),
      seq,
      role,
      runId,
      origin: { platform: "system" },
      meta: { chauffeurContextFiltered: filtered },
    },
    parts: data.map((data) => ({ data })),
  };
}

const line = (text: string) => ({ type: "text", text });
function note(entries: ReturnType<typeof entry>[], beforeSeq: number, parents: Record<string, string> = {}) {
  const store = {
    messages: { list: () => entries },
    runs: { get: (id: string) => ({ triggerMessageId: parents[id] }) },
    partTypes: { get: () => undefined },
  } as unknown as Store;
  const content = historyNote(store, "garage", beforeSeq);
  return content?.type === "text" ? content.text : "";
}

test("harness reseed restores preceding replies even if they were recorded after the queued trigger", () => {
  const entries = [
    entry(1, "user", [line("first request")]),
    entry(2, "user", [line("current request")]),
    entry(3, "user", [line("later request")]),
    entry(4, "assistant", [line("first result")], "a"),
    entry(5, "assistant", [line("current draft")], "b"),
    entry(6, "assistant", [line("later result")], "c"),
  ];
  const text = note(entries, 2, { a: "1", b: "2", c: "3" });
  expect(text).toContain("User: first request\n\nAssistant: first result");
  expect(text).not.toMatch(/current request|current draft|later request|later result/);
});

test("reseed uses a filtered summary or rebuilds without old turn instructions and notebook calls", () => {
  const entries = [
    entry(1, "user", [
      line("preserved operator text"),
      ...["role", "notebook", "working-context"].map((kind) => ({
        type: "custom",
        kind: `valet-chauffeur/${kind}@1`,
        text: "stale prompt",
      })),
      { type: "custom", kind: "other/receipt@1", text: "preserved receipt" },
    ]),
    entry(2, "assistant", [
      {
        type: "tool-call",
        name: "mcp__valet__garage_notebook",
        input: "private input",
        output: "private output",
      },
      { type: "tool-call", name: "other", title: "garage_notebook", output: "private file" },
    ]),
    entry(3, "system", [
      { type: "compaction", by: "valet", status: "completed", coversThroughSeq: 2, summary: "stale summary" },
    ]),
  ];
  const rebuilt = note(entries, 6);
  expect(rebuilt).toContain("preserved operator text");
  expect(rebuilt).toContain("preserved receipt");
  expect(rebuilt).not.toMatch(/private|stale/);
  const filtered = {
    type: "compaction",
    by: "valet",
    status: "completed",
    coversThroughSeq: 3,
    summary: "clean summary",
  };
  expect(note([...entries, entry(4, "system", [filtered], undefined, true)], 6)).toContain("clean summary");
  expect(note([...entries, entry(4, "user", [filtered], undefined, true)], 6)).not.toContain("clean summary");
});
