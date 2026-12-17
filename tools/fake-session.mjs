#!/usr/bin/env node
// Génère une fausse session Pi complète + son log provider, pour tester le dashboard.
// Usage : node tools/fake-session.mjs [dossier-agent]   (défaut : ~/.pi/agent)
// Couvre : réflexion, texte, outils avec paramètres et résultats, résultat lourd,
// erreur d'outil puis correction, compaction, changement de modèle, réponse finale.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runScenarios } from "./fake-scenarios.mjs";

const AGENT_DIR = process.argv[2] || join(homedir(), ".pi", "agent");
const SESSION_ID = "fake-complet";
const CWD = "/home/user/projets/api-usagers";
const MODEL_A = "albert.mistral-medium-3";
const MODEL_B = "albert.deepseek-v4-flash-0731";

const SYSTEM =
  "Tu es Pi, un agent de développement qui travaille dans le dépôt de l'utilisateur.\n" +
  "Règles : lis le code avant de le modifier, fais le plus petit changement qui résout la demande, lance les tests après chaque modification, réponds en français.\n\n" +
  "# AGENTS.md du projet\n" +
  "- API Express + TypeScript, base PostgreSQL via Knex.\n- Les routes sont dans src/routes, la logique dans src/services.\n- Toute route publique doit être paginée (limit max 100).\n- Tests : vitest, `npm test`.\n".repeat(6);

const TOOLS = [
  ["read", "Lit un fichier du dépôt.", { path: "string", offset: "number", limit: "number" }],
  ["bash", "Exécute une commande shell dans le dossier du projet.", { command: "string", timeout: "number" }],
  ["edit", "Remplace un texte exact dans un fichier.", { path: "string", oldText: "string", newText: "string" }],
  ["write", "Crée ou remplace un fichier.", { path: "string", content: "string" }],
  ["grep", "Cherche un motif dans les fichiers.", { pattern: "string", path: "string" }],
  ["ls", "Liste un dossier.", { path: "string" }],
].map(([name, description, props]) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])), required: [Object.keys(props)[0]] },
  },
}));

// ---------- contenus réalistes ----------
const ROUTES_USAGERS = `import { Router } from "express";
import { z } from "zod";
import * as usagers from "../services/usagers";
import { requireAuth } from "../middlewares/auth";

export const router = Router();

const Pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

router.get("/usagers", requireAuth, async (req, res) => {
  const page = Pagination.parse(req.query);
  res.json(await usagers.list(page));
});

router.get("/usagers/:id", requireAuth, async (req, res) => {
  const usager = await usagers.get(req.params.id);
  if (!usager) return res.status(404).json({ error: "usager introuvable" });
  res.json(usager);
});
`;

const SERVICE_USAGERS = `import { db } from "../db";

export interface Page { limit: number; offset: number }

export async function list({ limit, offset }: Page) {
  const [rows, [{ count }]] = await Promise.all([
    db("usagers").select("id", "nom", "prenom", "email").orderBy("nom").limit(limit).offset(offset),
    db("usagers").count({ count: "*" }),
  ]);
  return { items: rows, total: Number(count), limit, offset };
}

export async function get(id: string) {
  return db("usagers").where({ id }).first();
}
`;

const MIGRATION = `export async function up(knex) {
  await knex.schema.createTable("evenements_usager", (t) => {
    t.uuid("id").primary();
    t.uuid("usager_id").notNullable().references("usagers.id").onDelete("CASCADE");
    t.string("type", 40).notNullable(); // connexion, modification_profil, demande_deposee…
    t.jsonb("details");
    t.timestamp("cree_le").notNullable().defaultTo(knex.fn.now());
    t.index(["usager_id", "cree_le"]);
  });
}
`;

const SERVICE_HISTORIQUE = `import { db } from "../db";
import type { Page } from "./usagers";

export async function historique(usagerId: string, { limit, offset }: Page) {
  const base = db("evenements_usager").where({ usager_id: usagerId });
  const [items, [{ count }]] = await Promise.all([
    base.clone().select("id", "type", "details", "cree_le").orderBy("cree_le", "desc").limit(limit).offset(offset),
    base.clone().count({ count: "*" }),
  ]);
  return { items, total: Number(count), limit, offset };
}
`;

