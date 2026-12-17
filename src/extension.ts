import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { providerLogFile, readProviderCalls, readRaw } from "./provider";
import { candidateSessionDirs, PromptStat, SessionStore } from "./sessions";
import { readPromptDetail } from "./detail";
import { dashboardHtml } from "./view";
import { checkForUpdate } from "./updater";

let store: SessionStore;
let statusItem: vscode.StatusBarItem;
let panel: vscode.WebviewPanel | undefined;
let timer: NodeJS.Timeout | undefined;

const THEMES = ["auto", "light", "dark"];

const THEME_KEY = "piTokenMonitor.theme";

function savedTheme(context: vscode.ExtensionContext): string {
  const stored = context.globalState.get<string>(THEME_KEY);
  return stored && THEMES.includes(stored) ? stored : config().theme;
}

function config() {
  const cfg = vscode.workspace.getConfiguration("piTokenMonitor");
  return {
    sessionsPath: cfg.get<string>("sessionsPath", ""),
    providerLogPath: cfg.get<string>("providerLogPath", ""),
    pollIntervalMs: Math.max(500, cfg.get<number>("pollIntervalMs", 2000)),
    theme: THEMES.includes(cfg.get<string>("theme", "auto")) ? cfg.get<string>("theme", "auto") : "auto",
  };
}

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(value));
}

function startOfToday(): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** Part du contexte envoyé au modèle (entrée + cache lu + cache écrit) relue depuis le cache. */
function cacheRate(prompts: PromptStat[]): string {
  const read = prompts.reduce((sum, p) => sum + p.cacheRead, 0);
  const sent = prompts.reduce((sum, p) => sum + p.input + p.cacheRead + p.cacheWrite, 0);
  return sent ? `${Math.round((read / sent) * 100)} %` : "—";
}

function updateStatus(prompts: PromptStat[]): void {
  const dirs = store.existingDirs;
  if (dirs.length === 0) {
    statusItem.text = "Pi : aucune session";
    statusItem.tooltip = "Dossier de sessions Pi introuvable. Réglage : piTokenMonitor.sessionsPath";
    return;
  }
  const last = prompts[prompts.length - 1];
  const today = prompts.filter((p) => p.timestamp >= startOfToday());
  const todayTotal = today.reduce((sum, p) => sum + p.total, 0);
  const session = last ? prompts.filter((p) => p.sessionId === last.sessionId) : [];
  const sessionTotal = session.reduce((sum, p) => sum + p.total, 0);
  statusItem.text = last ? `Pi : ${compact(sessionTotal)} session · ${compact(todayTotal)} auj.` : "Pi : 0 token";
  const tooltip = new vscode.MarkdownString();
  if (last) {
    tooltip.appendText(`Dernier prompt : ${last.text || "(vide)"}`);
    tooltip.appendMarkdown("\n\n");
    tooltip.appendMarkdown(
      `${last.calls} appels au modèle, ${last.toolCalls} outils, ${last.total.toLocaleString("fr-FR")} tokens\n\n`,
    );
    tooltip.appendMarkdown(
      `**Session en cours** : ${session.length} prompt${session.length > 1 ? "s" : ""}, ${sessionTotal.toLocaleString("fr-FR")} tokens, taux de cache ${cacheRate(session)}\n\n`,
    );
  }
  tooltip.appendMarkdown(`**Aujourd'hui** : ${today.length} prompts, ${todayTotal.toLocaleString("fr-FR")} tokens, taux de cache ${cacheRate(today)}\n\n`);
  tooltip.appendMarkdown(`Cliquer pour ouvrir le tableau de bord`);
  statusItem.tooltip = tooltip;
}

function pushToPanel(prompts: PromptStat[]): void {
  if (!panel) return;
  panel.webview.postMessage({ type: "data", prompts, dirs: store.existingDirs });
}

// Une seule relecture à la fois : un tick demandé pendant une relecture est rejoué juste après.
let running: Promise<void> | undefined;
let queued: { force: boolean } | undefined;

function tick(force = false): Promise<void> {
  if (running) {
    queued = { force: force || (queued?.force ?? false) };
    return running;
  }
  running = (async () => {
    try {
      const changed = await store.refresh();
      if (!changed && !force) return;
      const prompts = store.prompts();
      updateStatus(prompts);
      pushToPanel(prompts);
    } catch (error) {
      console.error("[pi-token-monitor] relecture des sessions :", error);
    } finally {
      running = undefined;
      const next = queued;
      queued = undefined;
      if (next) void tick(next.force);
    }
  })();
  return running;
}

function reload(): void {
  store.reset(candidateSessionDirs(config().sessionsPath));
  void tick(true);
}

/** Dossier agent de Pi : parent du dossier de sessions s'il s'appelle "sessions", sinon l'emplacement par défaut. */
function agentDir(): string {
  const sessions = store.existingDirs[0];
  if (sessions && path.basename(path.resolve(sessions)) === "sessions") return path.dirname(path.resolve(sessions));
  return path.join(os.homedir(), ".pi", "agent");
}

function logFileFor(sessionFile: string, sessionId: string): string {
  return providerLogFile(sessionFile, sessionId, config().providerLogPath, store.existingDirs);
}

