import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

export interface MessageSize {
  role: string;
  chars: number;
}

export interface ProviderCall {
  assistantTimestamp: number;
  status: number | null;
  durationMs: number | null;
  firstByteMs: number | null;
  requestChars: number;
  requestPreview: string;
  responseChars: number;
  responsePreview: string;
  headers: Record<string, string>;
  model: string;
  params: Record<string, unknown>;
  systemChars: number;
  toolNames: string[];
  toolsChars: number;
  messages: MessageSize[];
  streamEvents: number;
}

const PREVIEW = { request: 40000, response: 20000 };

/**
 * Le logger écrit dans <dossier agent>/provider-log. Le dossier agent est le parent du dossier de sessions
 * qui contient ce fichier, quelle que soit la profondeur du fichier dans l'arborescence.
 */
export function providerLogFile(sessionFile: string, sessionId: string, configured: string, sessionRoots: string[]): string {
  if (configured.trim()) return path.join(configured.trim(), `${sessionId}.jsonl`);
  const root = sessionRoots.find((r) => sessionFile.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
  const agent = root ? path.dirname(path.resolve(root)) : path.dirname(path.dirname(path.dirname(sessionFile)));
  return path.join(agent, "provider-log", `${sessionId}.jsonl`);
}

function size(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function analyse(request: Record<string, unknown>) {
  const rawMessages = (request.messages ?? request.input ?? request.contents ?? []) as unknown;
  const list = Array.isArray(rawMessages) ? (rawMessages as Record<string, unknown>[]) : [];
  let systemChars = size(request.system) + size(request.instructions) + size(request.systemInstruction);
  const messages: MessageSize[] = [];
  for (const m of list) {
    const role = String(m?.role ?? m?.type ?? "?");
    if (role === "system" || role === "developer") systemChars += size(m.content);
    else messages.push({ role, chars: size(m) });
  }
  const tools = Array.isArray(request.tools) ? (request.tools as Record<string, unknown>[]) : [];
  const toolNames = tools.map((t) => {
    const fn = t.function as Record<string, unknown> | undefined;
    return String(fn?.name ?? t.name ?? "?");
  });
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (["messages", "input", "contents", "tools", "system", "instructions", "systemInstruction"].includes(key)) continue;
    params[key] = value;
  }
  return {
    model: String(request.model ?? ""),
    params,
    systemChars,
    toolNames,
    toolsChars: size(request.tools),
    messages,
  };
}

function toCall(record: Record<string, unknown>): ProviderCall {
  const request = (record.request ?? {}) as Record<string, unknown>;
  const response = record.response;
  const requestText = pretty(request);
  const responseText = pretty(response);
  const startedAt = typeof record.startedAt === "number" ? record.startedAt : null;
  const endedAt = typeof record.endedAt === "number" ? record.endedAt : null;
  const firstByteAt = typeof record.firstByteAt === "number" ? record.firstByteAt : null;
  return {
    assistantTimestamp: Number(record.assistantTimestamp),
    status: typeof record.status === "number" ? record.status : null,
    durationMs: startedAt && endedAt ? endedAt - startedAt : null,
    firstByteMs: startedAt && firstByteAt ? firstByteAt - startedAt : null,
    requestChars: size(request),
    requestPreview: requestText.slice(0, PREVIEW.request),
    responseChars: size(response),
    responsePreview: responseText.slice(0, PREVIEW.response),
    headers: (record.headers ?? {}) as Record<string, string>,
    streamEvents: Array.isArray(record.stream) ? record.stream.length : 0,
    ...analyse(request),
  };
}

async function scan(file: string, timestamps: number[], onMatch: (record: Record<string, unknown>) => boolean | void): Promise<boolean> {
  try {
    await fs.promises.access(file, fs.constants.R_OK);
  } catch {
    return false;
  }
  const needles = timestamps.map((ts) => `"assistantTimestamp":${ts}`);
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!needles.some((n) => line.includes(n))) continue;
      try {
        if (onMatch(JSON.parse(line)) === true) break;
      } catch {}
    }
  } catch {
    // Log supprimé ou tourné pendant la lecture : on garde ce qui a été trouvé.
  } finally {
    lines.close();
    stream.destroy();
  }
  return true;
}

export async function readProviderCalls(file: string, timestamps: number[]): Promise<{ exists: boolean; calls: ProviderCall[] }> {
  const calls: ProviderCall[] = [];
  const exists = await scan(file, timestamps, (record) => {
    calls.push(toCall(record));
  });
  return { exists, calls };
}

export async function readRaw(file: string, timestamp: number, part: "request" | "response"): Promise<string | null> {
  let found: string | null = null;
  await scan(file, [timestamp], (record) => {
    found = pretty(record[part]);
    return true;
  });
  return found;
}
