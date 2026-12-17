// Tests des parseurs de session (sans VS Code). Lancer : npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SessionStore } = require("../src/out/sessions.js");
const { readPromptDetail } = require("../src/out/detail.js");
const { providerLogFile } = require("../src/out/provider.js");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-token-monitor-"));
  const sessions = join(root, "sessions");
  const dir = join(sessions, "--projet--");
  mkdirSync(dir, { recursive: true });
  return { root, sessions, file: join(dir, "s1.jsonl") };
}

const line = (o) => JSON.stringify(o) + "\n";
const header = line({ type: "session", id: "s1", cwd: "/home/moi/projet" });
const user = (id, text, ts) => line({ type: "message", id, message: { role: "user", content: text, timestamp: ts } });
const assistant = (id, ts, usage, content = []) =>
  line({ type: "message", id, message: { role: "assistant", model: "m", timestamp: ts, usage, content } });

test("agrège les tokens par prompt", async () => {
  const { root, sessions, file } = fixture();
  try {
    writeFileSync(
      file,
      header +
        user("u1", "premier", 1000) +
        assistant("a1", 1001, { input: 10, output: 5, cacheRead: 100, cacheWrite: 0 }, [{ type: "toolCall", id: "t1", name: "read" }]) +
        assistant("a2", 1002, { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 50 }) +
        user("u2", "second", 2000),
    );
    const store = new SessionStore([sessions]);
    assert.equal(await store.refresh(), true);
    const [p1, p2] = store.prompts();
    assert.equal(p1.text, "premier");
    assert.equal(p1.project, "projet");
    assert.equal(p1.calls, 2);
    assert.equal(p1.toolCalls, 1);
    assert.equal(p1.total, 115 + 50);
    assert.equal(p2.text, "second");
    assert.equal(await store.refresh(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repère le plus gros résultat d'outil, les compactions, réponses coupées et erreurs", async () => {
  const { root, sessions, file } = fixture();
  const result = (id, toolName, text, isError = false) =>
    line({ type: "message", id, message: { role: "toolResult", toolCallId: id, toolName, content: text, isError } });
  try {
    writeFileSync(
      file,
      header +
        user("u1", "lourd", 1000) +
        assistant("a1", 1001, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }) +
        result("r1", "read", "x".repeat(40000)) +
        result("r2", "bash", "petit", true) +
        line({ type: "compaction", tokensBefore: 99 }) +
        assistant("a2", 1002, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) +
        line({ type: "message", id: "a3", message: { role: "assistant", model: "m", timestamp: 1003, stopReason: "length", usage: {}, content: [] } }) +
        user("u2", "léger", 2000),
    );
    const store = new SessionStore([sessions]);
    await store.refresh();
    const [p1, p2] = store.prompts();
    assert.equal(p1.maxResultTokens, 10000);
    assert.equal(p1.maxResultTool, "read");
    assert.equal(p1.maxResultCall, 1);
    assert.equal(p1.calls - p1.maxResultCall, 2);
    assert.equal(p1.compactions, 1);
    assert.equal(p1.truncated, 1);
    assert.equal(p1.toolErrors, 1);
    assert.equal(p2.maxResultTokens, 0);
    assert.equal(p2.compactions, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("un caractère UTF-8 coupé entre deux lectures reste intact", async () => {
  const { root, sessions, file } = fixture();
  try {
    const full = Buffer.from(header + user("u1", "café 🚀 éàü", 1000));
    const cutAt = full.indexOf(Buffer.from("🚀")) + 2; // au milieu de l'emoji
    writeFileSync(file, full.subarray(0, cutAt));
    const store = new SessionStore([sessions]);
    await store.refresh();
    appendFileSync(file, full.subarray(cutAt));
    await store.refresh();
    assert.equal(store.prompts()[0].text, "café 🚀 éàü");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("une session supprimée disparaît des prompts", async () => {
  const { root, sessions, file } = fixture();
  try {
    writeFileSync(file, header + user("u1", "x", 1000));
    const store = new SessionStore([sessions]);
    await store.refresh();
    assert.equal(store.prompts().length, 1);
    rmSync(file);
    assert.equal(await store.refresh(), true);
    assert.equal(store.prompts().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isKnownFile refuse les chemins hors des dossiers de sessions", async () => {
  const { root, sessions, file } = fixture();
  try {
    writeFileSync(file, header);
    const store = new SessionStore([sessions]);
    assert.equal(store.isKnownFile(file), true);
    assert.equal(store.isKnownFile(join(sessions, "..", "models.json")), false);
    assert.equal(store.isKnownFile(join(sessions, "..", "autre.jsonl")), false);
    assert.equal(store.isKnownFile("/etc/passwd"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readPromptDetail lit les appels et résultats d'un prompt", async () => {
  const { root, file } = fixture();
  try {
    writeFileSync(
      file,
      header +
        user("u1", "fais-le", 1000) +
        assistant("a1", 1001, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } }]) +
        line({ type: "message", id: "r1", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: "contenu" } }) +
        line({ type: "compaction", tokensBefore: 1234 }) +
        assistant("a2", 1002, { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 }) +
        user("u2", "suivant", 2000),
    );
    const d = await readPromptDetail(file, "u1");
    assert.equal(d.found, true);
    assert.equal(d.text, "fais-le");
    assert.equal(d.calls.length, 2);
    assert.equal(d.calls[0].results[0].text, "contenu");
    assert.equal(d.events[0].kind, "compaction");
    assert.equal(d.calls[1].afterCompaction, true);
    assert.equal((await readPromptDetail(join(root, "absent.jsonl"), "u1")).found, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("providerLogFile retrouve le dossier agent quelle que soit la profondeur", () => {
  const roots = [join("/a", "agent", "sessions")];
  assert.equal(providerLogFile(join("/a", "agent", "sessions", "p", "s.jsonl"), "s", "", roots), join("/a", "agent", "provider-log", "s.jsonl"));
  assert.equal(providerLogFile(join("/a", "agent", "sessions", "x", "y", "s.jsonl"), "s", "", roots), join("/a", "agent", "provider-log", "s.jsonl"));
  assert.equal(providerLogFile("/whatever/s.jsonl", "s", "/logs", roots), join("/logs", "s.jsonl"));
});