async function installLogger(context: vscode.ExtensionContext): Promise<void> {
  const source = vscode.Uri.joinPath(context.extensionUri, "tools", "provider-logger.ts").fsPath;
  const targetDir = path.join(agentDir(), "extensions");
  const target = path.join(targetDir, "provider-logger.ts");
  const exists = fs.existsSync(target);
  const choice = await vscode.window.showWarningMessage(
    "Installer le logger de requêtes dans Pi ?",
    {
      modal: true,
      detail:
        `Fichier : ${target}${exists ? " (il existe déjà et sera remplacé)" : ""}\n\n` +
        "Le logger enregistre en clair, dans le dossier provider-log, le contenu complet de chaque requête et réponse du modèle : " +
        "prompts, code, sorties d'outils, et tout secret que l'agent aurait lu. Les fichiers sont supprimés après 7 jours " +
        "(variable PI_PROVIDER_LOG_DAYS).",
    },
    exists ? "Remplacer" : "Installer",
  );
  if (!choice) return;
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(source, target);
    vscode.window.showInformationMessage(
      `Logger installé dans ${target}. Relance Pi : les prochaines requêtes au provider seront visibles dans le détail.`,
    );
  } catch (error) {
    vscode.window.showErrorMessage(`Impossible d'installer le logger dans ${target} : ${(error as Error).message}`);
  }
}

async function sendDetail(message: { id: number; file: string; entryId: string; sessionId: string }): Promise<void> {
  const detail = await readPromptDetail(message.file, message.entryId);
  const logFile = logFileFor(message.file, message.sessionId);
  const timestamps = detail.calls.map((c) => c.timestamp).filter((t) => t > 0);
  const provider = timestamps.length ? await readProviderCalls(logFile, timestamps) : { exists: fs.existsSync(logFile), calls: [] };
  const byTimestamp = new Map(provider.calls.map((c) => [c.assistantTimestamp, c]));
  const calls = detail.calls.map((c) => ({ ...c, provider: byTimestamp.get(c.timestamp) ?? null }));
  panel?.webview.postMessage({
    type: "detail",
    id: message.id,
    detail: { ...detail, calls, providerLog: { file: logFile, exists: provider.exists, matched: provider.calls.length } },
  });
}

async function openRaw(message: { file: string; sessionId: string; timestamp: number; part: "request" | "response" }): Promise<void> {
  const content = await readRaw(logFileFor(message.file, message.sessionId), message.timestamp, message.part);
  if (content === null) {
    vscode.window.showWarningMessage("Cette requête n'est plus dans le log du provider.");
    return;
  }
  const document = await vscode.workspace.openTextDocument({ content, language: "json" });
  await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false });
}

function schedule(): void {
  if (timer) clearInterval(timer);
  timer = setInterval(() => void tick(), config().pollIntervalMs);
}

/** Le webview ne doit désigner qu'un fichier de session déjà lu, jamais un chemin arbitraire. */
function validSession(message: Record<string, unknown>): boolean {
  return typeof message.file === "string" && typeof message.sessionId === "string" && store.isKnownFile(message.file);
}

function openPanel(context: vscode.ExtensionContext): void {
  if (panel) {
    panel.reveal();
    return;
  }
  const media = vscode.Uri.joinPath(context.extensionUri, "src", "media");
  panel = vscode.window.createWebviewPanel("piTokenMonitor", "Pi Token Monitor", vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  });
  panel.webview.html = dashboardHtml(panel.webview, media, String(context.extension.packageJSON.version ?? ""), savedTheme(context));
  panel.webview.onDidReceiveMessage(
    (message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "ready") pushToPanel(store.prompts());
      if (message.type === "detail" && validSession(message) && typeof message.entryId === "string") {
        sendDetail(message).catch((error) => console.error("[pi-token-monitor] détail :", error));
      }
      if (
        message.type === "openRaw" &&
        validSession(message) &&
        typeof message.timestamp === "number" &&
        (message.part === "request" || message.part === "response")
      ) {
        openRaw(message).catch((error) => console.error("[pi-token-monitor] requête brute :", error));
      }
      if (message.type === "installLogger") void installLogger(context);
      if (message.type === "refresh") reload();
      if (message.type === "setTheme" && THEMES.includes(message.theme)) {
        void context.globalState.update(THEME_KEY, message.theme);
        Promise.resolve(
          vscode.workspace.getConfiguration("piTokenMonitor").update("theme", message.theme, vscode.ConfigurationTarget.Global),
        ).catch((error) => console.error("[pi-token-monitor] réglage du thème :", error));
      }
    },
    undefined,
    context.subscriptions,
  );
  panel.onDidDispose(() => (panel = undefined), undefined, context.subscriptions);
}

export function activate(context: vscode.ExtensionContext): void {
  store = new SessionStore(candidateSessionDirs(config().sessionsPath));

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = "piTokenMonitor.open";
  statusItem.text = "Pi : lecture…";
  statusItem.show();

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand("piTokenMonitor.open", () => openPanel(context)),
    vscode.commands.registerCommand("piTokenMonitor.installLogger", () => installLogger(context)),
    vscode.commands.registerCommand("piTokenMonitor.refresh", reload),
    vscode.commands.registerCommand("piTokenMonitor.checkForUpdates", () => checkForUpdate(context, true)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("piTokenMonitor.theme")) {
        void context.globalState.update(THEME_KEY, config().theme);
        panel?.webview.postMessage({ type: "theme", theme: config().theme });
      }
      const others = ["sessionsPath", "providerLogPath", "pollIntervalMs"];
      if (!others.some((key) => event.affectsConfiguration(`piTokenMonitor.${key}`))) return;
      reload();
      schedule();
    }),
    { dispose: () => timer && clearInterval(timer) },
  );

  void tick(true);
  schedule();
  void checkForUpdate(context, false);
}

export function deactivate(): void {
  if (timer) clearInterval(timer);
}
