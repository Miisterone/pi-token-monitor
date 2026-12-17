import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

export function dashboardHtml(webview: vscode.Webview, media: vscode.Uri, version: string, theme: string): string {
  const nonce = randomBytes(16).toString("hex");
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "dashboard.css"));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "dashboard.js"));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="fr" data-theme="${theme}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Pi Token Monitor</title>
</head>
<body>
<div id="app" data-version="${version}"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}
