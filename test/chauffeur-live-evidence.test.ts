import { expect, test } from "bun:test";
import type { ModelContent, ModelInfo, ModelMessage, ModelProvider, PartData, Store } from "@valethq/sdk";
import type { Env } from "../src/env";
import { runModel } from "../src/model-run";
import { PartStream } from "../src/parts";
import type { RunCtx } from "../src/run-types";

const original: ModelContent[] = [
  { type: "text", text: "head " + "h".repeat(9000) },
  { type: "image", blobId: "image", mime: "image/png" },
  { type: "text", text: "SECRET MIDDLE" + "t".repeat(9000) + " tail" },
];

async function request(privateRoot: boolean, canPage: boolean, callName = "logs") {
  let stored: PartData | undefined;
  const store = {
    messages: {
      openPart: () => ({
        append() {},
        replace() {},
        close(_status: string, data: PartData) {
          stored = data;
        },
      }),
    },
  } as unknown as Store;
  const evidence: RunCtx["chauffeurEvidence"] = privateRoot ? {} : undefined;
  const parts = new PartStream(store, async () => {
    if (evidence) evidence.messageSeq = 42;
    return "assistant-message";
  });
  const output = { content: original, isError: true };
  const defs = ["logs", "garage_notebook"].map((name) => ({
    name,
    description: name,
    inputSchema: { properties: { action: { enum: canPage ? ["read_tool_output"] : ["list"] } } },
    invoke: async () => output,
  }));
  const env = {
    ctx: {
      scopes: {
        get: () => ({ build: () => ({ system: "", messages: [] }), shouldCompact: () => false }),
        all: () => [{ impl: { list: () => defs } }],
      },
      events: { emit: (_event: string, payload: unknown) => ({ payload }) },
    },
    ownTools: () => [],
  } as unknown as Env;
  const rc = {
    sessionId: "s",
    runId: "r",
    projectId: "p",
    role: "owner",
    caller: { plugin: "valet-agent" },
    signal: new AbortController().signal,
    parts,
    chauffeurEvidence: evidence,
    usage() {},
  } as unknown as RunCtx;
  let response: ModelMessage | undefined;
  const provider: Pick<ModelProvider, "stream"> = {
    async *stream(req) {
      if (!req.messages.length) {
        yield { type: "tool-call", name: callName, callId: "call-1", input: {} };
        yield { type: "finish", reason: "tool-calls" };
      } else {
        response = req.messages.at(-1);
        yield { type: "finish", reason: "stop" };
      }
    },
  };
  const info = { id: "m", name: "m", input: ["text"], contextWindow: 32000, reasoning: false } as ModelInfo;
  expect(await runModel(env, provider as ModelProvider, { provider: "api", model: "m" }, rc, info)).toEqual({
    status: "stop",
  });
  await parts.finish();
  return { stored, response };
}

test("private model loop retains complete tool evidence, error status, image and a same-run paging pointer", async () => {
  const { stored, response } = await request(true, true);
  expect(stored).toMatchObject({ type: "tool-call", status: "error", result: { content: original } });
  expect(response).toMatchObject({ role: "tool", callId: "call-1", isError: true });
  const blocks = response!.content;
  expect(blocks[1]).toEqual(original[1]);
  const head = blocks[0]!.type === "text" && blocks[0]!.text;
  const tail = blocks[2]!.type === "text" && blocks[2]!.text;
  expect(head).toContain("head ");
  expect(head).toContain('"action":"read_tool_output","messageSeq":42,"callId":"call-1","offset":6144');
  expect(head && head.length).toBeLessThan(6500);
  expect(tail && tail.length).toBe(2048);
  expect(tail).toEndWith(" tail");
  expect(JSON.stringify(blocks)).not.toContain("SECRET MIDDLE");
});

test("ordinary sessions, older plugins and notebook reads receive their original result", async () => {
  for (const [privateRoot, canPage, name] of [
    [false, true, "logs"],
    [true, false, "logs"],
    [true, true, "garage_notebook"],
  ] as const) {
    const { response } = await request(privateRoot, canPage, name);
    expect(response!.content).toEqual(original);
  }
});
