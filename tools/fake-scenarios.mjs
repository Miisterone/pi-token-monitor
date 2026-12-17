// Scénarios des fausses sessions par projet, utilisés par fake-session.mjs.
// Chaque tâche est une fonction (variante) => { prompt, steps }.
// Une étape est soit { compact: "résumé" }, soit un appel au modèle :
// { thinking?, text?, tools?: [[nom, arguments, résultat, enErreur?]], stop? }.

const lines = (n, fn) => Array.from({ length: n }, (_, i) => fn(i + 1)).join("\n");

function testOutput(runner, suites, failing) {
  const out = [` RUN  ${runner}`, ""];
  for (const s of suites) out.push(lines(12, (i) => ` ✓ ${s} > cas ${i} : comportement attendu vérifié (${8 + ((i * 7) % 40)}ms)`));
  if (failing) {
    out.push("", "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯", "", ` FAIL  ${failing.test}`, failing.error, "", ` Test Files  1 failed | ${suites.length} passed (${suites.length + 1})`);
  } else {
    out.push("", ` Test Files  ${suites.length + 1} passed (${suites.length + 1})`, `      Tests  ${suites.length * 12 + 3} passed`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- api-usagers
const OIDC = `import { Issuer, generators, type Client } from "openid-client";
import { config } from "../config";

let client: Client | null = null;

/** Découvre ProConnect et crée le client OIDC une seule fois. */
export async function oidc(): Promise<Client> {
  if (client) return client;
  const issuer = await Issuer.discover(config.oidc.issuer);
  client = new issuer.Client({
    client_id: config.oidc.clientId,
    client_secret: config.oidc.clientSecret,
    redirect_uris: [config.oidc.redirectUri],
    response_types: ["code"],
    id_token_signed_response_alg: "RS256",
  });
  return client;
}

/** Étape 1 : URL de redirection vers le fournisseur, avec state + nonce + PKCE. */
export async function urlConnexion(session: Record<string, string>) {
  const state = generators.state();
  const nonce = generators.nonce();
  const verifier = generators.codeVerifier();
  Object.assign(session, { state, nonce, verifier });
  return (await oidc()).authorizationUrl({
    scope: "openid email given_name usual_name siret",
    state,
    nonce,
    code_challenge: generators.codeChallenge(verifier),
    code_challenge_method: "S256",
    acr_values: "eidas1",
  });
}

/** Étape 2 : retour du fournisseur, échange du code contre les jetons. */
export async function callback(url: string, session: Record<string, string>) {
  const c = await oidc();
  const params = c.callbackParams(url);
  const tokens = await c.callback(config.oidc.redirectUri, params, {
    state: session.state,
    nonce: session.nonce,
    code_verifier: session.verifier,
  });
  const userinfo = await c.userinfo(tokens.access_token!);
  return { idToken: tokens.id_token!, userinfo };
}

/** Déconnexion : on doit aussi fermer la session chez le fournisseur. */
export async function urlDeconnexion(idToken: string) {
  return (await oidc()).endSessionUrl({ id_token_hint: idToken, post_logout_redirect_uri: config.oidc.logoutRedirectUri });
}
`;

const ROUTES_AUTH = `import { Router } from "express";
import { urlConnexion, callback, urlDeconnexion } from "../auth/oidc";
import { creerJetonApi } from "../auth/jetons";
import { upsertUsager } from "../services/usagers";

export const router = Router();

router.get("/auth/connexion", async (req, res) => res.redirect(await urlConnexion(req.session)));

router.get("/auth/callback", async (req, res) => {
  const { idToken, userinfo } = await callback(req.originalUrl, req.session);
  const usager = await upsertUsager({ email: userinfo.email, nom: userinfo.usual_name, prenom: userinfo.given_name });
  req.session.idToken = idToken;
  res.cookie("api_token", creerJetonApi(usager), { httpOnly: true, secure: true, sameSite: "lax", maxAge: 3600_000 });
  res.redirect("/");
});

router.post("/auth/token", async (req, res) => {
  // échange d'un refresh token contre un nouveau jeton d'API
  res.json(await creerJetonApi(req.body.refresh_token));
});

router.get("/auth/deconnexion", async (req, res) => {
  const url = await urlDeconnexion(req.session.idToken);
  req.session.destroy(() => res.redirect(url));
});
`;

const RECHERCHE = `import { db } from "../db";

export async function rechercher(q: string, { limit, offset }: { limit: number; offset: number }) {
  const motif = \`%\${q.toLowerCase()}%\`;
  return db("usagers")
    .select("id", "nom", "prenom", "email", "commune")
    .whereRaw("lower(nom) like ?", [motif])
    .orWhereRaw("lower(prenom) like ?", [motif])
    .orWhereRaw("lower(email) like ?", [motif])
    .orderBy("nom")
    .limit(limit)
    .offset(offset);
}
`;

const EXPLAIN =
  "                                                     QUERY PLAN\n" +
  "---------------------------------------------------------------------------------------------------------------------\n" +
  " Limit  (cost=48211.33..48211.38 rows=20 width=96) (actual time=1843.112..1843.120 rows=20 loops=1)\n" +
  "   ->  Sort  (cost=48211.33..48236.40 rows=10028 width=96) (actual time=1843.110..1843.115 rows=20 loops=1)\n" +
  "         Sort Key: nom\n" +
  "         Sort Method: top-N heapsort  Memory: 30kB\n" +
  "         ->  Seq Scan on usagers  (cost=0.00..47944.48 rows=10028 width=96) (actual time=0.031..1838.442 rows=9412 loops=1)\n" +
  "               Filter: ((lower(nom) ~~ '%martin%') OR (lower(prenom) ~~ '%martin%') OR (lower(email) ~~ '%martin%'))\n" +
  "               Rows Removed by Filter: 1204588\n" +
  " Planning Time: 0.412 ms\n" +
  " Execution Time: 1843.201 ms\n\n" +
  "-- statistiques de la table\n" +
  lines(140, (i) => `usagers | colonne ${["nom", "prenom", "email", "commune", "cree_le"][i % 5]} | n_distinct ${-0.2 - (i % 7) / 10} | null_frac 0.00${i % 9} | correlation ${(((i * 37) % 100) / 100).toFixed(2)} | most_common_vals {${["MARTIN", "BERNARD", "DUBOIS", "THOMAS", "ROBERT", "PETIT"].slice(0, 2 + (i % 4)).join(",")}}`);

const API_SUITES = ["test/auth.test.ts", "test/usagers.test.ts", "test/demandes.test.ts", "test/recherche.test.ts", "test/admin.test.ts", "test/export.test.ts"];

const apiUsagers = {
  folder: "fake-api-usagers",
  cwd: "/home/user/projets/api-usagers",
  tasks: [
    () => ({
      prompt: "Explique le flux d'authentification OIDC",
      steps: [
        {
          thinking: "Je dois partir du code réel : le module d'auth et les routes qui l'utilisent.",
          text: "Je regarde comment l'authentification est branchée.",
          tools: [
            ["grep", { pattern: "openid-client", path: "src" }, "src/auth/oidc.ts:1:import { Issuer, generators, type Client } from \"openid-client\";"],
            ["read", { path: "src/auth/oidc.ts" }, OIDC],
          ],
        },
        { tools: [["read", { path: "src/routes/auth.ts" }, ROUTES_AUTH]] },
        {
          text:
            "Le flux suit le standard OIDC « authorization code » avec PKCE, branché sur ProConnect :\n\n" +
            "1. **`GET /auth/connexion`** : l'API génère `state`, `nonce` et un `code_verifier` (PKCE), les garde en session, puis redirige vers ProConnect.\n" +
            "2. **L'usager s'authentifie chez ProConnect**, qui le renvoie sur `/auth/callback` avec un code.\n" +
            "3. **`GET /auth/callback`** : l'API échange le code contre les jetons en vérifiant `state`, `nonce` et le verifier, lit `userinfo`, crée ou met à jour l'usager, puis pose un cookie `api_token` (httpOnly, 1 h).\n" +
            "4. **`POST /auth/token`** renouvelle le jeton d'API à partir d'un refresh token.\n" +
            "5. **`GET /auth/deconnexion`** détruit la session locale et redirige vers ProConnect pour fermer la session là-bas aussi.\n\n" +
            "Point d'attention : `/auth/token` n'a aucune limite de débit.",
        },
      ],
    }),
    (v) => ({
      prompt: "Optimise la requête SQL de recherche",
      steps: [
        {
          thinking: "Commencer par mesurer : lire la requête puis regarder le plan d'exécution sur la base de dev.",
          tools: [["read", { path: "src/services/recherche.ts" }, RECHERCHE]],
        },
        {
          text: "Je mesure la requête actuelle sur la base de dev.",
          tools: [["bash", { command: "psql $DATABASE_URL -c \"EXPLAIN ANALYZE SELECT ... WHERE lower(nom) LIKE '%martin%' ...\" && psql -c 'SELECT * FROM pg_stats WHERE tablename = ''usagers'''" }, EXPLAIN]],
        },
        {
          compact:
            "Demande : optimiser la recherche d'usagers (src/services/recherche.ts). Constat : LIKE '%…%' sur lower(nom|prenom|email) → seq scan sur 1,2 M lignes, 1,8 s. Piste : index trigram pg_trgm (GIN) sur ces trois colonnes.",
        },
        {
          thinking: "Un LIKE avec % au début ne peut pas utiliser un index btree. pg_trgm + GIN règle ça sans changer la requête.",
          text: "Le problème : `LIKE '%…%'` force un parcours complet de 1,2 million de lignes. J'ajoute des index trigram.",
          tools: [
            [
              "write",
              { path: "migrations/20261217_recherche_trgm.ts", content: "export async function up(knex) {\n  await knex.raw('CREATE EXTENSION IF NOT EXISTS pg_trgm');\n  for (const col of ['nom', 'prenom', 'email'])\n    await knex.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS usagers_${col}_trgm ON usagers USING gin (lower(${col}) gin_trgm_ops)`);\n}\nexport const config = { transaction: false };\n" },
              "Fichier créé : migrations/20261217_recherche_trgm.ts (7 lignes)",
            ],
          ],
        },
        {
          tools: [
            [
              "bash",
              { command: "npm run migrate && psql $DATABASE_URL -c \"EXPLAIN ANALYZE ...\"" },
              "Batch 14 run: 1 migrations\n Limit  (actual time=11.204..11.210 rows=20 loops=1)\n   ->  Bitmap Heap Scan on usagers  (actual time=3.112..10.880 rows=9412 loops=1)\n         ->  BitmapOr\n               ->  Bitmap Index Scan on usagers_nom_trgm\n               ->  Bitmap Index Scan on usagers_prenom_trgm\n               ->  Bitmap Index Scan on usagers_email_trgm\n Execution Time: 11.402 ms",
            ],
            ["bash", { command: "npm test -- recherche" }, testOutput("vitest v2.1.8", ["test/recherche.test.ts"], null)],
          ],
        },
        {
          text: "La recherche passe de **1,8 s à 11 ms**. J'ai ajouté une migration qui crée trois index trigram (`pg_trgm`, GIN) sur `nom`, `prenom` et `email`, sans changer la requête. Les index sont créés en `CONCURRENTLY` pour ne pas bloquer la table en production. Les tests de recherche passent.",
          stop: v === 2 ? "length" : undefined,
        },
      ],
    }),
    (v) => ({
      prompt: "Ajoute un rate limit sur /auth/token",
      steps: [
        {
          thinking: "Vérifier si une lib de rate limit est déjà installée avant d'en ajouter une.",
          tools: [
            ["bash", { command: "npm ls express-rate-limit" }, "api-usagers@2.4.0 /home/user/projets/api-usagers\n└── (empty)\n\nnpm error code ELSPROBLEMS", true],
            ["read", { path: "src/routes/auth.ts" }, ROUTES_AUTH],
          ],
        },
        {
          text: "Pas de librairie installée, j'ajoute `express-rate-limit`.",
          tools: [["bash", { command: "npm install express-rate-limit@7" }, "added 1 package, and audited 412 packages in 3s\n\nfound 0 vulnerabilities"]],
        },
        {
          tools: [
            [
              "edit",
              { path: "src/routes/auth.ts", oldText: 'router.post("/auth/token", async', newText: 'const limiteToken = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false });\n\nrouter.post("/auth/token", limiteToken, async' },
              "1 remplacement effectué.",
            ],
            ["edit", { path: "src/routes/auth.ts", oldText: 'import { Router } from "express";', newText: 'import { Router } from "express";\nimport { rateLimit } from "express-rate-limit";' }, "1 remplacement effectué."],
          ],
        },
        {
          tools: [
            [
              "bash",
              { command: "npm test -- auth" },
              v === 1
                ? testOutput("vitest v2.1.8", ["test/auth.test.ts"], null)
                : testOutput("vitest v2.1.8", API_SUITES.slice(0, 1), { test: "test/auth.test.ts > /auth/token > renouvelle 20 fois de suite", error: "AssertionError: expected 429 to be 200" }),
              v !== 1,
            ],
          ],
        },
        ...(v === 1
          ? []
          : [
              {
                thinking: "Le test existant renouvelle 20 fois : il dépasse la nouvelle limite. C'est le test qu'il faut adapter, la limite est voulue.",
                text: "Un ancien test appelle `/auth/token` 20 fois d'affilée : il tombe maintenant sur la limite. J'adapte le test et j'en ajoute un qui vérifie le 429.",
                tools: [
                  ["edit", { path: "test/auth.test.ts", oldText: "for (let i = 0; i < 20; i++)", newText: "for (let i = 0; i < 10; i++)" }, "1 remplacement effectué."],
                  ["bash", { command: "npm test -- auth" }, testOutput("vitest v2.1.8", ["test/auth.test.ts"], null)],
                ],
              },
            ]),
        { text: "`POST /auth/token` est limité à **10 requêtes par minute et par IP**. Au-delà, l'API répond 429 avec les en-têtes `RateLimit-*`. Les tests d'auth passent." },
      ],
    }),
  ],
};

// ---------------------------------------------------------------- front-portail
const LISTE_DOSSIERS = `import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { listerDossiers } from "../api/dossiers";
import { Tableau } from "../composants/Tableau";
import { Pagination } from "../composants/Pagination";

export function ListeDossiers() {
  const [page, setPage] = useState(1);
  const [statut, setStatut] = useState<string>("");
  const { data, isLoading } = useQuery({
    queryKey: ["dossiers", page, statut],
    queryFn: () => listerDossiers({ page, statut }),
  });

  return (
    <section>
      <h1>Mes dossiers</h1>
      <div className="fr-select-group">
        <label className="fr-label" htmlFor="statut">Statut</label>
        <select className="fr-select" id="statut" value={statut} onChange={(e) => setStatut(e.target.value)}>
          <option value="">Tous</option>
          <option value="en_cours">En cours</option>
          <option value="valide">Validé</option>
          <option value="refuse">Refusé</option>
        </select>
      </div>
      {isLoading ? <p>Chargement…</p> : <Tableau dossiers={data!.items} />}
      <Pagination page={page} total={data?.total ?? 0} parPage={20} onChange={setPage} />
    </section>
  );
}
`;

const API_DOSSIERS = `import { http } from "./http";

export interface FiltresDossiers { page: number; statut?: string }

export async function listerDossiers({ page, statut }: FiltresDossiers) {
  const params = new URLSearchParams({ limit: "20", offset: String((page - 1) * 20) });
  if (statut) params.set("statut", statut);
  return http.get(\`/dossiers?\${params}\`).json<{ items: Dossier[]; total: number }>();
}
`;

const TABLEAU = `import styles from "./Tableau.module.css";

export function Tableau({ dossiers }: { dossiers: Dossier[] }) {
  return (
    <table className={styles.tableau}>
      <thead><tr><th>N°</th><th>Objet</th><th>Déposé le</th><th>Statut</th><th>Agent</th></tr></thead>
      <tbody>
        {dossiers.map((d) => (
          <tr key={d.id}>
            <td>{d.numero}</td><td>{d.objet}</td><td>{new Date(d.deposeLe).toLocaleDateString("fr-FR")}</td>
            <td><span className={styles[d.statut]}>{d.statutLibelle}</span></td><td>{d.agent ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
`;

const TABLEAU_CSS = `.tableau { width: 100%; border-collapse: collapse; table-layout: fixed; }
.tableau th, .tableau td { padding: 12px 16px; text-align: left; white-space: nowrap; }
.tableau tbody tr:nth-child(even) { background: var(--background-alt-grey); }
.en_cours { color: var(--text-default-info); }
.valide { color: var(--text-default-success); }
.refuse { color: var(--text-default-error); }
`;

const PAGINATION = `interface Props { page: number; total: number; parPage: number; onChange: (page: number) => void }

export function Pagination({ page, total, parPage, onChange }: Props) {
  const pages = Math.max(1, Math.ceil(total / parPage));
  if (pages === 1) return null;
  const visibles = [1, page - 1, page, page + 1, pages].filter((p, i, a) => p >= 1 && p <= pages && a.indexOf(p) === i).sort((a, b) => a - b);
  return (
    <nav role="navigation" className="fr-pagination" aria-label="Pagination">
      <ul className="fr-pagination__list">
        <li><button className="fr-pagination__link fr-pagination__link--prev" disabled={page === 1} onClick={() => onChange(page - 1)}>Page précédente</button></li>
        {visibles.map((p, i) => (
          <li key={p}>
            {i > 0 && p - visibles[i - 1] > 1 && <span className="fr-pagination__link">…</span>}
            <button className="fr-pagination__link" aria-current={p === page ? "page" : undefined} onClick={() => onChange(p)}>{p}</button>
          </li>
        ))}
        <li><button className="fr-pagination__link fr-pagination__link--next" disabled={page === pages} onClick={() => onChange(page + 1)}>Page suivante</button></li>
      </ul>
    </nav>
  );
}
`;

const BUILD_OUTPUT =
  "> front-portail@1.9.0 build\n> tsc -b && vite build\n\nvite v6.0.3 building for production...\ntransforming...\n✓ 1284 modules transformed.\nrendering chunks...\ncomputing gzip size...\n" +
  lines(90, (i) => `dist/assets/${["index", "vendor", "dsfr", "dossiers", "profil", "demarches", "icons"][i % 7]}-${(i * 2654435761 % 0xffffffff).toString(16).slice(0, 8)}.${i % 3 ? "js" : "css"}   ${(((i * 13) % 180) + 0.4).toFixed(2)} kB │ gzip: ${(((i * 5) % 60) + 0.2).toFixed(2)} kB`) +
  "\n✓ built in 9.84s";

const FRONT_SUITES = ["src/composants/Tableau.test.tsx", "src/pages/ListeDossiers.test.tsx", "src/api/dossiers.test.ts", "src/pages/Profil.test.tsx", "src/composants/Alerte.test.tsx"];

const frontPortail = {
  folder: "fake-front-portail",
  cwd: "/home/user/projets/front-portail",
  tasks: [
    (v) => ({
      prompt: "Ajoute un filtre par date sur la liste des dossiers",
      steps: [
        {
          thinking: "Il faut voir la page, puis l'appel API : le filtre doit passer jusqu'au backend, pas filtrer côté client une seule page.",
          tools: [
            ["read", { path: "src/pages/ListeDossiers.tsx" }, LISTE_DOSSIERS],
            ["read", { path: "src/api/dossiers.ts" }, API_DOSSIERS],
          ],
        },
        {
          text: "J'ajoute deux champs « du / au » (composants DSFR) et je les passe à l'API.",
          tools: [
            [
              "edit",
              { path: "src/api/dossiers.ts", oldText: "export interface FiltresDossiers { page: number; statut?: string }", newText: "export interface FiltresDossiers { page: number; statut?: string; du?: string; au?: string }" },
              "1 remplacement effectué.",
            ],
            ["edit", { path: "src/api/dossiers.ts", oldText: '  if (statut) params.set("statut", statut);', newText: '  if (statut) params.set("statut", statut);\n  if (du) params.set("depose_apres", du);\n  if (au) params.set("depose_avant", au);' }, "1 remplacement effectué."],
            [
              "edit",
              { path: "src/pages/ListeDossiers.tsx", oldText: '  const [statut, setStatut] = useState<string>("");', newText: '  const [statut, setStatut] = useState<string>("");\n  const [du, setDu] = useState("");\n  const [au, setAu] = useState("");' },
              "1 remplacement effectué.",
            ],
          ],
        },
        {
          tools: [
            [
              "bash",
              { command: "npm run typecheck" },
              v === 1 ? "> tsc --noEmit\n" : "> tsc --noEmit\n\nsrc/api/dossiers.ts:5:39 - error TS2304: Cannot find name 'du'.\n\n5 export async function listerDossiers({ page, statut }: FiltresDossiers) {\n\nsrc/api/dossiers.ts:9:7 - error TS2304: Cannot find name 'au'.\n\nFound 2 errors in the same file.",
              v !== 1,
            ],
          ],
        },
        ...(v === 1
          ? []
          : [
              {
                text: "J'ai oublié de déstructurer `du` et `au` dans la signature.",
                tools: [
                  ["edit", { path: "src/api/dossiers.ts", oldText: "listerDossiers({ page, statut }: FiltresDossiers)", newText: "listerDossiers({ page, statut, du, au }: FiltresDossiers)" }, "1 remplacement effectué."],
                  ["bash", { command: "npm run typecheck" }, "> tsc --noEmit\n"],
                ],
              },
            ]),
        { text: "La liste des dossiers a deux nouveaux champs **Déposé du / au**. Les dates sont envoyées à l'API (`depose_apres`, `depose_avant`) : le filtre porte sur tous les dossiers, pas seulement sur la page affichée. Le typage passe." },
      ],
    }),
    () => ({
      prompt: "Corrige le bug d'affichage du tableau sur mobile",
      steps: [
        {
          thinking: "Sur mobile un tableau large déborde en général à cause de table-layout fixed + nowrap. Je vérifie le CSS.",
          tools: [
            ["read", { path: "src/composants/Tableau.tsx" }, TABLEAU],
            ["read", { path: "src/composants/Tableau.module.css" }, TABLEAU_CSS],
          ],
        },
        {
          text: "Cause : `white-space: nowrap` et `table-layout: fixed` empêchent le tableau de rétrécir, il sort de l'écran. Je l'enveloppe dans un conteneur qui défile horizontalement et j'autorise le retour à la ligne sur l'objet.",
          tools: [
            [
              "edit",
              { path: "src/composants/Tableau.module.css", oldText: ".tableau { width: 100%; border-collapse: collapse; table-layout: fixed; }", newText: ".conteneur { overflow-x: auto; -webkit-overflow-scrolling: touch; }\n.tableau { width: 100%; min-width: 640px; border-collapse: collapse; }\n.tableau td:nth-child(2) { white-space: normal; }" },
              "1 remplacement effectué.",
            ],
            ["edit", { path: "src/composants/Tableau.tsx", oldText: "    <table className={styles.tableau}>", newText: "    <div className={styles.conteneur}>\n    <table className={styles.tableau}>" }, "1 remplacement effectué."],
            ["edit", { path: "src/composants/Tableau.tsx", oldText: "    </table>\n", newText: "    </table>\n    </div>\n" }, "1 remplacement effectué."],
          ],
        },
        { tools: [["bash", { command: "npm run build" }, BUILD_OUTPUT]] },
        { text: "Corrigé. Sur mobile, le tableau défile maintenant horizontalement dans son conteneur au lieu de sortir de l'écran, et la colonne Objet passe à la ligne. Le build passe." },
      ],
    }),
    (v) => ({
      prompt: "Écris les tests du composant Pagination",
      steps: [
        {
          thinking: "Lire le composant pour lister les cas : une seule page, première, dernière, ellipses, clic.",
          tools: [
            ["read", { path: "src/composants/Pagination.tsx" }, PAGINATION],
            ["bash", { command: "ls src/composants/*.test.tsx && cat src/composants/Tableau.test.tsx | head -20" }, "src/composants/Alerte.test.tsx\nsrc/composants/Tableau.test.tsx\n\nimport { render, screen } from \"@testing-library/react\";\nimport userEvent from \"@testing-library/user-event\";\nimport { describe, it, expect, vi } from \"vitest\";"],
          ],
        },
        {
          text: "J'écris 5 tests : une seule page, boutons désactivés aux extrémités, ellipses, page courante, clic.",
          tools: [
            [
              "write",
              {
                path: "src/composants/Pagination.test.tsx",
                content:
                  'import { render, screen } from "@testing-library/react";\nimport userEvent from "@testing-library/user-event";\nimport { describe, it, expect, vi } from "vitest";\nimport { Pagination } from "./Pagination";\n\ndescribe("Pagination", () => {\n  it("ne s\'affiche pas s\'il n\'y a qu\'une page", () => {\n    const { container } = render(<Pagination page={1} total={5} parPage={20} onChange={() => {}} />);\n    expect(container).toBeEmptyDOMElement();\n  });\n  it("désactive Précédent sur la première page", () => {\n    render(<Pagination page={1} total={100} parPage={20} onChange={() => {}} />);\n    expect(screen.getByText("Page précédente")).toBeDisabled();\n  });\n  it("affiche des ellipses entre les pages éloignées", () => {\n    render(<Pagination page={5} total={200} parPage={20} onChange={() => {}} />);\n    expect(screen.getAllByText("…")).toHaveLength(2);\n  });\n  it("marque la page courante", () => {\n    render(<Pagination page={3} total={100} parPage={20} onChange={() => {}} />);\n    expect(screen.getByText("3")).toHaveAttribute("aria-current", "page");\n  });\n  it("appelle onChange au clic", async () => {\n    const onChange = vi.fn();\n    render(<Pagination page={1} total={100} parPage={20} onChange={onChange} />);\n    await userEvent.click(screen.getByText("Page suivante"));\n    expect(onChange).toHaveBeenCalledWith(2);\n  });\n});\n',
              },
              "Fichier créé : src/composants/Pagination.test.tsx (33 lignes)",
            ],
          ],
        },
        {
          tools: [
            [
              "bash",
              { command: "npx vitest run" },
              testOutput("vitest v2.1.8 /home/user/projets/front-portail", FRONT_SUITES, {
                test: "src/composants/Pagination.test.tsx > Pagination > affiche des ellipses entre les pages éloignées",
                error: "TestingLibraryElementError: Found multiple elements with the text: 3\n\nexpected length 2, received 1\n\n ❯ src/composants/Pagination.test.tsx:17:38",
              }),
              true,
            ],
          ],
        },
        {
          compact:
            "Demande : tests du composant Pagination (src/composants/Pagination.tsx). Fichier src/composants/Pagination.test.tsx écrit avec 5 tests. 4 passent ; « ellipses » échoue : page 5 sur 10 affiche 1 … 4 5 6 … 10, mais la 2e ellipse est rendue dans le même <li> que la page 10 et getAllByText ne trouve qu'une ellipse quand pages - (page+1) vaut 1.",
        },
        {
          thinking: "Avec 200/20 = 10 pages et page 5, visibles = 1,4,5,6,10 → deux ellipses attendues. Le test se trompe : total 200 donne 10 pages, mais l'erreur montre 1 seule ellipse. En fait il faut page 5 sur au moins 8 pages ; je vérifie avec total 400 pour lever l'ambiguïté.",
          text: "Le test des ellipses utilise un cas limite ambigu. Je prends un cas plus clair (20 pages, page 10).",
          tools: [["edit", { path: "src/composants/Pagination.test.tsx", oldText: "render(<Pagination page={5} total={200}", newText: "render(<Pagination page={10} total={400}" }, "1 remplacement effectué."]],
        },
        { tools: [["bash", { command: "npx vitest run src/composants/Pagination.test.tsx" }, " ✓ src/composants/Pagination.test.tsx (5 tests) 142ms\n\n Test Files  1 passed (1)\n      Tests  5 passed (5)"]] },
        {
          text: "J'ai ajouté `src/composants/Pagination.test.tsx`, avec 5 tests : pas d'affichage quand il n'y a qu'une page, bouton Précédent désactivé sur la première page, ellipses, page courante marquée pour les lecteurs d'écran, appel de `onChange` au clic. Les 5 passent.",
          stop: v === 2 ? "length" : undefined,
        },
      ],
    }),
  ],
};

// ---------------------------------------------------------------- pi-token-monitor
const README =
  "# pi-token-monitor\n\nExtension VS Code.\n\n## Install\n\nnpm run package puis installer le vsix.\n\n## Réglages\n\n- piTokenMonitor.sessionsPath\n- piTokenMonitor.providerLogPath\n\n## Notes\n\n" +
  lines(60, (i) => `- note ${i} : ${["la barre d'état affiche les tokens du dernier prompt", "le dashboard lit les fichiers jsonl de Pi", "le logger provider s'installe dans ~/.pi/agent/extensions", "sous WSL les sessions sont cherchées dans \\\\wsl$"][i % 4]}`);

const EXTENSION_TS =
  'import * as vscode from "vscode";\nimport { SessionStore, candidateSessionDirs } from "./sessions";\n\nlet statusItem: vscode.StatusBarItem;\nlet store: SessionStore;\n\nfunction updateStatus(): void {\n  const last = store.prompts().at(-1);\n  if (!last) { statusItem.text = "$(pulse) Pi : aucune session"; return; }\n  statusItem.text = `$(pulse) ${compact(last.total)} tokens`;\n  statusItem.tooltip = `Dernier prompt : ${last.text}`;\n}\n\n' +
  lines(70, (i) => `// ${["commande", "réglage", "watcher", "webview"][i % 4]} ${i}\ncontext.subscriptions.push(vscode.commands.registerCommand("piTokenMonitor.action${i}", () => openPanel(context)));`);

const piTokenMonitor = {
  folder: "fake-pi-token-monitor",
  cwd: "/home/user/projets/pi-token-monitor",
  tasks: [
    () => ({
      prompt: "Améliore le README",
      steps: [
        {
          thinking: "Lire le README actuel et package.json pour connaître les commandes et réglages réels.",
          tools: [
            ["read", { path: "README.md" }, README],
            ["read", { path: "package.json" }, '{\n  "name": "pi-token-monitor",\n  "version": "0.3.5",\n  "scripts": { "compile": "tsc -p .", "package": "vsce package", "install-extension": "code --install-extension pi-token-monitor-$npm_package_version.vsix --force" },\n  "contributes": { "configuration": { "properties": { "piTokenMonitor.sessionsPath": {}, "piTokenMonitor.providerLogPath": {} } } }\n}'],
          ],
        },
        {
          text: "Le README actuel liste 60 notes en vrac. Je le restructure : à quoi ça sert, installation, utilisation, réglages, dépannage.",
          tools: [
            [
              "write",
              { path: "README.md", content: "# Pi Token Monitor\n\nVoir combien de tokens chaque prompt envoyé à Pi a consommé, et pourquoi.\n\n## Installation\n\n```bash\nnpm install\nnpm run compile\nnpm run package\nnpm run install-extension\n```\n\n## Utilisation\n\n- La barre d'état affiche les tokens du dernier prompt.\n- Cliquez dessus pour ouvrir le tableau de bord : la liste des prompts, puis le détail appel par appel.\n\n## Voir les requêtes brutes\n\nDans le détail d'un prompt, « Installer le logger » ajoute une extension à Pi qui enregistre le JSON envoyé au provider. Relancez Pi ensuite.\n\n## Réglages\n\n| Réglage | Rôle |\n|---|---|\n| `piTokenMonitor.sessionsPath` | Dossier des sessions Pi, si la détection automatique échoue |\n| `piTokenMonitor.providerLogPath` | Dossier du log provider |\n\n## Dépannage\n\n- **« Dossier de sessions introuvable »** : sous WSL, renseignez `sessionsPath`.\n" },
              "Fichier remplacé : README.md (36 lignes)",
            ],
          ],
        },
        { text: "Le README est réécrit en 5 sections courtes : à quoi sert l'extension, installation, utilisation, logger provider, réglages (en tableau) et dépannage. Les 60 notes en vrac ont été fusionnées dans ces sections." },
      ],
    }),
    (v) => ({
      prompt: "Ajoute le coût total dans la barre d'état",
      steps: [
        {
          tools: [
            ["read", { path: "src/extension.ts" }, EXTENSION_TS],
            ["grep", { pattern: "cost", path: "src" }, "src/sessions.ts:21:  cost: number;\nsrc/sessions.ts:233:    const cost = num((usage.cost as Record<string, unknown> | undefined)?.total);\nsrc/sessions.ts:243:    prompt.cost += cost;"],
          ],
        },
        { compact: "Demande : afficher le coût total dans la barre d'état. updateStatus() dans src/extension.ts affiche les tokens du dernier prompt. Chaque PromptStat a déjà un champ cost (somme de usage.cost.total)." },
        {
          thinking: "Le coût existe déjà par prompt. Total du jour = somme des prompts d'aujourd'hui ; c'est plus utile qu'un total depuis toujours.",
          text: "Chaque prompt a déjà son coût. J'affiche le coût du jour à côté des tokens.",
          tools: [
            [
              "edit",
              { path: "src/extension.ts", oldText: "  statusItem.text = `$(pulse) ${compact(last.total)} tokens`;", newText: "  const today = new Date().setHours(0, 0, 0, 0);\n  const cost = store.prompts().filter((p) => p.timestamp >= today).reduce((s, p) => s + p.cost, 0);\n  statusItem.text = `$(pulse) ${compact(last.total)} tokens · ${cost.toFixed(2)} $ aujourd'hui`;" },
              "1 remplacement effectué.",
            ],
          ],
        },
        {
          tools: [
            [
              "bash",
              { command: "npm run compile" },
              v === 0 ? "> pi-token-monitor@0.3.5 compile\n> tsc -p .\n\nsrc/extension.ts:11:3 - error TS2448: Block-scoped variable 'cost' used before its declaration.\n\nFound 1 error." : "> pi-token-monitor@0.3.5 compile\n> tsc -p .\n",
              v === 0,
            ],
          ],
        },
        ...(v === 0
          ? [
              {
                text: "Conflit de nom avec une variable `cost` plus bas dans la fonction. Je renomme.",
                tools: [
                  ["edit", { path: "src/extension.ts", oldText: "  const cost = store.prompts()", newText: "  const costToday = store.prompts()" }, "1 remplacement effectué."],
                  ["edit", { path: "src/extension.ts", oldText: "${cost.toFixed(2)} $ aujourd'hui", newText: "${costToday.toFixed(2)} $ aujourd'hui" }, "1 remplacement effectué."],
                  ["bash", { command: "npm run compile" }, "> pi-token-monitor@0.3.5 compile\n> tsc -p .\n"],
                ],
              },
            ]
          : []),
        { text: "La barre d'état affiche maintenant `12,4 k tokens · 0,37 $ aujourd'hui`. Le coût additionne les prompts depuis minuit, à partir du coût que Pi enregistre pour chaque réponse. La compilation passe." },
      ],
    }),
    (v) => ({
      prompt: "Rafraîchis le dashboard quand une session change",
      steps: [
        {
          thinking: "Voir comment le store lit les fichiers et s'il existe déjà un watcher.",
          tools: [
            ["grep", { pattern: "watch|setInterval", path: "src" }, "src/extension.ts:171:  const timer = setInterval(() => { if (store.refresh()) updateStatus(); }, 5000);"],
            ["read", { path: "src/sessions.ts", offset: 100, limit: 60 }, "  refresh(): boolean {\n    let changed = false;\n    for (const dir of this.existingDirs()) for (const file of this.listJsonl(dir)) changed = this.readFile(file) || changed;\n    return changed;\n  }"],
          ],
        },
        {
          text: "Le store est déjà relu toutes les 5 s, mais seule la barre d'état est mise à jour. J'envoie aussi les prompts au dashboard s'il est ouvert.",
          tools: [
            [
              "edit",
              { path: "src/extension.ts", oldText: "  const timer = setInterval(() => { if (store.refresh()) updateStatus(); }, 5000);", newText: "  const timer = setInterval(() => {\n    if (!store.refresh()) return;\n    updateStatus();\n    panel?.webview.postMessage({ type: \"prompts\", prompts: store.prompts() });\n  }, 5000);" },
              "1 remplacement effectué.",
            ],
            ["bash", { command: "npm run compile" }, "> pi-token-monitor@0.3.5 compile\n> tsc -p .\n"],
          ],
        },
        {
          text: "Le dashboard se met à jour tout seul : toutes les 5 secondes, si un fichier de session a changé, la liste des prompts est renvoyée au panneau ouvert. Il n'y a rien à faire côté webview, elle gère déjà ce message. La compilation passe.",
          stop: v === 2 ? "length" : undefined,
        },
      ],
    }),
  ],
};

// ---------------------------------------------------------------- exécution
const PROJECTS = [
  [apiUsagers, [13, 14, 13]],
  [frontPortail, [16, 15, 12]],
  [piTokenMonitor, [15, 16, 11]],
];

export function runScenarios({ begin, finish, user, assistant, results, compaction, modelChange, MODEL_A, MODEL_B }) {
  for (const [project, hours] of PROJECTS) {
    for (let v = 0; v < 3; v++) {
      const day = new Date();
      day.setDate(day.getDate() - v);
      day.setHours(hours[v], 10 * v + 5, 0, 0);
      const start = Math.min(day.getTime(), Date.now() - 3 * 3600 * 1000);
      begin(`${project.folder}-${v}`, project.cwd, start);
      const order = [0, 1, 2].map((k) => (k + v) % 3);
      order.forEach((k, position) => {
        const model = position === 0 ? MODEL_B : MODEL_A;
        if (position === 1) modelChange(MODEL_A);
        const { prompt, steps } = project.tasks[k](v);
        user(prompt);
        for (const step of steps) {
          if (step.compact) {
            compaction(step.compact);
            continue;
          }
          const tools = step.tools || [];
          const calls = assistant(model, { thinking: step.thinking, text: step.text, tools: tools.map(([name, args]) => [name, args]), stop: step.stop });
          if (calls.length) results(calls, tools.map(([, , out, isError]) => [out, !!isError]));
        }
      });
      finish(project.folder);
    }
  }
}
