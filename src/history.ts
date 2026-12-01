import type { ModelContent, PartData, Store } from "@valethq/sdk";
import { isNotification } from "./content";

const MAX_CHARS = 60_000;
const TOOL_OUTPUT_CHARS = 2_000;
const label: Record<string, string> = { user: "User", assistant: "Assistant" };
const turnKinds = new Set([
  "valet-chauffeur/role@1",
  "valet-chauffeur/notebook@1",
  "valet-chauffeur/working-context@1",
]);
const notebookTool = /(?:^|__|[^\w])garage_notebook(?:$|[^\w])/;

function turnScoped(data: PartData): boolean {
  if (data.type === "custom") return turnKinds.has(data.kind);
  return data.type === "tool-call" && (notebookTool.test(data.name) || notebookTool.test(data.title ?? ""));
}

// An earlier run can complete after the operator already submitted the current queued turn.
function previousTurns(store: Store, sessionId: string, beforeSeq: number) {
  const entries = store.messages.list(sessionId);
  const requests = new Set(
    entries.filter(({ message }) => message.seq < beforeSeq).map(({ message }) => message.id),
  );
  const replies = new Map<string, typeof entries>();
  const timeline: typeof entries = [];
  for (const entry of entries) {
    const { message } = entry;
    if (message.role === "assistant" && message.runId) {
      const parent = store.runs.get(message.runId)?.triggerMessageId;
      if (parent && requests.has(parent)) {
        const group = replies.get(parent) ?? [];
        group.push(entry);
        replies.set(parent, group);
        continue;
      }
    }
    if (message.seq < beforeSeq) timeline.push(entry);
  }
  return timeline.flatMap((entry) => [entry, ...(replies.get(entry.message.id) ?? [])]);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

const shortJson = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return "null";
  }
};

// spec-gap: the reseed transcript has no defined shape for a tool-only turn.
const toolLine = (data: Extract<PartData, { type: "tool-call" }>): string =>
  `[tool ${data.name} ${shortJson(data.input)}: ${clip(data.output ?? "", TOOL_OUTPUT_CHARS)}]`;

/**
 * The chat before `beforeSeq` as one text block, for a harness session that starts fresh in a chat that already has
 * turns (a fork, a move, or a reseed). Starts after the latest valet summary. Undefined when there is nothing before.
 */
export function historyNote(store: Store, sessionId: string, beforeSeq: number): ModelContent | undefined {
  const entries = previousTurns(store, sessionId, beforeSeq);
  const firstScoped = entries.reduce(
    (seq, { message, parts }) =>
      parts.some(({ data }) => turnScoped(data)) ? Math.min(seq, message.seq) : seq,
    Infinity,
  );
  let summary: { text: string; through: number } | undefined;
  for (const { message, parts } of entries)
    for (const { data } of parts) {
      if (
        data.type !== "compaction" ||
        data.status !== "completed" ||
        !data.summary ||
        data.coversThroughSeq >= beforeSeq
      )
        continue;
      // A pre-upgrade summary may quote private tool calls or now-superseded standing instructions.
      if (
        data.coversThroughSeq < firstScoped ||
        (data.by === "valet" &&
          message.role === "system" &&
          message.origin?.platform === "system" &&
          message.meta.chauffeurContextFiltered === true)
      )
        summary = { text: data.summary, through: data.coversThroughSeq };
    }
  const lines: string[] = [];
  for (const { message, parts } of entries) {
    if (summary && message.seq <= summary.through) continue;
    if (message.role !== "user" && message.role !== "assistant" && !isNotification(store, message, parts))
      continue;
    const text = parts
      .flatMap(({ data }) => {
        if (turnScoped(data)) return [];
        if (data.type === "text" || data.type === "custom") return [data.text];
        if (data.type === "tool-call") return [toolLine(data)];
        return [];
      })
      .join("\n")
      .trim();
    if (text) lines.push(`${label[message.role] ?? "Notification"}: ${text}`);
  }
  if (lines.length === 0 && !summary) return undefined;
  let transcript = lines.join("\n\n");
  if (transcript.length > MAX_CHARS) transcript = `[earlier turns cut]\n${transcript.slice(-MAX_CHARS)}`;
  const head = summary ? `Summary of earlier turns:\n${summary.text}\n\n` : "";
  return {
    type: "text",
    text: `[valet: you are joining a chat that already has turns (it was forked, moved or reseeded), so your context starts empty. ${head}Transcript before this message:\n${transcript}\n(end of transcript)]`,
  };
}
