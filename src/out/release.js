"use strict";
// Lecture des releases GitHub de l'extension, sans dépendance à VS Code (testable avec node --test).
Object.defineProperty(exports, "__esModule", { value: true });
exports.LATEST_RELEASE_URL = exports.REPO = void 0;
exports.isNewer = isNewer;
exports.parseRelease = parseRelease;
exports.REPO = "Miisterone/pi-token-monitor";
exports.LATEST_RELEASE_URL = `https://api.github.com/repos/${exports.REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${exports.REPO}/releases/download/`;
function parts(version) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
    return match ? match.slice(1).map(Number) : null;
}
/** Vrai si `latest` est strictement plus récent que `current`. Une version illisible n'est jamais plus récente. */
function isNewer(latest, current) {
    const a = parts(latest);
    const b = parts(current);
    if (!a || !b)
        return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i])
            return a[i] > b[i];
    }
    return false;
}
/**
 * Extrait la version et le .vsix d'une réponse de l'API `releases/latest`.
 * Le .vsix n'est accepté que s'il est servi depuis les releases du dépôt de l'extension.
 */
function parseRelease(json) {
    if (!json || typeof json !== "object")
        return null;
    const data = json;
    if (data.draft || data.prerelease || typeof data.tag_name !== "string" || !parts(data.tag_name))
        return null;
    const version = data.tag_name.replace(/^v/, "");
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const vsix = assets.find((a) => !!a &&
        typeof a.name === "string" &&
        a.name.endsWith(".vsix") &&
        typeof a.browser_download_url === "string" &&
        a.browser_download_url.startsWith(DOWNLOAD_PREFIX));
    if (!vsix)
        return null;
    const pageUrl = typeof data.html_url === "string" && data.html_url.startsWith(`https://github.com/${exports.REPO}/`)
        ? data.html_url
        : `https://github.com/${exports.REPO}/releases/latest`;
    return { version, vsixUrl: vsix.browser_download_url, pageUrl };
}
