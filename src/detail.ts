import * as fs from "node:fs";
import * as readline from "node:readline";

export interface ToolCallDetail {
  id: string;
  name: string;
  args: string;
  argsChars: number;
}

export interface ToolResultDetail {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  text: string;
  chars: number;
  estTokens: number;
}

export interface CallDetail {
  index: number;
  timestamp: number;
  model: string;
  stopReason: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  context: number;
  contextDelta: number;
  afterCompaction: boolean;
  thinking: string;
  thinkingChars: number;
  text: string;
  textChars: number;
  toolCalls: ToolCallDetail[];
  results: ToolResultDetail[];
}

export interface EventDetail {
  afterCall: number;
  kind: "compaction" | "model_change" | "other";
  label: string;
}

export interface PromptDetail {
  text: string;
  timestamp: number;
  project: string;
  calls: CallDetail[];
  events: EventDetail[];
  found: boolean;
}

const LIMITS = { args: 6000, result: 12000, text: 6000, thinking: 4000, prompt: 20000 };

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function cut(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function blocks(content: unknown): Record<string, unknown>[] {
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === "object") as Record<string, unknown>[];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return [];
}

function joinText(content: unknown): string {
  return blocks(content)
    .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function toMillis(value: unknown, fallback: number): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

export async function readPromptDetail(file: string, userEntryId: string): Promise<PromptDetail> {
  const detail: PromptDetail = { text: "", timestamp: 0, project: "", calls: [], events: [], found: false };
  let stream: fs.ReadStream;
  try {
    await fs.promises.access(file, fs.constants.R_OK);
    stream = fs.createReadStream(file, { encoding: "utf8" });
  } catch {
    return detail;
  }
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    await walk(lines, userEntryId, detail);
  } catch {
    // Fichier disparu ou illisible en cours de lecture : on renvoie ce qui a été lu.
  } finally {
    lines.close();
    stream.destroy();
  }
  return detail;
}

async function walk(lines: AsyncIterable<string>, userEntryId: string, detail: PromptDetail): Promise<void> {
  let inside = false;
  let previousContext = 0;
  let compacted = false;
  const pending = new Map<string, CallDetail>();

  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (entry.type === "session" && typeof entry.cwd === "string") {
      detail.project = entry.cwd;
      continue;
    }

    const message = entry.message as Record<string, unknown> | undefined;
    const role = message?.role;

    if (entry.type === "message" && role === "user") {
      if (inside) break;
      if (String(entry.id) === userEntryId) {
        inside = true;
        detail.found = true;
        detail.text = cut(joinText(message?.content), LIMITS.prompt);
        detail.timestamp = toMillis(message?.timestamp, toMillis(entry.timestamp, 0));
      }
      continue;
    }
    if (!inside) continue;

    if (entry.type === "compaction") {
      detail.events.push({
        afterCall: detail.calls.length,
        kind: "compaction",
        label: `La conversation était devenue trop longue (${num(entry.tokensBefore).toLocaleString("fr-FR")} tokens) : Pi l'a remplacée par un résumé. Les appels suivants repartent de ce résumé, d'où la baisse.`,
      });
      previousContext = 0;
      compacted = true;
      continue;
    }
    if (entry.type === "model_change") {
      detail.events.push({
        afterCall: detail.calls.length,
        kind: "model_change",
        label: `Changement de modèle : ${String(entry.modelId ?? "")}`,
      });
      continue;
    }
    if (entry.type !== "message" || !message) continue;

    if (role === "assistant") {
      const usage = (message.usage ?? {}) as Record<string, unknown>;
      const input = num(usage.input);
      const output = num(usage.output);
      const cacheRead = num(usage.cacheRead);
      const cacheWrite = num(usage.cacheWrite);
      const context = input + cacheRead + cacheWrite;
      const content = blocks(message.content);
      const thinking = content.filter((b) => b.type === "thinking").map((b) => String(b.thinking ?? b.text ?? "")).join("\n");
      const text = content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n");
      const toolCalls = content
        .filter((b) => b.type === "toolCall" || b.type === "tool_use")
        .map((b) => {
          const args = stringify(b.arguments ?? b.input ?? b.args ?? {});
          return { id: String(b.id ?? ""), name: String(b.name ?? "?"), args: cut(args, LIMITS.args), argsChars: args.length };
        });
      const call: CallDetail = {
        index: detail.calls.length + 1,
        timestamp: toMillis(message.timestamp, toMillis(entry.timestamp, 0)),
        model: String(message.model ?? ""),
        stopReason: String(message.stopReason ?? ""),
        input,
        output,
        cacheRead,
        cacheWrite,
        total: num(usage.totalTokens) || input + output + cacheRead + cacheWrite,
        context,
        contextDelta: context - previousContext,
        afterCompaction: compacted,
        thinking: cut(thinking, LIMITS.thinking),
        thinkingChars: thinking.length,
        text: cut(text, LIMITS.text),
        textChars: text.length,
        toolCalls,
        results: [],
      };
      previousContext = context;
      compacted = false;
      detail.calls.push(call);
      for (const tc of toolCalls) pending.set(tc.id, call);
      continue;
    }

    if (role === "toolResult") {
      const text = joinText(message.content);
      const toolCallId = String(message.toolCallId ?? "");
      const owner = pending.get(toolCallId) ?? detail.calls[detail.calls.length - 1];
      if (!owner) continue;
      owner.results.push({
        toolCallId,
        toolName: String(message.toolName ?? ""),
        isError: message.isError === true,
        text: cut(text, LIMITS.result),
        chars: text.length,
        estTokens: Math.round(text.length / 4),
      });
    }
  }
}
