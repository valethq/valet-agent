import { runOptions } from "./catalog";
import type { ModelContent, ModelInfo, ModelMessage, ModelProvider, ToolDefinition } from "@valethq/sdk";
import { autoCompact } from "./compactions";
import type { Env } from "./env";
import type { ModelRef } from "./model";
import type { Outcome, RunCtx } from "./run-types";
import { presentedOf } from "./present";
import { emitToolCall, listTools } from "./tools";

/** How many times one run may ask the model to redo a call whose arguments were not valid JSON. */
const MAX_ARG_RETRIES = 2;

/** What one run may spend, in USD, before it stops. Unset or 0 leaves it unbounded: a turn may take as many
 * tool steps as it needs, and cancelling the run or the provider's context limit end it. Only a model whose
 * catalog entry carries a price can be bounded this way. */
const runBudget = (env: Env): number => {
  const budget = env.ctx?.config?.maxRunCost;
  return typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? budget : 0;
};

/** USD spent on one usage report, from the model's catalog price per million tokens. */
const spendOf = (info: ModelInfo, usage: UsageReport): number => {
  const cost = info.cost;
  if (cost === undefined) return 0;
  const read = usage.cacheReadTokens ?? 0;
  return (usage.inputTokens * cost.input + usage.outputTokens * cost.output + read * (cost.cacheRead ?? 0)) / 1_000_000;
};

type UsageReport = { inputTokens: number; outputTokens: number; cacheReadTokens?: number };

interface Call {
  callId: string;
  name: string;
  input: unknown;
}

type Piece = { type: "text"; text: string } | { type: "tool"; call: Call };

const toolMessage = (callId: string, content: ModelContent[], isError: boolean): ModelMessage => ({
  role: "tool",
  callId,
  content,
  ...(isError ? { isError } : {}),
});

const assistantContent = (pieces: Piece[]): ModelContent[] =>
  pieces.map((piece) => {
    if (piece.type === "text") return { type: "text", text: piece.text };
    const { call } = piece;
    return { type: "tool-call", callId: call.callId, name: call.name, input: call.input };
  });

// One noisy tool should not consume the rest of a private Chauffeur turn. Only activate
// with the paging-capable plugin. The stored tool part and non-text blocks stay intact.
const LIVE_RESULT_THRESHOLD = 16_384;
const LIVE_HEAD = 6_144;
const LIVE_TAIL = 2_048;

function hasEvidenceReader(defs: Map<string, ToolDefinition>): boolean {
  const properties = defs.get("garage_notebook")?.inputSchema.properties as
    { action?: { enum?: unknown[] } } | undefined;
  const actions = properties?.action?.enum;
  return Array.isArray(actions) && actions.includes("read_tool_output");
}

async function liveToolMessage(rc: RunCtx, call: Call, message: ModelMessage, canPage: boolean): Promise<ModelMessage> {
  if (!rc.chauffeurEvidence || !canPage || call.name === "garage_notebook" || message.role !== "tool") return message;
  const texts = message.content.filter(block => block.type === "text");
  const total = texts.reduce((sum, block) => sum + block.text.length, Math.max(0, texts.length - 1));
  if (total <= LIVE_RESULT_THRESHOLD) return message;
  // Wait for the terminal tool part before offering a reference to the next inference.
  const id = await rc.parts.finish();
  const messageSeq = rc.chauffeurEvidence.messageSeq;
  if (!id || messageSeq === undefined) return message;
  const args = { action: "read_tool_output", messageSeq, callId: call.callId, offset: LIVE_HEAD };
  const marker = `\n[Valet omitted ${total - LIVE_HEAD - LIVE_TAIL} of ${total} text characters. To read the omitted text, call garage_notebook with ${JSON.stringify(args)}.]\n`;
  const content: ModelContent[] = [];
  let offset = 0;
  let marked = false;
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    const end = offset + block.text.length;
    const head = block.text.slice(0, Math.max(0, LIVE_HEAD - offset));
    const tail = block.text.slice(Math.max(0, total - LIVE_TAIL - offset));
    const insert = !marked && end >= LIVE_HEAD;
    const text = head + (insert ? marker : "") + tail;
    if (text) content.push({ type: "text", text });
    if (insert) marked = true;
    offset = end + 1; // The evidence reader joins adjacent text blocks with a newline.
  }
  return { ...message, content };
}