const TEST_HISTORIQUE = `import { describe, it, expect } from "vitest";
import request from "supertest";
import { app } from "../src/app";
import { seedUsager, tokenPour } from "./helpers";

describe("GET /usagers/:id/historique", () => {
  it("renvoie les événements du plus récent au plus ancien, paginés", async () => {
    const u = await seedUsager({ evenements: 25 });
    const res = await request(app).get(\`/usagers/\${u.id}/historique?limit=10\`).set("Authorization", tokenPour(u));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(10);
    expect(res.body.total).toBe(25);
    expect(new Date(res.body.items[0].cree_le) >= new Date(res.body.items[1].cree_le)).toBe(true);
  });

  it("répond 404 pour un usager inconnu", async () => {
    const res = await request(app).get("/usagers/00000000-0000-0000-0000-000000000000/historique").set("Authorization", tokenPour());
    expect(res.status).toBe(404);
  });
});
`;

function testRunOutput(failing) {
  const lines = [" RUN  v2.1.8 /home/user/projets/api-usagers", ""];
  const suites = ["auth", "auth.oidc", "auth.refresh", "usagers.list", "usagers.get", "usagers.update", "demandes", "demandes.pieces", "demandes.statuts", "notifications", "notifications.email", "admin.roles", "admin.audit", "export.csv", "export.pdf", "referentiels"];
  for (const s of suites) {
    for (let i = 1; i <= 14; i++) lines.push(` ✓ test/${s}.test.ts > ${s} > cas ${i} : comportement attendu vérifié avec données de seed (${10 + i * 3}ms)`);
  }
  if (failing) {
    lines.push(
      " ✓ test/historique.test.ts > GET /usagers/:id/historique > renvoie les événements du plus récent au plus ancien, paginés (88ms)",
      " × test/historique.test.ts > GET /usagers/:id/historique > répond 404 pour un usager inconnu (21ms)",
      "",
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
      "",
      " FAIL  test/historique.test.ts > GET /usagers/:id/historique > répond 404 pour un usager inconnu",
      "AssertionError: expected 200 to be 404 // Object.is equality",
      "",
      "- Expected",
      "+ Received",
      "",
      "- 404",
      "+ 200",
      "",
      " ❯ test/historique.test.ts:19:24",
      "     17|     const res = await request(app).get(\"/usagers/00000000-0000-0000-0000-000000000000/historique\")",
      "     18|       .set(\"Authorization\", tokenPour());",
      "     19|     expect(res.status).toBe(404);",
      "       |                        ^",
      "",
      " Test Files  1 failed | 16 passed (17)",
      "      Tests  1 failed | 224 passed (225)",
      "   Duration  6.42s",
    );
  } else {
    lines.push(
      " ✓ test/historique.test.ts > GET /usagers/:id/historique > renvoie les événements du plus récent au plus ancien, paginés (84ms)",
      " ✓ test/historique.test.ts > GET /usagers/:id/historique > répond 404 pour un usager inconnu (19ms)",
      "",
      " Test Files  17 passed (17)",
      "      Tests  225 passed (225)",
      "   Duration  6.18s",
    );
  }
  return lines.join("\n");
}

const AUTH_MIDDLEWARE = Array.from({ length: 40 }, (_, i) =>
  i === 0
    ? 'import type { Request, Response, NextFunction } from "express";\nimport { verifierJeton, JetonInvalide } from "../auth/oidc";\n'
    : `// règle ${i} : vérifie la portée "${["usagers:lecture", "usagers:ecriture", "demandes:lecture", "admin"][i % 4]}" et journalise l'accès dans admin.audit\nexport function exigerPortee${i}(req: Request, res: Response, next: NextFunction) {\n  const jeton = req.headers.authorization?.replace(/^Bearer /, "");\n  try {\n    const claims = verifierJeton(jeton ?? "");\n    if (!claims.scope.includes("${["usagers:lecture", "usagers:ecriture", "demandes:lecture", "admin"][i % 4]}")) return res.status(403).json({ error: "portée insuffisante" });\n    req.user = claims;\n    next();\n  } catch (e) {\n    if (e instanceof JetonInvalide) return res.status(401).json({ error: "jeton invalide" });\n    throw e;\n  }\n}\n`,
).join("\n");

