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
exports.checkForUpdate = checkForUpdate;
const vscode = __importStar(require("vscode"));
const release_1 = require("./release");
const LAST_CHECK_KEY = "piTokenMonitor.lastUpdateCheck";
const SKIPPED_KEY = "piTokenMonitor.skippedVersion";
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15_000;
async function fetchLatest() {
    const response = await fetch(release_1.LATEST_RELEASE_URL, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-token-monitor" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // 404 : aucune release publiée, ou dépôt encore privé.
    if (response.status === 404)
        return null;
    if (!response.ok)
        throw new Error(`GitHub a répondu ${response.status}`);
    return (0, release_1.parseRelease)(await response.json());
}
async function install(context, release) {
    const target = vscode.Uri.joinPath(context.globalStorageUri, `pi-token-monitor-${release.version}.vsix`);
    try {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Pi Token Monitor : installation de la version ${release.version}…` }, async () => {
            const response = await fetch(release.vsixUrl, { signal: AbortSignal.timeout(60_000) });
            if (!response.ok)
                throw new Error(`téléchargement refusé (${response.status})`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            await vscode.workspace.fs.createDirectory(context.globalStorageUri);
            await vscode.workspace.fs.writeFile(target, bytes);
            await vscode.commands.executeCommand("workbench.extensions.installExtension", target);
        });
    }
    catch (error) {
        const choice = await vscode.window.showErrorMessage(`Mise à jour de Pi Token Monitor impossible : ${error.message}`, "Ouvrir la page de la release");
        if (choice)
            void vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
        return;
    }
    finally {
        Promise.resolve(vscode.workspace.fs.delete(target)).catch(() => undefined);
    }
    const choice = await vscode.window.showInformationMessage(`Pi Token Monitor ${release.version} est installé. Recharger la fenêtre pour l'utiliser ?`, "Recharger");
    if (choice)
        void vscode.commands.executeCommand("workbench.action.reloadWindow");
}
/**
 * Cherche une version plus récente dans les releases GitHub et propose de l'installer.
 * `manual` : lancée par la commande, elle ignore le délai de 24 h et la version écartée, et donne toujours une réponse.
 */
async function checkForUpdate(context, manual) {
    if (!manual) {
        if (context.extensionMode !== vscode.ExtensionMode.Production)
            return;
        if (!vscode.workspace.getConfiguration("piTokenMonitor").get("checkForUpdates", true))
            return;
        const last = context.globalState.get(LAST_CHECK_KEY, 0);
        if (Date.now() - last < CHECK_EVERY_MS)
            return;
    }
    const current = String(context.extension.packageJSON.version ?? "");
    let release;
    try {
        release = await fetchLatest();
    }
    catch (error) {
        console.error("[pi-token-monitor] vérification des mises à jour :", error);
        if (manual)
            vscode.window.showErrorMessage(`Vérification des mises à jour impossible : ${error.message}`);
        return;
    }
    await context.globalState.update(LAST_CHECK_KEY, Date.now());
    if (!release || !(0, release_1.isNewer)(release.version, current)) {
        if (manual)
            vscode.window.showInformationMessage(`Pi Token Monitor est à jour (version ${current}).`);
        return;
    }
    if (!manual && context.globalState.get(SKIPPED_KEY) === release.version)
        return;
    const choice = await vscode.window.showInformationMessage(`Pi Token Monitor ${release.version} est disponible (installée : ${current}).`, "Mettre à jour", "Voir les changements", "Ignorer cette version");
    if (choice === "Mettre à jour")
        await install(context, release);
    if (choice === "Voir les changements")
        void vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
    if (choice === "Ignorer cette version")
        await context.globalState.update(SKIPPED_KEY, release.version);
}
