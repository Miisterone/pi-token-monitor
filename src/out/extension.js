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
exports.activate = activate;
exports.deactivate = deactivate;
const node_crypto_1 = require("node:crypto");
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const vscode = __importStar(require("vscode"));
const provider_1 = require("./provider");
const sessions_1 = require("./sessions");
const detail_1 = require("./detail");
const view_1 = require("./view");
const updater_1 = require("./updater");
let store;
let statusItem;
let panel;
let timer;
const THEMES = ["auto", "light", "dark"];
const THEME_KEY = "piTokenMonitor.theme";
/** Préférences d'affichage du tableau de bord (vue, période, tris), validées par le webview à la lecture. */
const UI_KEY = "piTokenMonitor.ui";
function savedTheme(context) {
    const stored = context.globalState.get(THEME_KEY);
    return stored && THEMES.includes(stored) ? stored : config().theme;
}
function config() {
    const cfg = vscode.workspace.getConfiguration("piTokenMonitor");
    return {
        sessionsPath: cfg.get("sessionsPath", ""),
        providerLogPath: cfg.get("providerLogPath", ""),
        pollIntervalMs: Math.max(500, cfg.get("pollIntervalMs", 2000)),
        theme: THEMES.includes(cfg.get("theme", "auto")) ? cfg.get("theme", "auto") : "auto",
    };
}
function compact(value) {
    if (value >= 1_000_000)
        return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
    if (value >= 1_000)
        return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
    return String(Math.round(value));
}
function plural(count, one, many) {
    return `${count} ${count > 1 ? many : one}`;
}
function startOfToday() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}
/** Part du contexte envoyé au modèle (entrée + cache lu + cache écrit) relue depuis le cache. */
function cacheRate(prompts) {
    const read = prompts.reduce((sum, p) => sum + p.cacheRead, 0);
    const sent = prompts.reduce((sum, p) => sum + p.input + p.cacheRead + p.cacheWrite, 0);
    return sent ? `${Math.round((read / sent) * 100)} %` : "—";
}
function updateStatus(prompts) {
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
        tooltip.appendMarkdown(`${plural(last.calls, "appel", "appels")} au modèle, ${plural(last.toolCalls, "outil", "outils")}, ${last.total.toLocaleString("fr-FR")} tokens\n\n`);
        tooltip.appendMarkdown(`**Session en cours** : ${session.length} prompt${session.length > 1 ? "s" : ""}, ${sessionTotal.toLocaleString("fr-FR")} tokens, taux de cache ${cacheRate(session)}\n\n`);
    }
    tooltip.appendMarkdown(`**Aujourd'hui** : ${today.length} prompts, ${todayTotal.toLocaleString("fr-FR")} tokens, taux de cache ${cacheRate(today)}\n\n`);
    tooltip.appendMarkdown(`Cliquer pour ouvrir le tableau de bord`);
    statusItem.tooltip = tooltip;
}
/** Réglages modifiables depuis le menu du tableau de bord. */
const PANEL_SETTINGS = ["checkForUpdates"];
function pushSettings() {
    const cfg = vscode.workspace.getConfiguration("piTokenMonitor");
    panel?.webview.postMessage({ type: "settings", settings: { checkForUpdates: cfg.get("checkForUpdates", true) } });
}
/**
 * Affiche un toast dans le tableau de bord. Un toast de même `id` remplace le précédent.
 * Il se ferme seul après 5 s, sauf s'il propose des actions ou signale une opération en cours.
 */