// ---------- moteur ----------
let session, providerLog, history, t, n, tc, lastContext, sessionId;
const written = [];
const nextId = () => "e" + (++n).toString(36);
const tok = (chars) => Math.round(chars / 4);
const iso = (ms) => new Date(ms).toISOString();
const SYSTEM_TOKENS = tok(SYSTEM.length + JSON.stringify(TOOLS).length) + 7800; // + instructions internes de Pi (non visibles dans le log)

function entry(obj) {
  session.push({ id: nextId(), ...obj });
}

function user(text) {
  t += 20_000;
  entry({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: t } });
  history.push({ role: "user", content: text });
}

function assistant(model, { thinking, text, tools = [], stop }) {
  const content = [];
  if (thinking) content.push({ type: "thinking", thinking });
  if (text) content.push({ type: "text", text });
  const calls = tools.map(([name, args]) => ({ type: "toolCall", id: "call_" + (++tc), name, arguments: args }));
  content.push(...calls);

  const contextChars = history.reduce((s, m) => s + JSON.stringify(m).length, 0);
  const context = SYSTEM_TOKENS + tok(contextChars);
  const cached = Math.min(lastContext, context);
  const cacheRead = Math.round(cached * 0.96);
  const cacheWrite = Math.max(0, Math.round((context - cached) * 0.35));
  const input = context - cacheRead - cacheWrite;
  const output = tok((thinking || "").length + (text || "").length + JSON.stringify(calls).length) + 12;
  lastContext = context;

  const duration = 1800 + output * 18 + Math.round(context / 40);
  const startedAt = t + 400;
  t = startedAt + duration;
  const stopReason = stop || (calls.length ? "toolUse" : "stop");
  const cost = (input * 0.4 + cacheRead * 0.04 + cacheWrite * 0.5 + output * 2) / 1e6;
  const message = {
    role: "assistant",
    model,
    provider: "dinum",
    content,
    stopReason,
    timestamp: t,
    usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { total: Number(cost.toFixed(6)) } },
  };
  entry({ type: "message", message });

  providerLog.push({
    v: 1,
    sessionId,
    assistantTimestamp: t,
    startedAt,
    firstByteAt: startedAt + 600 + Math.round(context / 60),
    endedAt: t,
    status: 200,
    headers: { "content-type": "text/event-stream", "x-request-id": "req_" + Math.random().toString(36).slice(2, 12), "x-ratelimit-remaining-tokens": String(400000 - context) },
    request: { model, stream: true, temperature: 0.2, max_tokens: 8192, messages: [{ role: "system", content: SYSTEM }, ...history], tools: TOOLS },
    response: message,
  });

  history.push({
    role: "assistant",
    content: text || null,
    ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } : {}),
  });
  return calls;
}

function results(calls, outputs) {
  calls.forEach((c, i) => {
    const out = outputs[i];
    const [text, isError] = Array.isArray(out) ? out : [out, false];
    t += 150 + Math.round(text.length / 20);
    entry({ type: "message", message: { role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{ type: "text", text }], isError, timestamp: t } });
    history.push({ role: "tool", tool_call_id: c.id, content: text });
  });
}

function compaction(summary) {
  const before = lastContext;
  t += 4000;
  entry({ type: "compaction", summary, tokensBefore: before, timestamp: iso(t) });
  const lastUser = [...history].reverse().find((m) => m.role === "user");
  history = [{ role: "user", content: "Résumé de la conversation jusqu'ici :\n" + summary }, lastUser];
  lastContext = 0;
}

function modelChange(modelId) {
  t += 2000;
  entry({ type: "model_change", provider: "dinum", modelId, timestamp: iso(t) });
}

function begin(id, cwd, start) {
  session = [];
  providerLog = [];
  history = [];
  t = start;
  n = 0;
  tc = 0;
  lastContext = 0;
  sessionId = id;
  session.push({ type: "session", version: 3, id, cwd, timestamp: iso(t) });
}

