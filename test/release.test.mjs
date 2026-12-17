// Tests de la lecture des releases GitHub (sans VS Code). Lancer : npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isNewer, parseRelease } = require("../src/out/release.js");

const download = "https://github.com/Miisterone/pi-token-monitor/releases/download/v0.8.0/pi-token-monitor-0.8.0.vsix";

test("isNewer compare les versions numériquement", () => {
  assert.equal(isNewer("v0.10.0", "0.9.9"), true);
  assert.equal(isNewer("0.4.7", "0.4.7"), false);
  assert.equal(isNewer("0.4.6", "0.4.7"), false);
  assert.equal(isNewer("1.0.0", "0.99.99"), true);
  assert.equal(isNewer("pas-une-version", "0.1.0"), false);
  assert.equal(isNewer("1.0.0-beta", "0.1.0"), false);
});

test("parseRelease garde la version et le .vsix du dépôt", () => {
  const release = parseRelease({
    tag_name: "v0.8.0",
    html_url: "https://github.com/Miisterone/pi-token-monitor/releases/tag/v0.8.0",
    assets: [{ name: "notes.txt", browser_download_url: "x" }, { name: "pi-token-monitor-0.8.0.vsix", browser_download_url: download }],
  });
  assert.deepEqual(release, {
    version: "0.8.0",
    vsixUrl: download,
    pageUrl: "https://github.com/Miisterone/pi-token-monitor/releases/tag/v0.8.0",
  });
});

test("parseRelease refuse un .vsix hébergé ailleurs, une pre-release ou une release sans .vsix", () => {
  const asset = (url) => [{ name: "pi-token-monitor-0.8.0.vsix", browser_download_url: url }];
  assert.equal(parseRelease({ tag_name: "v0.8.0", assets: asset("https://evil.example/pi-token-monitor-0.8.0.vsix") }), null);
  assert.equal(parseRelease({ tag_name: "v0.8.0", prerelease: true, assets: asset(download) }), null);
  assert.equal(parseRelease({ tag_name: "v0.8.0", assets: [] }), null);
  assert.equal(parseRelease(null), null);
});