function toast(id, kind, text, options = {}) {
    panel?.webview.postMessage({ type: "toast", toast: { id, kind, text, actions: options.actions ?? [], busy: !!options.busy } });
}
// Release proposée par le dernier toast de mise à jour, utilisée par ses boutons.
let offeredRelease;
let updateBusy = false;
async function checkUpdateFromPanel(context) {
    if (updateBusy)
        return;
    updateBusy = true;
    try {
        toast("update", "info", "Recherche d'une mise à jour…", { busy: true });
        const result = await (0, updater_1.findUpdate)(context);
        if (result.status === "available") {
            offeredRelease = result.release;
            toast("update", "info", (0, updater_1.updateMessage)(result), {
                actions: [
                    { id: "install", label: "Mettre à jour" },
                    { id: "changes", label: "Voir les changements" },
                ],
            });
        }
        else {
            toast("update", result.status === "error" ? "error" : "success", (0, updater_1.updateMessage)(result));
        }
    }
    finally {
        updateBusy = false;
    }
}
async function installFromPanel(context, release) {
    if (updateBusy)
        return;
    updateBusy = true;
    try {
        toast("update", "info", `Installation de la version ${release.version}…`, { busy: true });
        await (0, updater_1.installUpdate)(context, release);
        toast("update", "success", `Version ${release.version} installée. Recharge la fenêtre pour l'utiliser.`, {
            actions: [{ id: "reload", label: "Recharger" }],
        });
    }
    catch (error) {
        toast("update", "error", `Installation impossible : ${error.message}`, {
            actions: [{ id: "changes", label: "Ouvrir la release" }],
        });
    }
    finally {
        updateBusy = false;
    }
}
function onToastAction(context, action) {
    if (action === "install" && offeredRelease)
        void installFromPanel(context, offeredRelease);
    if (action === "changes" && offeredRelease)
        void vscode.env.openExternal(vscode.Uri.parse(offeredRelease.pageUrl));
    if (action === "reload")
        void vscode.commands.executeCommand("workbench.action.reloadWindow");
}
function pushToPanel(prompts) {
    if (!panel)
        return;
    panel.webview.postMessage({ type: "data", prompts, dirs: store.existingDirs });
}
// Une seule relecture à la fois : un tick demandé pendant une relecture est rejoué juste après.
let running;
let queued;
function tick(force = false) {
    if (running) {
        queued = { force: force || (queued?.force ?? false) };
        return running;
    }
    running = (async () => {
        try {
            const changed = await store.refresh();
            if (!changed && !force)
                return;
            const prompts = store.prompts();
            updateStatus(prompts);
            pushToPanel(prompts);
        }
        catch (error) {
            console.error("[pi-token-monitor] relecture des sessions :", error);
        }
        finally {
            running = undefined;
            const next = queued;
            queued = undefined;
            if (next)
                void tick(next.force);
        }
    })();
    return running;
}
function reload() {
    store.reset((0, sessions_1.candidateSessionDirs)(config().sessionsPath));
    void tick(true);
}
/** Dossier agent de Pi : parent du dossier de sessions s'il s'appelle "sessions", sinon l'emplacement par défaut. */
function agentDir() {
    const sessions = store.existingDirs[0];
    if (sessions && path.basename(path.resolve(sessions)) === "sessions")
        return path.dirname(path.resolve(sessions));
    return path.join(os.homedir(), ".pi", "agent");
}
function logFileFor(sessionFile, sessionId) {
    return (0, provider_1.providerLogFile)(sessionFile, sessionId, config().providerLogPath, store.existingDirs);
}
function loggerPaths(context) {
    const targetDir = path.join(agentDir(), "extensions");
    return {
        source: vscode.Uri.joinPath(context.extensionUri, "tools", "provider-logger.ts").fsPath,
        targetDir,
        target: path.join(targetDir, "provider-logger.ts"),
    };
}
const LOGGER_DISMISSED_KEY = "piTokenMonitor.loggerUpdateDismissed";
/** Contenu du fichier sans différences de fins de ligne, ou null s'il est illisible. */
function readNormalized(file) {
    try {
        return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    }
    catch {
        return null;
    }
}
/**
 * Si le logger installé dans Pi diffère de celui fourni avec cette version de l'extension, propose de le remplacer.
 * Rien n'est proposé quand le logger n'est pas installé, ni pour une version du logger déjà écartée.
 */