function finish(folder = sessionId) {
  const sessionDir = join(AGENT_DIR, "sessions", folder);
  const logDir = join(AGENT_DIR, "provider-log");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, session.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(logDir, `${sessionId}.jsonl`), providerLog.map((e) => JSON.stringify(e)).join("\n") + "\n");
  written.push(`${sessionFile} : ${session.filter((e) => e.message?.role === "user").length} prompts, ${providerLog.length} appels`);
}

// ---------- scénario ----------
begin(SESSION_ID, CWD, Date.now() - 2 * 3600 * 1000);

// Prompt 1 : petite question, réponse directe
user("Rappelle-moi comment est organisée la pagination dans cette API ?");
results(
  assistant(MODEL_A, { thinking: "Je dois vérifier dans le code plutôt que de répondre de mémoire. La route /usagers est un bon exemple.", text: "Je regarde une route existante.", tools: [["read", { path: "src/routes/usagers.ts" }]] }),
  [ROUTES_USAGERS],
);
assistant(MODEL_A, {
  text: "La pagination passe par le schéma zod `Pagination` dans `src/routes/usagers.ts` :\n\n- `limit` : entre 1 et 100, 20 par défaut\n- `offset` : 0 par défaut\n\nLes services renvoient `{ items, total, limit, offset }`, ce qui permet au front d'afficher le nombre de pages.",
});

// Prompt 2 : vraie tâche, longue, avec erreur, résultat lourd, compaction
user("Ajoute un endpoint GET /usagers/:id/historique qui renvoie les événements d'un usager (paginé, du plus récent au plus ancien), avec les tests. Les événements sont dans la table evenements_usager.");
let calls = assistant(MODEL_A, {
  thinking: "Il me faut : la structure de la table, le service usagers pour reprendre le style, et voir s'il existe déjà quelque chose qui s'appelle historique.",
  text: "Je commence par regarder le schéma de la table et le service existant.",
  tools: [
    ["ls", { path: "src" }],
    ["grep", { pattern: "evenements_usager", path: "." }],
    ["read", { path: "src/services/usagers.ts" }],
  ],
});
results(calls, [
  "app.ts\ndb.ts\nmiddlewares/\nroutes/\nservices/\ntypes/",
  "migrations/20261104_evenements_usager.ts:3:  await knex.schema.createTable(\"evenements_usager\", (t) => {",
  SERVICE_USAGERS,
]);
calls = assistant(MODEL_A, {
  thinking: "Il y a un index (usager_id, cree_le) : le tri desc sera efficace. Je lis la migration pour les colonnes exactes.",
  tools: [["read", { path: "migrations/20261104_evenements_usager.ts" }]],
});
results(calls, [MIGRATION]);
calls = assistant(MODEL_A, {
  text: "J'ajoute un service `historique`, la route, et un fichier de test.",
  tools: [
    ["write", { path: "src/services/historique.ts", content: SERVICE_HISTORIQUE }],
    [
      "edit",
      {
        path: "src/routes/usagers.ts",
        oldText: 'import * as usagers from "../services/usagers";',
        newText: 'import * as usagers from "../services/usagers";\nimport { historique } from "../services/historique";',
      },
    ],
    [
      "edit",
      {
        path: "src/routes/usagers.ts",
        oldText: '  res.json(usager);\n});\n',
        newText: '  res.json(usager);\n});\n\nrouter.get("/usagers/:id/historique", requireAuth, async (req, res) => {\n  const page = Pagination.parse(req.query);\n  res.json(await historique(req.params.id, page));\n});\n',
      },
    ],
    ["write", { path: "test/historique.test.ts", content: TEST_HISTORIQUE }],
  ],
});
results(calls, ["Fichier créé : src/services/historique.ts (14 lignes)", "1 remplacement effectué.", "1 remplacement effectué.", "Fichier créé : test/historique.test.ts (22 lignes)"]);
calls = assistant(MODEL_A, { text: "Je lance la suite de tests.", tools: [["bash", { command: "npm test", timeout: 120 }]] });
results(calls, [[testRunOutput(true) + "\n\nProcess exited with code 1", true]]);
calls = assistant(MODEL_A, {
  thinking: "Un test échoue : l'usager inconnu renvoie 200. Je relis la route et le middleware d'auth pour voir comment les autres routes gèrent le 404.",
  tools: [["read", { path: "src/routes/usagers.ts" }], ["read", { path: "src/middlewares/auth.ts" }]],
});
results(calls, [ROUTES_USAGERS + '\nrouter.get("/usagers/:id/historique", requireAuth, async (req, res) => {\n  const page = Pagination.parse(req.query);\n  res.json(await historique(req.params.id, page));\n});\n', AUTH_MIDDLEWARE]);

