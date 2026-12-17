// Lecture des releases GitHub de l'extension, sans dépendance à VS Code (testable avec node --test).

export const REPO = "Miisterone/pi-token-monitor";
export const LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;

export interface Release {
  version: string;
  vsixUrl: string;
  pageUrl: string;
}

function parts(version: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? match.slice(1).map(Number) : null;
}

/** Vrai si `latest` est strictement plus récent que `current`. Une version illisible n'est jamais plus récente. */
export function isNewer(latest: string, current: string): boolean {
  const a = parts(latest);
  const b = parts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/**
 * Extrait la version et le .vsix d'une réponse de l'API `releases/latest`.
 * Le .vsix n'est accepté que s'il est servi depuis les releases du dépôt de l'extension.
 */
export function parseRelease(json: unknown): Release | null {
  if (!json || typeof json !== "object") return null;
  const data = json as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
  if (data.draft || data.prerelease || typeof data.tag_name !== "string" || !parts(data.tag_name)) return null;
  const version = data.tag_name.replace(/^v/, "");
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const vsix = assets.find(
    (a): a is { name: string; browser_download_url: string } =>
      !!a &&
      typeof a.name === "string" &&
      a.name.endsWith(".vsix") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith(DOWNLOAD_PREFIX),
  );
  if (!vsix) return null;
  const pageUrl =
    typeof data.html_url === "string" && data.html_url.startsWith(`https://github.com/${REPO}/`)
      ? data.html_url
      : `https://github.com/${REPO}/releases/latest`;
  return { version, vsixUrl: vsix.browser_download_url, pageUrl };
}
