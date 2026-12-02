import { expect, test } from "bun:test";
import type { AgentEvent, AgentInteractionResponse, PartData, Store } from "@valethq/sdk";
import { Interactions } from "../src/interactions";
import { PartStream } from "../src/parts";
import type { RunCtx } from "../src/run-types";

test("persisted interaction accepts one valid response from its own session, and expires on cancellation", async () => {
  const stored: PartData[] = [];
  const replies: AgentInteractionResponse[] = [];
  let cancelled = 0;
  const registry = new Interactions();
  const subject = { actor: { principalId: "principal-a", role: "owner" as const } };
  const store = {
    messages: {
      openPart: (_id: string, data: PartData) => ({
        close: () => stored.push(data),
      }),
    },
  } as unknown as Store;
  const run = {
    sessionId: "session-a",
    runId: "run-a",
    signal: new AbortController().signal,
    parts: new PartStream(store, async () => "response"),
  } as RunCtx;
  const event: Extract<AgentEvent, { type: "interaction" }> = {
    type: "interaction",
    request: { kind: "input", title: "Choose a runner", inputSchema: { type: "object" } },
    respond: (response) => {
      expect(stored.at(-1)?.type).toBe("interaction-response");
      replies.push(response);
    },
    validateResponse: (response) => response.type === "values" && response.values.runner === "arm64",
    cancel: () => {
      cancelled++;
    },
  };
  await registry.create(run, event.request, event.respond, event);
  const request = registry.pending("session-a")[0];
  if (!request) throw new Error("missing pending interaction");
  const answer = { type: "values", values: { runner: "arm64" } } as const;
  await expect(registry.respond("session-b", request.id, answer, subject)).rejects.toMatchObject({
    code: "conflict",
  });
  await expect(
    registry.respond(
      "session-a",
      request.id,
      {
        type: "values",
        values: { runner: "wrong" },
      },
      subject,
    ),
  ).rejects.toMatchObject({ code: "bad_request" });
  const accepted = registry.respond("session-a", request.id, answer, subject);
  await expect(registry.respond("session-a", request.id, answer, subject)).rejects.toMatchObject({
    code: "conflict",
  });
  await accepted;
  expect(replies).toEqual([answer]);
  expect(stored[1]).toEqual({
    type: "interaction-response",
    interactionId: request.id,
    response: answer,
    resolvedByPrincipalId: "principal-a",
  });

  await registry.create(run, event.request, event.respond, event);
  const pending = registry.pending("session-a")[0];
  if (!pending) throw new Error("missing pending interaction");
  expect(await registry.expire("session-a", "different-run")).toEqual([]);
  expect(await registry.expire("session-a", "run-a")).toEqual([pending.id]);
  expect(stored.at(-1)).toEqual({ type: "interaction-expired", interactionId: pending.id });
  expect(registry.pending("session-a")).toEqual([]);
  expect(cancelled).toBe(1);
});
