import type { ContextManager, ModelContent, PartData, Store } from "@valethq/sdk";
import { isNotification } from "./content";

const MAX_CHARS = 60_000;
const TOOL_OUTPUT_CHARS = 2_000;
const labels = { user: "User", assistant: "Assistant", system: "Notification", tool: "Tool" };
type Entry = ReturnType<Store["messages"]["list"]>[number];
type Handoff = NonNullable<ContextManager["handoff"]>;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

function shortJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return "null";
  }
}

/** Compatibility renderer for context providers without the handoff method. */
function legacyLines(entries: Entry[]): string[] {
  return entries.flatMap(({ message, parts }) => {
    const text = parts
      .flatMap(({ data }) => {
        if (data.type === "text" || data.type === "custom") return [data.text];
        if (data.type !== "tool-call") return [];
        const result = data.result?.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        const status = data.status && data.status !== "done" ? ` (${data.status})` : "";
        return [
          `[tool ${data.name} ${shortJson(data.input)}${status}: ${clip(result || data.output || "", TOOL_OUTPUT_CHARS)}]`,
        ];
      })
      .join("\n")
      .trim();
    return text ? [`${labels[message.role]}: ${text}`] : [];
  });
}

function latestSummary(
  entries: Entry[],
  through: number,
): Extract<PartData, { type: "compaction" }> | undefined {
  let summary: Extract<PartData, { type: "compaction" }> | undefined;
  for (const { parts } of entries) {
    for (const { data } of parts) {
      if (
        data.type === "compaction" &&
        data.by === "valet" &&
        data.status === "completed" &&
        data.coversThroughSeq > through &&
        data.summary?.trim()
      )
        summary = data;
    }
  }
  return summary;
}

function tail(lines: string[]): string {
  let i = lines.length;
  let size = 0;
  while (i > 0) {
    const line = lines[i - 1] as string;
    if (size + line.length > MAX_CHARS) break;
    i -= 1;
    size += line.length + 2;
  }
  if (i === 0) return lines.join("\n\n");
  if (i === lines.length) {
    const line = lines[i - 1] ?? "";
    // Keep a long prose message's tail, while dropping an oversized message containing tool records whole.
    return line.includes("[tool ") ? "[earlier turns cut]" : `[earlier turns cut]\n${line.slice(-MAX_CHARS)}`;
  }
  return `[earlier turns cut]\n${lines.slice(i).join("\n\n")}`;
}

/** New harnesses get the stored history. Resumed harnesses get the messages beyond their own checkpoint. */
export async function historyNote(
  store: Store,
  sessionId: string,
  triggerSeq: number,
  checkpoint?: number,
  handoff?: Handoff,
  runId?: string,
): Promise<ModelContent | undefined> {
  const entries = store.messages.list(sessionId);
  const through = checkpoint ?? 0;
  const summary = latestSummary(
    entries.filter(({ message }) => message.seq < triggerSeq),
    through,
  );
  const cut = summary?.coversThroughSeq ?? through;
  const preceding = entries.filter(
    ({ message }) =>
      message.status !== "streaming" &&
      !(message.status === "interrupted" && (message.role === "user" || message.role === "system")) &&
      (runId === undefined || message.runId !== runId) &&
      message.seq !== triggerSeq,
  );
  const replies = preceding.filter(({ message }) => message.seq > cut && message.role === "assistant");
  // Queued inputs can have a lower sequence than the previous run's reply. Link that reply to its input by run id.
  const triggers = new Set(
    replies.flatMap(({ message }) => {
      const trigger = message.runId ? store.runs.get(message.runId)?.triggerMessageId : undefined;
      return trigger ? [trigger] : [];
    }),
  );
  const selected = preceding.filter(({ message, parts }) => {
    if (message.role === "user" || isNotification(store, message, parts)) {
      return (
        triggers.has(message.id) ||
        (checkpoint === undefined && message.seq > cut && message.seq < triggerSeq)
      );
    }
    return message.seq > cut && (message.role === "assistant" || message.role === "tool");
  });
  if (selected.length === 0 && !summary) return undefined;
  const lines = handoff ? await handoff({ entries: selected }) : legacyLines(selected);
  if (lines.length === 0 && !summary) return undefined;
  const intro =
    checkpoint === undefined
      ? "you are joining a chat that already has turns (it was forked, moved or reseeded), so your context starts empty."
      : "your native session is resuming. These turns happened since it last participated.";
  const head = summary ? `Summary of earlier turns:\n${summary.summary}\n\n` : "";
  return {
    type: "text",
    text: `[valet: ${intro} ${head}Transcript before this message:\n${tail(lines)}\n(end of transcript)]`,
  };
}
