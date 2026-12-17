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
exports.readPromptDetail = readPromptDetail;
const fs = __importStar(require("node:fs"));
const readline = __importStar(require("node:readline"));
const LIMITS = { args: 6000, result: 12000, text: 6000, thinking: 4000, prompt: 20000 };
function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function cut(value, max) {
    return value.length > max ? value.slice(0, max) : value;
}
function blocks(content) {
    if (Array.isArray(content))
        return content.filter((b) => b && typeof b === "object");
    if (typeof content === "string")
        return [{ type: "text", text: content }];
    return [];
}
function joinText(content) {
    return blocks(content)
        .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type === "image" ? "[image]" : ""))
        .filter(Boolean)
        .join("\n");
}
function stringify(value) {
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value, null, 2) ?? "";
    }
    catch {
        return String(value);
    }
}
function toMillis(value, fallback) {
    if (typeof value === "number")
        return value;
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (!Number.isNaN(parsed))
            return parsed;
    }
    return fallback;
}
async function readPromptDetail(file, userEntryId) {
    const detail = { text: "", timestamp: 0, project: "", calls: [], events: [], found: false };
    let stream;
    try {
        await fs.promises.access(file, fs.constants.R_OK);
        stream = fs.createReadStream(file, { encoding: "utf8" });
    }
    catch {
        return detail;
    }
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        await walk(lines, userEntryId, detail);
    }
    catch {
        // Fichier disparu ou illisible en cours de lecture : on renvoie ce qui a été lu.
    }
    finally {
        lines.close();
        stream.destroy();
    }
    return detail;
}
async function walk(lines, userEntryId, detail) {
    let inside = false;
    let previousContext = 0;
    let compacted = false;
    const pending = new Map();
    for await (const line of lines) {
        if (!line.trim())
            continue;
        let entry;
        try {
            entry = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (entry.type === "session" && typeof entry.cwd === "string") {
            detail.project = entry.cwd;
            continue;
        }
        const message = entry.message;
        const role = message?.role;
        if (entry.type === "message" && role === "user") {
            if (inside)
                break;
            if (String(entry.id) === userEntryId) {
                inside = true;
                detail.found = true;
                detail.text = cut(joinText(message?.content), LIMITS.prompt);
                detail.timestamp = toMillis(message?.timestamp, toMillis(entry.timestamp, 0));
            }
            continue;
        }
        if (!inside)
            continue;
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
        if (entry.type !== "message" || !message)
            continue;
        if (role === "assistant") {
            const usage = (message.usage ?? {});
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
            const call = {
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
            for (const tc of toolCalls)
                pending.set(tc.id, call);
            continue;
        }
        if (role === "toolResult") {
            const text = joinText(message.content);
            const toolCallId = String(message.toolCallId ?? "");
            const owner = pending.get(toolCallId) ?? detail.calls[detail.calls.length - 1];
            if (!owner)
                continue;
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