compaction(
  "L'utilisateur veut GET /usagers/:id/historique (paginé, tri desc, avec tests). Fait : service src/services/historique.ts, route ajoutée dans src/routes/usagers.ts, tests dans test/historique.test.ts. " +
    "État : 224 tests passent, 1 échoue — l'usager inconnu renvoie 200 avec une liste vide au lieu de 404. Il faut vérifier l'existence de l'usager avant de lire l'historique.",
);

calls = assistant(MODEL_A, {
  thinking: "Le test 404 échoue parce que la route ne vérifie pas que l'usager existe. J'utilise usagers.get déjà présent, comme la route /usagers/:id.",
  text: "Le test 404 échoue : la route ne vérifie pas que l'usager existe. Je corrige.",
  tools: [
    [
      "edit",
      {
        path: "src/routes/usagers.ts",
        oldText: "  const page = Pagination.parse(req.query);\n  res.json(await historique(req.params.id, page));",
        newText: '  const page = Pagination.parse(req.query);\n  if (!(await usagers.get(req.params.id))) return res.status(404).json({ error: "usager introuvable" });\n  res.json(await historique(req.params.id, page));',
      },
    ],
  ],
});
results(calls, ["1 remplacement effectué."]);
calls = assistant(MODEL_A, { tools: [["bash", { command: "npm test -- historique", timeout: 120 }]] });
results(calls, [testRunOutput(false).split("\n").filter((l) => l.includes("historique") || l.includes("Test") || l.includes("Duration")).join("\n")]);
assistant(MODEL_A, {
  text:
    "C'est fait. `GET /usagers/:id/historique` renvoie les événements du plus récent au plus ancien, avec la même pagination que les autres routes (`limit` ≤ 100, `offset`).\n\n" +
    "- `src/services/historique.ts` : nouvelle requête, qui s'appuie sur l'index (usager_id, cree_le)\n- `src/routes/usagers.ts` : route ajoutée, 404 si l'usager n'existe pas\n- `test/historique.test.ts` : 2 tests\n\nLes 225 tests passent.",
});

// Prompt 3 : changement de modèle, réponse coupée par la limite
modelChange(MODEL_B);
user("Écris un message de commit et la description de PR pour ce changement.");
calls = assistant(MODEL_B, { tools: [["bash", { command: "git diff --stat" }]] });
results(calls, [" src/routes/usagers.ts        |  8 +++++++\n src/services/historique.ts   | 14 ++++++++++++++\n test/historique.test.ts      | 22 ++++++++++++++++++++++\n 3 files changed, 44 insertions(+)"]);
assistant(MODEL_B, {
  thinking: "Format conventional commits, comme dans l'historique git du projet.",
  text:
    "**Commit**\n\n```\nfeat(usagers): ajoute GET /usagers/:id/historique\n\nRenvoie les événements d'un usager, paginés et triés du plus récent\nau plus ancien. Répond 404 si l'usager n'existe pas.\n```\n\n**Description de PR**\n\n## Pourquoi\nLe front du portail doit afficher l'historique d'un usager (connexions, modifications, demandes déposées).\n\n## Ce qui change\n- Nouveau service `historique` sur la table `evenements_usager`\n- Nouvelle route, même pagination que les autres (`limit` ≤ 100)\n- 404 si l'usager est inconnu\n\n## Tests\n- 2 nouveaux tests ; toute la suite passe (225)\n\n## Points d'attention\n- La requête s'appuie sur l'index `(usager_id, cree_le)` ; sans lui, le tri",
  stop: "length",
});

finish();

// ---------- autres sessions ----------
runScenarios({ begin, finish, user, assistant, results, compaction, modelChange, MODEL_A, MODEL_B });

console.log(written.join("\n"));
