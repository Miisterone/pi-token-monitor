import * as vscode from "vscode";
import { isNewer, LATEST_RELEASE_URL, parseRelease, Release } from "./release";

const LAST_CHECK_KEY = "piTokenMonitor.lastUpdateCheck";
const SKIPPED_KEY = "piTokenMonitor.skippedVersion";
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15_000;

export type UpdateCheck =
  | { status: "upToDate"; current: string }
  | { status: "noRelease"; current: string }
  | { status: "available"; current: string; release: Release }
  | { status: "error"; current: string; message: string };

/** Interroge la dernière release GitHub et la compare à la version installée. Ne lève jamais d'erreur. */
export async function findUpdate(context: vscode.ExtensionContext): Promise<UpdateCheck> {
  const current = String(context.extension.packageJSON.version ?? "");
  try {
    const response = await fetch(LATEST_RELEASE_URL, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-token-monitor" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // 404 : aucune release publiée, ou dépôt privé.
    if (response.status === 404) return { status: "noRelease", current };
    if (!response.ok) return { status: "error", current, message: `GitHub a répondu ${response.status}` };
    await context.globalState.update(LAST_CHECK_KEY, Date.now());
    const release = parseRelease(await response.json());
    if (!release) return { status: "noRelease", current };
    return isNewer(release.version, current) ? { status: "available", current, release } : { status: "upToDate", current };
  } catch (error) {
    const message = (error as Error).name === "TimeoutError" ? "GitHub ne répond pas" : (error as Error).message;
    return { status: "error", current, message };
  }
}

/** Télécharge le .vsix de la release et l'installe. Lève une erreur en cas d'échec. */
export async function installUpdate(context: vscode.ExtensionContext, release: Release): Promise<void> {
  const target = vscode.Uri.joinPath(context.globalStorageUri, `pi-token-monitor-${release.version}.vsix`);
  try {
    const response = await fetch(release.vsixUrl, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`téléchargement refusé (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await vscode.workspace.fs.createDirectory(context.globalStorageUri);
    await vscode.workspace.fs.writeFile(target, bytes);
    await vscode.commands.executeCommand("workbench.extensions.installExtension", target);
  } finally {
    Promise.resolve(vscode.workspace.fs.delete(target)).catch(() => undefined);
  }
}

async function installWithNotifications(context: vscode.ExtensionContext, release: Release): Promise<void> {
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Pi Token Monitor : installation de la version ${release.version}…` },
      () => installUpdate(context, release),
    );
  } catch (error) {
    const choice = await vscode.window.showErrorMessage(
      `Mise à jour de Pi Token Monitor impossible : ${(error as Error).message}`,
      "Ouvrir la page de la release",
    );
    if (choice) void vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `Pi Token Monitor ${release.version} est installé. Recharger la fenêtre pour l'utiliser ?`,
    "Recharger",
  );
  if (choice) void vscode.commands.executeCommand("workbench.action.reloadWindow");
}

/**
 * Vérification avec les notifications de VS Code (démarrage et commande de la palette).
 * `manual` : lancée par la commande, elle ignore le délai de 24 h et la version écartée, et donne toujours une réponse.
 */
export async function checkForUpdate(context: vscode.ExtensionContext, manual: boolean): Promise<void> {
  if (!manual) {
    if (context.extensionMode !== vscode.ExtensionMode.Production) return;
    if (!vscode.workspace.getConfiguration("piTokenMonitor").get<boolean>("checkForUpdates", true)) return;
    const last = context.globalState.get<number>(LAST_CHECK_KEY, 0);
    if (Date.now() - last < CHECK_EVERY_MS) return;
  }
  const result = await findUpdate(context);
  if (result.status === "error") {
    console.error("[pi-token-monitor] vérification des mises à jour :", result.message);
    if (manual) vscode.window.showErrorMessage(`Vérification des mises à jour impossible : ${result.message}`);
    return;
  }
  if (result.status !== "available") {
    if (manual) vscode.window.showInformationMessage(updateMessage(result));
    return;
  }
  const { release, current } = result;
  if (!manual && context.globalState.get<string>(SKIPPED_KEY) === release.version) return;

  const choice = await vscode.window.showInformationMessage(
    `Pi Token Monitor ${release.version} est disponible (installée : ${current}).`,
    "Mettre à jour",
    "Voir les changements",
    "Ignorer cette version",
  );
  if (choice === "Mettre à jour") await installWithNotifications(context, release);
  if (choice === "Voir les changements") void vscode.env.openExternal(vscode.Uri.parse(release.pageUrl));
  if (choice === "Ignorer cette version") await context.globalState.update(SKIPPED_KEY, release.version);
}

/** Phrase de résultat d'une vérification, commune aux notifications et au tableau de bord. */
export function updateMessage(result: UpdateCheck): string {
  switch (result.status) {
    case "upToDate":
      return `Pi Token Monitor est à jour (version ${result.current}).`;
    case "noRelease":
      return "Aucune release publiée trouvée sur GitHub.";
    case "available":
      return `La version ${result.release.version} est disponible (installée : ${result.current}).`;
    case "error":
      return `Vérification impossible : ${result.message}`;
  }
}
