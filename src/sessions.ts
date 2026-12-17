import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface PromptStat {
  id: string;
  entryId: string;
  sessionId: string;
  sessionFile: string;
  project: string;
  text: string;
  timestamp: number;
  model: string;
  calls: number;
  toolCalls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  /** Plus gros résultat d'outil du prompt, en tokens estimés (caractères / 4). */
  maxResultTokens: number;
  maxResultTool: string;
  /** Nombre d'appels au modèle faits avant ce résultat : les suivants l'ont relu. */
  maxResultCall: number;
  compactions: number;
  /** Réponses coupées par la limite de sortie (stopReason "length"). */
  truncated: number;
  toolErrors: number;
}

interface FileState {
  offset: number;
  remainder: Buffer;
  sessionId: string;
  project: string;
  current: PromptStat | null;
  prompts: PromptStat[];
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && typeof block === "object" && (block as { type?: string }).type === "text")
      .map((block) => String((block as { text?: unknown }).text ?? ""))
      .join(" ");
  }
  return "";
}

function countToolCalls(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((block) => {
    const type = block && typeof block === "object" ? (block as { type?: string }).type : undefined;
    return type === "toolCall" || type === "tool_use";
  }).length;
}

function toMillis(value: unknown, fallback: number): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function projectName(cwd: string): string {
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function candidateSessionDirs(configured: string): string[] {
  if (configured.trim()) return [configured.trim()];
  const dirs = [path.join(os.homedir(), ".pi", "agent", "sessions")];
  if (process.platform === "win32") {
    for (const root of ["\\\\wsl.localhost", "\\\\wsl$"]) {
      try {
        for (const distro of fs.readdirSync(root)) {
          const home = path.join(root, distro, "home");
          try {
            for (const user of fs.readdirSync(home)) {
              dirs.push(path.join(home, user, ".pi", "agent", "sessions"));
            }
          } catch {}
          dirs.push(path.join(root, distro, "root", ".pi", "agent", "sessions"));
        }
      } catch {}
    }
  }
  return dirs;
}

const CHUNK = 4 * 1024 * 1024;
const NEWLINE = 0x0a;

export class SessionStore {
  private files = new Map<string, FileState>();
  private generation = 0;

  constructor(private dirs: string[]) {}

  get existingDirs(): string[] {
    return this.dirs.filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  }

  reset(dirs: string[]): void {
    this.dirs = dirs;
    this.files.clear();
    this.generation += 1;
  }

  /** Vrai si le fichier fait partie des sessions lues : sert à refuser les chemins arbitraires venant du webview. */
  isKnownFile(file: string): boolean {
    if (this.files.has(file)) return true;
    const resolved = path.resolve(file);
    return (
      resolved.endsWith(".jsonl") &&
      this.existingDirs.some((dir) => {
        const rel = path.relative(path.resolve(dir), resolved);
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      })
    );
  }

  async refresh(): Promise<boolean> {
    const generation = this.generation;
    let changed = false;
    const seen = new Set<string>();
    for (const dir of this.existingDirs) {
      for (const file of await this.listJsonl(dir)) {
        seen.add(file);
        if (await this.readFile(file, generation)) changed = true;
        if (generation !== this.generation) return true;
      }
    }
    for (const file of [...this.files.keys()]) {
      if (!seen.has(file)) {
        this.files.delete(file);
        changed = true;
      }
    }
    return changed;
  }

  prompts(): PromptStat[] {
    const all: PromptStat[] = [];
    for (const state of this.files.values()) {
      all.push(...state.prompts);
      if (state.current) all.push(state.current);
    }
    return all.sort((a, b) => a.timestamp - b.timestamp);
  }

  private async listJsonl(dir: string): Promise<string[]> {
    const result: string[] = [];
    const walk = async (current: string, depth: number) => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) result.push(full);
      }
    };
    await walk(dir, 0);
    return result;
  }

  private async readFile(file: string, generation: number): Promise<boolean> {
    let size: number;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      return false;
    }
    if (generation !== this.generation) return false;
    let state = this.files.get(file);
    if (state && size < state.offset) {
      this.files.delete(file);
      state = undefined;
    }
    if (!state) {
      state = {
        offset: 0,
        remainder: Buffer.alloc(0),
        sessionId: path.basename(file, ".jsonl"),
        project: path.basename(path.dirname(file)),
        current: null,
        prompts: [],
      };
      this.files.set(file, state);
    }
    if (size === state.offset) return false;

    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(file, "r");
    } catch {
      return false;
    }
    try {
      while (state.offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK, size - state.offset));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset);
        if (bytesRead === 0) break;
        if (generation !== this.generation) return false;
        state.offset += bytesRead;
        this.consume(file, state, buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
    return true;
  }

  /** Découpe en lignes au niveau des octets : un caractère UTF-8 coupé entre deux lectures reste intact dans le reste. */
  private consume(file: string, state: FileState, bytes: Buffer): void {
    const data = state.remainder.length ? Buffer.concat([state.remainder, bytes]) : bytes;
    let start = 0;
    let end: number;
    while ((end = data.indexOf(NEWLINE, start)) !== -1) {
      const line = data.toString("utf8", start, end);
      if (line.trim()) this.handleLine(file, state, line);
      start = end + 1;
    }
    state.remainder = Buffer.from(data.subarray(start));
  }

  private handleLine(file: string, state: FileState, line: string): void {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }

    if (entry.type === "session") {
      if (typeof entry.id === "string") state.sessionId = entry.id;
      if (typeof entry.cwd === "string") state.project = projectName(entry.cwd);
      return;
    }
    if (entry.type === "compaction") {
      if (state.current) state.current.compactions += 1;
      return;
    }
    if (entry.type !== "message") return;

    const message = entry.message as Record<string, unknown> | undefined;
    if (!message) return;
    const timestamp = toMillis(message.timestamp, toMillis(entry.timestamp, Date.now()));

    if (message.role === "user") {
      if (state.current) state.prompts.push(state.current);
      state.current = {
        id: `${state.sessionId}:${String(entry.id ?? state.prompts.length)}`,
        entryId: String(entry.id ?? ""),
        sessionId: state.sessionId,
        sessionFile: file,
        project: state.project,
        text: textOf(message.content).replace(/\s+/g, " ").trim().slice(0, 200),
        timestamp,
        model: "",
        calls: 0,
        toolCalls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        cost: 0,
        maxResultTokens: 0,
        maxResultTool: "",
        maxResultCall: 0,
        compactions: 0,
        truncated: 0,
        toolErrors: 0,
      };
      return;
    }

    if (message.role === "toolResult" && state.current) {
      const prompt = state.current;
      const tokens = Math.round(textOf(message.content).length / 4);
      if (message.isError === true) prompt.toolErrors += 1;
      if (tokens > prompt.maxResultTokens) {
        prompt.maxResultTokens = tokens;
        prompt.maxResultTool = typeof message.toolName === "string" ? message.toolName : "";
        prompt.maxResultCall = prompt.calls;
      }
      return;
    }

    if (message.role !== "assistant" || !state.current) return;
    const usage = (message.usage ?? {}) as Record<string, unknown>;
    const input = num(usage.input);
    const output = num(usage.output);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    const total = num(usage.totalTokens) || input + output + cacheRead + cacheWrite;
    const cost = num((usage.cost as Record<string, unknown> | undefined)?.total);

    const prompt = state.current;
    prompt.calls += 1;
    prompt.toolCalls += countToolCalls(message.content);
    prompt.input += input;
    prompt.output += output;
    prompt.cacheRead += cacheRead;
    prompt.cacheWrite += cacheWrite;
    prompt.total += total;
    prompt.cost += cost;
    if (message.stopReason === "length") prompt.truncated += 1;
    if (typeof message.model === "string") prompt.model = message.model;
  }
}
