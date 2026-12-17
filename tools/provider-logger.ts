import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LOG_DIR = process.env.PI_PROVIDER_LOG_DIR || join(getAgentDir(), "provider-log");
const RETENTION_DAYS = Number(process.env.PI_PROVIDER_LOG_DAYS) > 0 ? Number(process.env.PI_PROVIDER_LOG_DAYS) : 7;
const KEEP_STREAM = process.env.PI_PROVIDER_LOG_STREAM === "1";

interface Pending {
  payload: unknown;
  startedAt: number;
  firstByteAt?: number;
  status?: number;
  headers?: Record<string, string>;
  stream: unknown[];
}

// Ce fichier enregistre en clair le contenu complet des requêtes et réponses (prompts, code, sorties d'outils).
// Les logs sont supprimés après RETENTION_DAYS jours ; le nettoyage tourne au démarrage puis au plus une fois par heure.
let lastPrune = 0;

function prune(): void {
  lastPrune = Date.now();
  const limit = Date.now() - RETENTION_DAYS * 86400000;
  try {
    for (const name of readdirSync(LOG_DIR)) {
      const file = join(LOG_DIR, name);
      if (name.endsWith(".jsonl") && statSync(file).mtimeMs < limit) unlinkSync(file);
    }
  } catch {}
}

export default function (pi: ExtensionAPI) {
  let pending: Pending | null = null;

  pi.on("session_start", () => {
    mkdirSync(LOG_DIR, { recursive: true });
    prune();
  });

  pi.on("before_provider_request", (event) => {
    pending = { payload: event.payload, startedAt: Date.now(), stream: [] };
  });

  pi.on("after_provider_response", (event) => {
    if (!pending) return;
    pending.status = event.status;
    pending.headers = event.headers;
    pending.firstByteAt = Date.now();
  });

  if (KEEP_STREAM) {
    pi.on("provider_stream_event", (event) => {
      pending?.stream.push(event.data);
    });
  }

  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role?: string; timestamp?: number };
    if (message.role !== "assistant" || !pending) return;
    const record = {
      v: 1,
      sessionId: ctx.sessionManager.getSessionId(),
      assistantTimestamp: message.timestamp,
      startedAt: pending.startedAt,
      firstByteAt: pending.firstByteAt,
      endedAt: Date.now(),
      status: pending.status,
      headers: pending.headers,
      request: pending.payload,
      response: event.message,
      stream: KEEP_STREAM ? pending.stream : undefined,
    };
    pending = null;
    try {
      if (Date.now() - lastPrune > 3600000) prune();
      mkdirSync(LOG_DIR, { recursive: true });
      appendFileSync(join(LOG_DIR, `${record.sessionId}.jsonl`), `${JSON.stringify(record)}\n`, "utf8");
    } catch {}
  });
}