async function checkLoggerUpToDate(context) {
    const { source, targetDir, target } = loggerPaths(context);
    const installed = readNormalized(target);
    const bundled = readNormalized(source);
    if (installed === null || bundled === null || installed === bundled)
        return;
    const fingerprint = (0, node_crypto_1.createHash)("sha256").update(bundled).digest("hex");
    if (context.globalState.get(LOGGER_DISMISSED_KEY) === fingerprint)
        return;
    const choice = await vscode.window.showInformationMessage("Le logger de requêtes installé dans Pi n'est pas celui de cette version de Pi Token Monitor. Le mettre à jour ?", "Mettre à jour", "Ne plus demander pour cette version");
    if (choice === "Ne plus demander pour cette version") {
        await context.globalState.update(LOGGER_DISMISSED_KEY, fingerprint);
        return;
    }
    if (choice !== "Mettre à jour")
        return;
    try {
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(source, target);
        vscode.window.showInformationMessage(`Logger mis à jour dans ${target}. Relance Pi pour qu'il le recharge.`);
    }
    catch (error) {
        vscode.window.showErrorMessage(`Impossible de mettre à jour le logger dans ${target} : ${error.message}`);
    }
}
async function installLogger(context) {
    const { source, targetDir, target } = loggerPaths(context);
    const exists = fs.existsSync(target);
    const choice = await vscode.window.showWarningMessage("Installer le logger de requêtes dans Pi ?", {
        modal: true,
        detail: `Fichier : ${target}${exists ? " (il existe déjà et sera remplacé)" : ""}\n\n` +
            "Le logger enregistre en clair, dans le dossier provider-log, le contenu complet de chaque requête et réponse du modèle : " +
            "prompts, code, sorties d'outils, et tout secret que l'agent aurait lu. Les fichiers sont supprimés après 7 jours " +
            "(variable PI_PROVIDER_LOG_DAYS).",
    }, exists ? "Remplacer" : "Installer");
    if (!choice)
        return;
    try {
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(source, target);
        vscode.window.showInformationMessage(`Logger installé dans ${target}. Relance Pi : les prochaines requêtes au provider seront visibles dans le détail.`);
    }
    catch (error) {
        vscode.window.showErrorMessage(`Impossible d'installer le logger dans ${target} : ${error.message}`);
    }
}
async function sendDetail(message) {
    const detail = await (0, detail_1.readPromptDetail)(message.file, message.entryId);
    const logFile = logFileFor(message.file, message.sessionId);
    const timestamps = detail.calls.map((c) => c.timestamp).filter((t) => t > 0);
    const provider = timestamps.length ? await (0, provider_1.readProviderCalls)(logFile, timestamps) : { exists: fs.existsSync(logFile), calls: [] };
    const byTimestamp = new Map(provider.calls.map((c) => [c.assistantTimestamp, c]));
    const calls = detail.calls.map((c) => ({ ...c, provider: byTimestamp.get(c.timestamp) ?? null }));
    panel?.webview.postMessage({
        type: "detail",
        id: message.id,
        detail: { ...detail, calls, providerLog: { file: logFile, exists: provider.exists, matched: provider.calls.length } },
    });
}
async function openRaw(message) {
    const content = await (0, provider_1.readRaw)(logFileFor(message.file, message.sessionId), message.timestamp, message.part);
    if (content === null) {
        vscode.window.showWarningMessage("Cette requête n'est plus dans le log du provider.");
        return;
    }
    const document = await vscode.workspace.openTextDocument({ content, language: "json" });
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false });
}
function schedule() {
    if (timer)
        clearInterval(timer);
    timer = setInterval(() => void tick(), config().pollIntervalMs);
}
/** Le webview ne doit désigner qu'un fichier de session déjà lu, jamais un chemin arbitraire. */
function validSession(message) {
    return typeof message.file === "string" && typeof message.sessionId === "string" && store.isKnownFile(message.file);
}
function openPanel(context) {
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
    panel.webview.html = (0, view_1.dashboardHtml)(panel.webview, media, String(context.extension.packageJSON.version ?? ""), savedTheme(context));
    panel.webview.onDidReceiveMessage((message) => {
        if (!message || typeof message !== "object")
            return;
        if (message.type === "ready") {
            panel?.webview.postMessage({ type: "ui", ui: context.globalState.get(UI_KEY) ?? null });
            pushToPanel(store.prompts());
            pushSettings();
        }
        if (message.type === "saveUi" && message.ui && typeof message.ui === "object" && JSON.stringify(message.ui).length < 2000) {
            void context.globalState.update(UI_KEY, message.ui);
        }
        if (message.type === "checkForUpdates")
            void checkUpdateFromPanel(context);
        if (message.type === "toastAction")
            onToastAction(context, message.action);
        if (message.type === "setSetting" && PANEL_SETTINGS.includes(message.key) && typeof message.value === "boolean") {
            Promise.resolve(vscode.workspace.getConfiguration("piTokenMonitor").update(message.key, message.value, vscode.ConfigurationTarget.Global)).catch((error) => console.error(`[pi-token-monitor] réglage ${message.key} :`, error));
        }
        if (message.type === "detail" && validSession(message) && typeof message.entryId === "string") {
            sendDetail(message).catch((error) => console.error("[pi-token-monitor] détail :", error));
        }
        if (message.type === "openRaw" &&
            validSession(message) &&
            typeof message.timestamp === "number" &&
            (message.part === "request" || message.part === "response")) {
            openRaw(message).catch((error) => console.error("[pi-token-monitor] requête brute :", error));
        }
        if (message.type === "installLogger")
            void installLogger(context);
        if (message.type === "refresh")
            reload();
        if (message.type === "setTheme" && THEMES.includes(message.theme)) {
            void context.globalState.update(THEME_KEY, message.theme);
            Promise.resolve(vscode.workspace.getConfiguration("piTokenMonitor").update("theme", message.theme, vscode.ConfigurationTarget.Global)).catch((error) => console.error("[pi-token-monitor] réglage du thème :", error));
        }
    }, undefined, context.subscriptions);
    panel.onDidDispose(() => (panel = undefined), undefined, context.subscriptions);
}
function activate(context) {
    store = new sessions_1.SessionStore((0, sessions_1.candidateSessionDirs)(config().sessionsPath));
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusItem.command = "piTokenMonitor.open";
    statusItem.text = "Pi : lecture…";
    statusItem.show();
    context.subscriptions.push(statusItem, vscode.commands.registerCommand("piTokenMonitor.open", () => openPanel(context)), vscode.commands.registerCommand("piTokenMonitor.installLogger", () => installLogger(context)), vscode.commands.registerCommand("piTokenMonitor.refresh", reload), vscode.commands.registerCommand("piTokenMonitor.checkForUpdates", () => (0, updater_1.checkForUpdate)(context, true)), vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("piTokenMonitor.theme")) {
            void context.globalState.update(THEME_KEY, config().theme);
            panel?.webview.postMessage({ type: "theme", theme: config().theme });
        }
        if (PANEL_SETTINGS.some((key) => event.affectsConfiguration(`piTokenMonitor.${key}`)))
            pushSettings();
        const others = ["sessionsPath", "providerLogPath", "pollIntervalMs"];
        if (!others.some((key) => event.affectsConfiguration(`piTokenMonitor.${key}`)))
            return;
        reload();
        schedule();
    }), { dispose: () => timer && clearInterval(timer) });
    void tick(true);
    schedule();
    void (0, updater_1.checkForUpdate)(context, false);
    void checkLoggerUpToDate(context);
}
function deactivate() {
    if (timer)
        clearInterval(timer);
}
