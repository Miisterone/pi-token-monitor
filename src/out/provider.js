"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.providerLogFile = providerLogFile;
exports.readProviderCalls = readProviderCalls;
exports.readRaw = readRaw;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const readline = __importStar(require("node:readline"));
const PREVIEW = { request: 40000, response: 20000 };
/**
 * Le logger écrit dans <dossier agent>/provider-log. Le dossier agent est le parent du dossier de sessions
 * qui contient ce fichier, quelle que soit la profondeur du fichier dans l'arborescence.
 */
function providerLogFile(sessionFile, sessionId, configured, sessionRoots) {
    if (configured.trim())
        return path.join(configured.trim(), `${sessionId}.jsonl`);
    const root = sessionRoots.find((r) => sessionFile.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
    const agent = root ? path.dirname(path.resolve(root)) : path.dirname(path.dirname(path.dirname(sessionFile)));
    return path.join(agent, "provider-log", `${sessionId}.jsonl`);
}
function size(value) {
    if (value === undefined || value === null)
        return 0;
    if (typeof value === "string")
        return value.length;
    try {
        return JSON.stringify(value).length;
    }
    catch {
        return 0;
    }
}
function pretty(value) {
    try {
        return JSON.stringify(value, null, 2) ?? "";
    }
    catch {
        return String(value);
    }
}
function analyse(request) {
    const rawMessages = (request.messages ?? request.input ?? request.contents ?? []);
    const list = Array.isArray(rawMessages) ? rawMessages : [];
    let systemChars = size(request.system) + size(request.instructions) + size(request.systemInstruction);
    const messages = [];
    for (const m of list) {
        const role = String(m?.role ?? m?.type ?? "?");
        if (role === "system" || role === "developer")
            systemChars += size(m.content);
        else
            messages.push({ role, chars: size(m) });
    }
    const tools = Array.isArray(request.tools) ? request.tools : [];
    const toolNames = tools.map((t) => {
        const fn = t.function;
        return String(fn?.name ?? t.name ?? "?");
    });
    const params = {};
    for (const [key, value] of Object.entries(request)) {
        if (["messages", "input", "contents", "tools", "system", "instructions", "systemInstruction"].includes(key))
            continue;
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
function toCall(record) {
    const request = (record.request ?? {});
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
        headers: (record.headers ?? {}),
        streamEvents: Array.isArray(record.stream) ? record.stream.length : 0,
        ...analyse(request),
    };
}
async function scan(file, timestamps, onMatch) {
    try {
        await fs.promises.access(file, fs.constants.R_OK);
    }
    catch {
        return false;
    }
    const needles = timestamps.map((ts) => `"assistantTimestamp":${ts}`);
    const stream = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            if (!needles.some((n) => line.includes(n)))
                continue;
            try {
                if (onMatch(JSON.parse(line)) === true)
                    break;
            }
            catch { }
        }
    }
    catch {
        // Log supprimé ou tourné pendant la lecture : on garde ce qui a été trouvé.
    }
    finally {
        lines.close();
        stream.destroy();
    }
    return true;
}
async function readProviderCalls(file, timestamps) {
    const calls = [];
    const exists = await scan(file, timestamps, (record) => {
        calls.push(toCall(record));
    });
    return { exists, calls };
}
async function readRaw(file, timestamp, part) {
    let found = null;
    await scan(file, [timestamp], (record) => {
        found = pretty(record[part]);
        return true;
    });
    return found;
}
