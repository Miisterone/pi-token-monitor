import { execFile } from "node:child_process";
import { relative, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BLOCK_KINDS: Record<string, string[]> = {
  TypeScript: [
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "lexical_declaration",
    "public_field_definition",
  ],
  Tsx: [
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "lexical_declaration",
    "public_field_definition",
  ],
  JavaScript: [
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "class_declaration",
    "lexical_declaration",
  ],
  Python: ["function_definition", "class_definition"],
  CSharp: [
    "method_declaration",
    "constructor_declaration",
    "property_declaration",
    "field_declaration",
    "class_declaration",
    "interface_declaration",
    "struct_declaration",
    "enum_declaration",
    "record_declaration",
  ],
};

const MAX_BLOCK_LINES = 80;
const MAX_TOTAL_LINES = 600;
const DEFAULT_MAX_RESULTS = 15;

interface Match {
  file: string;
  start: number;
  end: number;
  text: string;
}

interface AstGrepMatch {
  file: string;
  text: string;
  range: { start: { line: number }; end: { line: number } };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRules(keyword: string, wholeWord: boolean, caseSensitive: boolean): string {
  const escaped = escapeRegex(keyword);
  const bounded = wholeWord ? `\\b${escaped}\\b` : escaped;
  const regex = caseSensitive ? bounded : `(?i)${bounded}`;
  return Object.entries(BLOCK_KINDS)
    .map(([language, kinds]) =>
      JSON.stringify({
        id: `find-block-${language}`,
        language,
        rule: { any: kinds.map((kind) => ({ kind })), regex },
      }),
    )
    .join("\n---\n");
}

function runAstGrep(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "ast-grep",
      args,
      { cwd, signal, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("ast-grep introuvable. Installer avec : npm install -g @ast-grep/cli"));
          return;
        }
        if (error && !stdout) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

function keepInnermost(matches: Match[]): Match[] {
  return matches.filter(
    (outer) =>
      !matches.some(
        (inner) =>
          inner !== outer &&
          inner.file === outer.file &&
          inner.start >= outer.start &&
          inner.end <= outer.end &&
          inner.end - inner.start < outer.end - outer.start,
      ),
  );
}

function dedupe(matches: Match[]): Match[] {
  const seen = new Set<string>();
  return matches.filter((m) => {
    const key = `${m.file}:${m.start}:${m.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function findBlocks(
  keyword: string,
  searchPath: string,
  cwd: string,
  options: { wholeWord?: boolean; caseSensitive?: boolean; maxResults?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const target = resolve(cwd, searchPath);
  const stdout = await runAstGrep(
    ["scan", "--inline-rules", buildRules(keyword, options.wholeWord ?? false, options.caseSensitive ?? false), "--json=stream", target],
    cwd,
    options.signal,
  );

  const raw: Match[] = stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as AstGrepMatch)
    .map((m) => ({
      file: relative(cwd, resolve(cwd, m.file)) || m.file,
      start: m.range.start.line + 1,
      end: m.range.end.line + 1,
      text: m.text,
    }));

  const matches = keepInnermost(dedupe(raw)).sort(
    (a, b) => a.file.localeCompare(b.file) || a.start - b.start,
  );

  if (matches.length === 0) {
    return `Aucun bloc contenant "${keyword}" dans ${searchPath}.`;
  }

  const output: string[] = [];
  let totalLines = 0;
  let shown = 0;

  for (const m of matches.slice(0, maxResults)) {
    const lines = m.text.split("\n");
    const truncated = lines.length > MAX_BLOCK_LINES;
    const body = truncated ? lines.slice(0, MAX_BLOCK_LINES) : lines;
    if (totalLines + body.length > MAX_TOTAL_LINES) break;

    output.push(`## ${m.file}:${m.start}-${m.end}`);
    output.push(body.join("\n"));
    if (truncated) {
      output.push(
        `[bloc tronqué à ${MAX_BLOCK_LINES} lignes, lire ${m.file} lignes ${m.start + MAX_BLOCK_LINES}-${m.end} si nécessaire]`,
      );
    }
    output.push("");
    totalLines += body.length + 2;
    shown++;
  }

  if (shown < matches.length) {
    output.push(
      `[${shown}/${matches.length} blocs affichés. Préciser le mot-clé ou restreindre le chemin pour voir le reste.]`,
    );
  }

  return output.join("\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "find_block",
    label: "Find block",
    description:
      "Trouve les fonctions, méthodes, classes ou déclarations qui contiennent un mot-clé et renvoie uniquement ces blocs de code, avec fichier et lignes. A utiliser en premier pour localiser du code à modifier, avant grep ou read. Langages : TypeScript, TSX, JavaScript, Python, C#.",
    parameters: Type.Object({
      keyword: Type.String({ description: "Mot-clé exact à chercher (nom de fonction, variable, texte)" }),
      path: Type.Optional(Type.String({ description: "Dossier ou fichier où chercher, par défaut le projet" })),
      wholeWord: Type.Optional(Type.Boolean({ description: "Mot entier uniquement, par défaut false" })),
      caseSensitive: Type.Optional(Type.Boolean({ description: "Respecter la casse, par défaut false" })),
      maxResults: Type.Optional(Type.Number({ description: "Nombre maximum de blocs, par défaut 15" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const text = await findBlocks(params.keyword, params.path ?? ".", ctx.cwd, {
        wholeWord: params.wholeWord,
        caseSensitive: params.caseSensitive,
        maxResults: params.maxResults,
        signal,
      });
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