async function callTool(
  env: Env,
  rc: RunCtx,
  defs: Map<string, ToolDefinition>,
  call: Call,
): Promise<ModelMessage> {
  const fail = (status: "error" | "denied", text: string): ModelMessage => {
    rc.parts.end(call.callId, status, { output: text });
    return toolMessage(call.callId, [{ type: "text", text }], true);
  };
  const def = defs.get(call.name);
  if (!def) return fail("error", `unknown tool "${call.name}"`);
  const gate = await emitToolCall(env.ctx, rc, call);
  if (gate.cancelled)
    return fail("denied", `Denied: ${gate.denied?.reason ?? gate.cancelReason ?? "denied"}`);
  const original = call.input;
  call.input = gate.payload.input;
  rc.parts.update(call.callId, {
    status: "running",
    ...(gate.payload.input !== original ? { input: gate.payload.input } : {}),
  });
  const signal = def.timeoutMs ? AbortSignal.any([rc.signal, AbortSignal.timeout(def.timeoutMs)]) : rc.signal;
  try {
    const result = await def.invoke(gate.payload.input, {
      sessionId: rc.sessionId,
      runId: rc.runId,
      callId: call.callId,
      role: rc.role,
      caller: rc.caller,
      cwd: rc.cwd,
      signal,
      progress: ({ outputDelta }) => rc.parts.update(call.callId, { outputDelta }),
    });
    const output = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    rc.parts.end(call.callId, result.isError ? "error" : "done", { output, result });
    rc.parts.files(presentedOf(result));
    return toolMessage(call.callId, result.content, result.isError === true);
  } catch (error) {
    return fail("error", error instanceof Error ? error.message : String(error));
  }
}

export async function runModel(
  env: Env,
  provider: ModelProvider,
  cand: ModelRef,
  rc: RunCtx,
  info: ModelInfo,
): Promise<Outcome> {
  const built = await env.ctx.scopes
    .get("context")
    .build({ sessionId: rc.sessionId, runId: rc.runId, model: info, role: rc.role });
  const defs = await listTools(
    env.ctx,
    { sessionId: rc.sessionId, projectId: rc.projectId, role: rc.role, caller: rc.caller },
    env.ownTools(),
  );
  const tools = [...defs.values()].map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  const messages = [...built.messages];
  const canPage = !!rc.chauffeurEvidence && hasEvidenceReader(defs);
  const meta = { sessionId: rc.sessionId, runId: rc.runId };
  let inputTokens = 0;
  let outputTokens = 0;
  let contextTokens = 0;

  const budget = runBudget(env);
  let retries = 0;
  let spent = 0;
  for (;;) {
    if (rc.signal.aborted) return { status: "cancelled" };
    const calls: Call[] = [];
    const pieces: Piece[] = [];
    let text = "";
    const flushText = (): void => {
      if (text === "") return;
      pieces.push({ type: "text", text });
      text = "";
    };
    let finish: { reason: string; error?: string } | undefined;
    const req = { model: cand.model, ...runOptions(cand, info), system: built.system, messages, tools, meta };
    for await (const chunk of provider.stream(req, rc.signal)) {
      if (rc.signal.aborted) return { status: "cancelled" };
      switch (chunk.type) {
        case "text-delta":
          text += chunk.text;
          rc.parts.text("text", chunk.text);
          break;
        case "reasoning-delta":
          rc.parts.text("reasoning", chunk.text);
          break;
        case "tool-call": {
          flushText();
          const call: Call = { callId: chunk.callId, name: chunk.name, input: chunk.input };
          calls.push(call);
          pieces.push({ type: "tool", call });
          rc.parts.start({ ...chunk, status: "pending" });
          break;
        }
        case "usage":
          inputTokens += chunk.inputTokens;
          outputTokens += chunk.outputTokens;
          contextTokens = chunk.inputTokens + (chunk.cacheReadTokens ?? 0);
          spent += spendOf(info, chunk);
          rc.usage({ inputTokens, outputTokens, contextTokens });
          break;
        case "finish":
          finish = chunk;
          break;
      }
    }
    flushText();
    if (budget > 0 && spent > budget)
      return {
        status: "error",
        error: `run cost passed the $${budget.toFixed(2)} budget (spent $${spent.toFixed(2)})`,
      };
    if (rc.signal.aborted || finish?.reason === "cancelled") return { status: "cancelled" };
    if (finish?.reason !== "stop" && finish?.reason !== "tool-calls" && finish?.reason !== "length") {
      // A malformed tool-argument payload is the model's mistake, not the run's end: tell it what went wrong
      // and let it try again, so one bad call cannot throw away the work already done in this turn.
      const failure = finish?.error ?? "stream ended without a finish chunk";
      if (finish?.reason === "error" && failure.startsWith("invalid tool input JSON") && retries < MAX_ARG_RETRIES) {
        retries++;
        messages.push({
          role: "user",
          content: [{
            type: "text",
            text: `${failure}. The arguments were not valid JSON, so nothing ran. Retry that call with simpler` +
              ` arguments: put long file contents in a small number of shorter writes instead of one huge string,` +
              ` and keep quotes and backslashes escaped.`,
          }],
        });
        continue;
      }
      return { status: "error", error: failure };
    }
    if (calls.length === 0) {
      await autoCompact(env, provider, cand, info, rc, contextTokens);
      if (rc.signal.aborted) return { status: "cancelled" };
      return { status: "stop" };
    }
    const toolMessages: ModelMessage[] = [];
    for (const call of calls) {
      if (rc.signal.aborted) return { status: "cancelled" };
      const result = await callTool(env, rc, defs, call);
      toolMessages.push(await liveToolMessage(rc, call, result, canPage));
    }
    messages.push({ role: "assistant", content: assistantContent(pieces) }, ...toolMessages);
  }
}
