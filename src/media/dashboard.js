(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  // La CSP interdit les attributs style="" : on applique les styles via le CSSOM, qui reste autorisé.
  new MutationObserver(() => {
    for (const el of app.querySelectorAll("[data-style]")) {
      el.style.cssText = el.dataset.style;
      el.removeAttribute("data-style");
    }
  }).observe(app, { childList: true, subtree: true });
  const fmt = new Intl.NumberFormat("fr-FR");

  // Nombre de lignes affichées d'un coup dans un tableau ; « Afficher plus » en ajoute autant.
  const PAGE = 300;

  const PERIODS = [
    ["today", "Aujourd'hui"],
    ["7", "7 jours"],
    ["30", "30 jours"],
    ["all", "Tout"],
  ];
  const PERIOD_SUB = { today: "aujourd'hui", "7": "sur 7 jours", "30": "sur 30 jours", all: "depuis le début" };
  const NEXT_PERIOD = { today: "7", "7": "30", "30": "all" };
  const NEXT_PERIOD_LABEL = { today: "Voir les 7 derniers jours", "7": "Voir les 30 derniers jours", "30": "Voir tout l'historique" };
  const MODES = [
    ["prompts", "Prompts"],
    ["sessions", "Sessions"],
    ["days", "Jours"],
    ["models", "Modèles"],
  ];
  const FLOWS = [
    ["simple", "Lisible"],
    ["tech", "Technique"],
  ];
  const THEMES = { auto: "Auto", light: "Clair", dark: "Sombre" };
  const theme = () => document.documentElement.dataset.theme || "auto";

  // Colonnes triables de chaque vue, et tri par défaut.
  const SORT_KEYS = {
    prompts: ["time", "calls", "tools", "input", "cache", "rate", "output", "total"],
    sessions: ["last", "prompts", "calls", "rate", "total"],
    days: ["day", "prompts", "calls", "input", "output", "rate", "total"],
    models: ["prompts", "avg", "calls", "output", "rate", "flagged", "total"],
  };
  const DEFAULT_SORTS = {
    prompts: { key: "time", dir: "desc" },
    sessions: { key: "last", dir: "desc" },
    days: { key: "day", dir: "desc" },
    models: { key: "prompts", dir: "desc" },
  };

  const state = {
    loaded: false,
    prompts: [],
    dirs: [],
    period: "today",
    project: "",
    model: "",
    query: "",
    flaggedOnly: false,
    mode: "prompts",
    sorts: JSON.parse(JSON.stringify(DEFAULT_SORTS)),
    // Restriction posée depuis une autre vue (une session, un jour) : { type, value, label } ou null.
    scope: null,
    limit: PAGE,
    view: "list",
    current: null,
    detail: null,
    requestId: 0,
    listScroll: 0,
    expanded: new Set(),
    flow: "tech",
    menuOpen: false,
    refreshing: false,
    settings: { checkForUpdates: true },
  };

  // Préférences d'affichage (vue, période, tris, déroulé) : gardées par l'extension d'une ouverture à l'autre.
  function applyUi(ui) {
    if (!ui || typeof ui !== "object") return;
    if (PERIODS.some(([v]) => v === ui.period)) state.period = ui.period;
    if (MODES.some(([v]) => v === ui.mode)) state.mode = ui.mode;
    if (FLOWS.some(([v]) => v === ui.flow)) state.flow = ui.flow;
    if (ui.sorts && typeof ui.sorts === "object") {
      for (const mode of Object.keys(SORT_KEYS)) {
        const s = ui.sorts[mode];
        if (s && SORT_KEYS[mode].includes(s.key) && (s.dir === "asc" || s.dir === "desc")) state.sorts[mode] = { key: s.key, dir: s.dir };
      }
    }
  }

  function saveUi() {
    const ui = { period: state.period, mode: state.mode, sorts: state.sorts, flow: state.flow };
    vscode.setState({ ...(vscode.getState() || {}), ...ui });
    vscode.postMessage({ type: "saveUi", ui });
  }

  applyUi(vscode.getState());

  const STOP = {
    toolUse: "Appelle un outil",
    stop: "Réponse finale",
    length: "Coupé par la limite de sortie",
    error: "Erreur",
    aborted: "Interrompu",
  };

  const ICONS = {
    refresh: '<path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89"/><path d="M13.5 2.5v3h-3"/>',
    sliders: '<path d="M2.5 4.5h6M12.5 4.5h1M2.5 11.5h1M7.5 11.5h6"/><circle cx="10.5" cy="4.5" r="1.75"/><circle cx="5.5" cy="11.5" r="1.75"/>',
    back: '<path d="M13 8H3.5M7.5 4 3.5 8l4 4"/>',
    prev: '<path d="M10 3.5 5.5 8l4.5 4.5"/>',
    next: '<path d="M6 3.5 10.5 8 6 12.5"/>',
    search: '<circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/>',
  };

  function icon(name) {
    return (
      '<svg class="ic" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      ICONS[name] +
      "</svg>"
    );
  }

  function esc(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function cap(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function compact(v) {
    if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1).replace(".", ",") + " M";
    if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e5 ? 0 : 1).replace(".", ",") + " k";
    return String(Math.round(v));
  }

  function clip(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  // Taux de cache : part du contexte envoyé au modèle (entrée + cache lu + cache écrit) relue depuis le cache.
  function cacheRate(list) {
    const items = Array.isArray(list) ? list : [list];
    const read = items.reduce((s, p) => s + (p.cacheRead || 0), 0);
    const sent = items.reduce((s, p) => s + (p.input || 0) + (p.cacheRead || 0) + (p.cacheWrite || 0), 0);
    return sent ? read / sent : null;
  }

  const LOW_CACHE = 0.5;

  // Seuils du repérage du gaspillage.
  const WASTE = { result: 4000, calls: 20, errors: 3, cacheCalls: 3 };

  // Les signes d'un prompt sont recalculés à chaque arrivée de données (nouveaux objets), mis en cache entre-temps.
  const issueCache = new WeakMap();

  function issues(p) {
    let out = issueCache.get(p);
    if (!out) {
      out = findIssues(p);
      issueCache.set(p, out);
    }
    return out;
  }

  // Signes de gaspillage d'un prompt : libellé court pour le tableau, explication pour le détail.
  function findIssues(p) {
    const out = [];
    const rereads = (p.calls || 0) - (p.maxResultCall || 0);
    if (p.maxResultTokens >= WASTE.result && rereads > 0) {
      out.push({
        short: "Résultat lourd",
        long:
          "Un résultat de l'outil " + (p.maxResultTool || "?") + " d'environ " + fmt.format(p.maxResultTokens) + " tokens a été relu par " +
          plural(rereads, "appel suivant", "appels suivants") + ", soit ~" + compact(p.maxResultTokens * rereads) +
          " tokens. Lire une partie du fichier ou filtrer la sortie de la commande éviterait ce poids.",
      });
    }
    if (p.compactions) {
      out.push({
        short: "Compaction",
        long:
          "La conversation est devenue trop longue et Pi l'a résumée" + (p.compactions > 1 ? " " + p.compactions + " fois" : "") +
          " pendant ce prompt. Le modèle perd les détails anciens : une nouvelle session repartirait d'un contexte propre.",
      });
    }
    if (p.truncated) {
      out.push({
        short: "Réponse coupée",
        long: plural(p.truncated, "réponse coupée", "réponses coupées") + " par la limite de sortie du modèle : le travail interrompu a dû être refait.",
      });
    }
    if (p.toolErrors >= WASTE.errors) {
      out.push({
        short: "Erreurs d'outils",
        long: plural(p.toolErrors, "appel d'outil en erreur", "appels d'outils en erreur") + " : chaque erreur est renvoyée au modèle, qui réessaie.",
      });
    }
    if (p.calls >= WASTE.calls) {
      out.push({
        short: "Beaucoup d'appels",
        long: plural(p.calls, "appel", "appels") + " au modèle, qui relit toute la conversation à chacun. Un prompt plus précis, ou découpé en étapes, en demande moins.",
      });
    }
    const rate = cacheRate(p);
    if (p.calls >= WASTE.cacheCalls && rate !== null && rate < LOW_CACHE) {
      out.push({
        short: "Cache peu utilisé",
        long: "Seulement " + pct(rate) + " du contexte a été relu depuis le cache : le provider a retraité presque toute la conversation à chaque appel.",
      });
    }
    return out;
  }

  function flags(p) {
    const list = issues(p);
    return list.length
      ? '<span class="flags">' + list.map((i) => '<span class="flag" data-tip="' + esc(i.short + "\n" + i.long) + '">' + esc(i.short) + "</span>").join("") + "</span>"
      : "";
  }

  function flagCount(n) {
    return '<span class="flags"><span class="flag">' + plural(n, "prompt signalé", "prompts signalés") + "</span></span>";
  }

  function pct(rate) {
    return rate === null ? "—" : Math.round(rate * 100) + " %";
  }

  function plural(n, one, many) {
    return fmt.format(n) + " " + (n > 1 ? many : one);
  }

  function since() {
    const now = new Date();
    if (state.period === "today") return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (state.period === "all") return 0;
    return Date.now() - Number(state.period) * 86400000;
  }

  function clock(ts) {
    return new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  }

  function when(ts) {
    const d = new Date(ts);
    if (d.toDateString() === new Date().toDateString()) return clock(ts);
    return d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) + ", " + clock(ts);
  }

  function dayStart(ts) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  // Lendemain à minuit, heure locale : robuste aux changements d'heure.
  function nextDay(ts) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  }

  function dayLabel(ts, long) {
    return new Date(ts).toLocaleDateString("fr-FR", long ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short" });
  }

  // « Aujourd'hui », « Hier », sinon « Lun. 15 déc. ».
  function relDay(ts) {
    const today = dayStart(Date.now());
    if (ts === today) return "Aujourd'hui";
    if (ts === dayStart(today - 1)) return "Hier";
    return cap(dayLabel(ts, true));
  }

  function inScope(p) {
    const scope = state.scope;
    if (!scope) return true;
    if (scope.type === "session") return p.sessionId === scope.value;
    if (scope.type === "day") return p.timestamp >= scope.value && p.timestamp < nextDay(scope.value);
    return true;
  }

  function norm(text) {
    return String(text || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  // Les filtres s'appliquent à tout ce qui est affiché : tuiles, graphique et tableau.
  // La vue Modèles compare tous les modèles : elle ignore le filtre de modèle.
  // Recherche et « Signalés seulement » ne concernent que la liste des prompts (et son détail).
  function filtered() {
    const from = since();
    const model = state.mode === "models" && state.view === "list" ? "" : state.model;
    const promptsOnly = state.mode === "prompts" || state.view === "detail";
    const query = promptsOnly ? norm(state.query.trim()) : "";
    const flaggedOnly = promptsOnly && state.flaggedOnly;
    return state.prompts.filter(
      (p) =>
        p.timestamp >= from &&
        (!state.project || p.project === state.project) &&
        (!model || p.model === model) &&
        inScope(p) &&
        (!query || norm(p.text + " " + p.project + " " + (p.model || "")).includes(query)) &&
        (!flaggedOnly || issues(p).length > 0),
    );
  }

  function hasFilters() {
    const promptsMode = state.mode === "prompts";
    return !!(state.project || (state.model && state.mode !== "models") || state.scope || (promptsMode && (state.query || state.flaggedOnly)));
  }

  function clearFilters() {
    state.project = "";
    state.model = "";
    state.scope = null;
    state.query = "";
    state.flaggedOnly = false;
    state.limit = PAGE;
  }

  function options(values, current, label) {
    return (
      '<option value="">' + label + "</option>" +
      values.map((v) => '<option value="' + esc(v) + '"' + (v === current ? " selected" : "") + ">" + esc(v) + "</option>").join("")
    );
  }

  function tabs(name, items, current, cls, label) {
    return (
      '<div class="' + (cls || "tabs") + '" role="group" data-tabs="' + name + '"' + (label ? ' aria-label="' + esc(label) + '"' : "") + ">" +
      items.map(([value, text]) => '<button data-value="' + value + '" aria-pressed="' + (value === current) + '">' + text + "</button>").join("") +
      "</div>"
    );
  }

  function header() {
    const where = state.dirs.length ? state.dirs.join(", ") : "aucun dossier de sessions trouvé, voir le réglage piTokenMonitor.sessionsPath";
    return (
      '<header class="top"><div class="brand"><h1>Tokens Pi</h1>' +
      (app.dataset.version ? '<span class="version">v' + esc(app.dataset.version) + "</span>" : "") +
      '<span class="where">' + esc(where) + "</span></div>" +
      '<div class="top-actions">' +
      '<button class="ghost" data-action="refresh"' + (state.refreshing ? ' aria-busy="true"' : "") +
      ' data-tip="Relire les sessions\nRelit tous les fichiers de session depuis le début. Les nouveaux prompts arrivent seuls toutes les 2 secondes.">' +
      (state.refreshing ? '<span class="spinner" aria-hidden="true"></span>' : icon("refresh")) +
      "<span>" + (state.refreshing ? "Lecture…" : "Actualiser") + "</span></button>" +
      '<span class="menu-anchor"><button class="ghost" data-action="menu" aria-haspopup="true" aria-expanded="' + state.menuOpen + '">' +
      icon("sliders") + "<span>Réglages</span></button>" +
      (state.menuOpen ? settingsMenu() : "") +
      "</span></div></header>"
    );
  }

  function settingsMenu() {
    return (
      '<div class="menu" role="menu">' +
      '<div class="menu-row"><span class="menu-label">Thème</span>' + tabs("theme", Object.entries(THEMES), theme()) + "</div>" +
      '<label class="menu-row menu-check"><input type="checkbox" data-setting="checkForUpdates"' + (state.settings.checkForUpdates ? " checked" : "") + ">" +
      "<span>Vérifier les mises à jour chaque jour</span></label>" +
      '<hr class="menu-rule">' +
      '<button class="menu-item" role="menuitem" data-action="check-update">Rechercher une mise à jour</button>' +
      '<button class="menu-item" role="menuitem" data-action="install">Installer le logger de requêtes dans Pi</button>' +
      '<hr class="menu-rule">' +
      '<div class="menu-keys"><span class="menu-label">Raccourcis clavier</span><dl>' +
      "<dt><kbd>/</kbd></dt><dd>Rechercher un prompt</dd>" +
      "<dt><kbd>←</kbd> <kbd>→</kbd></dt><dd>Prompt précédent ou suivant</dd>" +
      "<dt><kbd>Échap</kbd></dt><dd>Revenir à la liste</dd>" +
      "</dl></div>" +
      "</div>"
    );
  }

  function chip(label, action) {
    return '<span class="chip">' + esc(label) + '<button data-action="' + action + '" data-tip="Retirer ce filtre" aria-label="Retirer le filtre ' + esc(label) + '">×</button></span>';
  }

  function toolbar() {
    const projects = [...new Set(state.prompts.map((p) => p.project))].sort();
    const models = [...new Set(state.prompts.map((p) => p.model).filter(Boolean))].sort();
    const promptsMode = state.mode === "prompts";
    const chips = [];
    if (state.scope) chips.push(chip(state.scope.label, "clear-scope"));
    if (promptsMode && state.flaggedOnly) chips.push(chip("Signalés seulement", "clear-flagged"));
    return (
      '<div class="toolbar">' +
      '<nav class="modes" aria-label="Vues">' + tabs("mode", MODES, state.mode, "tabs big") + "</nav>" +
      '<div class="filters">' +
      tabs("period", PERIODS, state.period, "seg", "Période") +
      '<select data-filter="project" aria-label="Projet"' + (state.project ? ' class="on"' : "") + ">" + options(projects, state.project, "Tous les projets") + "</select>" +
      (state.mode === "models"
        ? ""
        : '<select data-filter="model" aria-label="Modèle"' + (state.model ? ' class="on"' : "") + ">" + options(models, state.model, "Tous les modèles") + "</select>") +
      (promptsMode
        ? '<label class="search' + (state.query ? " filled" : "") + '">' + icon("search") +
          '<input type="search" data-search placeholder="Rechercher un prompt" aria-label="Rechercher dans les prompts, projets et modèles" value="' + esc(state.query) +
          '" spellcheck="false" autocomplete="off"><kbd aria-hidden="true">/</kbd></label>'
        : "") +
      (hasFilters() && !chips.length ? '<button class="link" data-action="clear-filters">Tout effacer</button>' : "") +
      "</div>" +
      (chips.length ? '<div class="chips"><span class="chips-label">Filtré sur</span>' + chips.join("") + '<button class="link" data-action="clear-filters">Tout effacer</button></div>' : "") +
      "</div>"
    );
  }

  // Tuiles de chiffres clés. Une tuile avec `attrs` est un bouton (filtre ou navigation).
  function tiles(items) {
    return (
      '<div class="tiles">' +
      items
        .filter(Boolean)
        .map((t) => {
          const inner =
            '<span class="t-label">' + t.label + "</span>" +
            '<span class="t-value">' + t.value + "</span>" +
            (t.sub ? '<span class="t-sub' + (t.tone ? " " + t.tone : "") + '">' + t.sub + "</span>" : "");
          return t.attrs ? '<button class="tile" ' + t.attrs + ">" + inner + "</button>" : '<div class="tile">' + inner + "</div>";
        })
        .join("") +
      "</div>"
    );
  }

  function cacheTile(items) {
    const rate = cacheRate(items);
    const low = rate !== null && rate < LOW_CACHE;
    return {
      label: "Taux de cache",
      value: pct(rate),
      sub: rate === null ? "aucun contexte envoyé" : low ? "faible : le provider réutilise mal la conversation" : "du contexte relu depuis le cache",
      tone: low ? "warn" : "",
    };
  }

  // Prompts les plus lourds de la liste (plusieurs en cas d'égalité).
  function heaviestIds(list) {
    const max = Math.max(...list.map((p) => p.total));
    return new Set(list.filter((p) => p.total === max).map((p) => p.id));
  }

  function legend(heavyLabel) {
    return (
      '<span class="keys"><span class="key"><i class="k-fresh"></i>nouveaux</span><span class="key"><i class="k-cache"></i>relus du cache</span>' +
      '<span class="key"><i></i>' + heavyLabel + "</span></span>"
    );
  }

  // Colonne empilée : tokens nouveaux en haut, relus du cache en bas. Un segment vide n'est pas dessiné.
  function stack(total, cache, max) {
    const fresh = Math.max(total - cache, 0);
    return (
      '<span class="col" data-style="height:' + (total ? Math.max((total / max) * 100, 1.5) : 0) + '%">' +
      (fresh > 0 ? '<span class="fresh" data-style="flex-grow:' + fresh + '"></span>' : "") +
      (cache > 0 ? '<span class="cache" data-style="flex-grow:' + cache + '"></span>' : "") +
      "</span>"
    );
  }

  function ribbon(activeId, list, small) {
    if (!list.length) return "";
    const strip = list.slice(-120);
    const heaviest = heaviestIds(list);
    const max = Math.max(...strip.map((p) => p.total), 1);
    return (
      '<div class="chart-block' + (small ? " small" : "") + '">' +
      '<div class="ribbon-head"><span>Tokens par prompt' + (list.length > strip.length ? ", les 120 derniers" : "") +
      '<span class="aside"> · un clic ouvre le détail</span></span>' + legend("le plus lourd") + "</div>" +
      '<div class="chart"><div class="axis"><span>' + compact(max) + "</span><span>" + compact(max / 2) + "</span><span>0</span></div>" +
      '<div class="plot">' +
      strip
        .map((p) => {
          const cache = Math.min(p.cacheRead || 0, p.total);
          const tip =
            fmt.format(p.total) + " tokens\n" + clip(p.text || "sans texte", 90) + "\n" + when(p.timestamp) + " · " + plural(p.calls, "appel", "appels") +
            " · " + fmt.format(cache) + " relus du cache (" + pct(cacheRate(p)) + ")";
          return (
            '<button class="bar' + (heaviest.has(p.id) ? " heavy" : "") + (p.id === activeId ? " current" : "") + '" data-open="' + esc(p.id) + '" data-pid="' + esc(p.id) +
            '" data-tip="' + esc(tip) + '" aria-label="' + esc(clip(p.text || "sans texte", 80) + ", " + fmt.format(p.total) + " tokens") + '"' +
            (p.id === activeId ? ' aria-current="true"' : "") + ">" + stack(p.total, cache, max) + "</button>"
          );
        })
        .join("") +
      "</div></div>" +
      '<div class="ribbon-foot"><span>' + when(strip[0].timestamp) + "</span><span>" + when(strip[strip.length - 1].timestamp) + "</span></div>" +
      "</div>"
    );
  }

  // ---------- Tableaux triables ----------

  function cellClass(c) {
    return [c.cls, c.num ? "num" : "", c.hide ? "hide-md" : ""].filter(Boolean).join(" ");
  }

  function th(c, sort) {
    const cls = cellClass(c);
    if (!c.sort) return '<th class="' + cls + '" scope="col">' + c.label + "</th>";
    const on = sort.key === c.key;
    return (
      '<th class="' + cls + '" scope="col"' + (on ? ' aria-sort="' + (sort.dir === "asc" ? "ascending" : "descending") + '"' : "") + ">" +
      '<button class="sort' + (on ? " on" : "") + '" data-sort-key="' + c.key + '"' + (c.hint ? ' data-tip="' + esc(c.label + "\n" + c.hint) + '"' : "") + ">" +
      "<span>" + c.label + '</span><span class="arrow" aria-hidden="true">' + (on && sort.dir === "asc" ? "↑" : "↓") + "</span></button></th>"
    );
  }

  function sortRows(rows, cols, sort) {
    const col = cols.find((c) => c.sort && c.key === sort.key) || cols.find((c) => c.sort);
    const dir = sort.dir === "asc" ? 1 : -1;
    const recency = (r) => r.timestamp || r.last || 0;
    return [...rows].sort((a, b) => (col.value(a) - col.value(b)) * dir || recency(b) - recency(a));
  }

  // cfg : { cols, rows, sort, group?, rowAttrs?, rowClass?, linked? }
  function dataTable(cfg) {
    const shown = cfg.rows.slice(0, state.limit);
    const span = cfg.cols.length + 1;
    let body = "";
    let lastGroup = null;
    for (const r of shown) {
      if (cfg.group) {
        const g = cfg.group.keyOf(r);
        if (g !== lastGroup) {
          lastGroup = g;
          body += '<tr class="group"><th colspan="' + span + '" scope="colgroup">' + cfg.group.label(g) + "</th></tr>";
        }
      }
      const linked = !cfg.linked || cfg.linked(r);
      const cls = cfg.rowClass ? cfg.rowClass(r) : "";
      body +=
        '<tr class="' + (linked ? "row" : "row static") + (cls ? " " + cls : "") + '"' + (cfg.rowAttrs ? " " + cfg.rowAttrs(r) : "") + ">" +
        cfg.cols
          .map((c) => '<td class="' + cellClass(c) + '"' + (c.num && c.card !== false ? ' data-label="' + esc(c.label) + '"' : "") + ">" + c.cell(r) + "</td>")
          .join("") +
        '<td class="go" aria-hidden="true">' + (linked ? icon("next") : "") + "</td></tr>";
    }
    const rest = cfg.rows.length - shown.length;
    return (
      '<div class="table-wrap"><table class="data"><thead><tr>' +
      cfg.cols.map((c) => th(c, cfg.sort)).join("") +
      '<th class="go"><span class="sr">Ouvrir</span></th></tr></thead><tbody>' +
      body +
      "</tbody></table></div>" +
      (rest > 0
        ? '<div class="more-rows"><span>' + fmt.format(shown.length) + " lignes affichées sur " + fmt.format(cfg.rows.length) + ".</span>" +
          '<button class="ghost" data-action="more-rows">Afficher ' + fmt.format(Math.min(PAGE, rest)) + " de plus</button></div>"
        : "")
    );
  }

  function mini(value, max) {
    return '<span class="mini" aria-hidden="true"><i data-style="width:' + Math.max((value / (max || 1)) * 100, 2) + '%"></i></span>';
  }

  function numCol(key, label, hint, valueOf, opts) {
    return { key, label, hint, num: true, sort: true, value: valueOf, cell: (r) => fmt.format(Math.round(valueOf(r))), ...(opts || {}) };
  }

  function rateCol() {
    return {
      key: "rate",
      label: "% cache",
      hint: "Taux de cache : part du contexte envoyé au modèle (entrée + cache) relue depuis le cache. En orange sous 50 %.",
      num: true,
      sort: true,
      value: (r) => {
        const rate = cacheRate(r);
        return rate === null ? -1 : rate;
      },
      cell: (r) => {
        const rate = cacheRate(r);
        return rate !== null && rate < LOW_CACHE
          ? '<span class="low" data-tip="' + pct(rate) + '\nMoins de la moitié du contexte a été relue depuis le cache.">' + pct(rate) + "</span>"
          : pct(rate);
      },
    };
  }

  function barCol(key, label, hint, valueOf, max, show) {
    return {
      key,
      label,
      hint,
      num: true,
      sort: true,
      cls: "total",
      value: valueOf,
      cell: (r) => '<span class="tot">' + (show || ((v) => fmt.format(Math.round(v))))(valueOf(r)) + "</span>" + mini(valueOf(r), max),
    };
  }

  // ---------- Vues ----------

  function renderList() {
    let html = header() + toolbar();
    if (!state.loaded) {
      app.innerHTML = html + '<p class="empty">Lecture des sessions…</p>';
      return;
    }
    const list = filtered();
    if (!list.length) {
      app.innerHTML = html + emptyState();
      return;
    }
    const view = { prompts: promptsView, sessions: sessionsView, days: daysView, models: modelsView }[state.mode];
    app.innerHTML = html + view(list);
  }

  function emptyState() {
    if (!state.prompts.length) {
      return (
        '<div class="empty"><p>Aucun prompt enregistré pour l\'instant.</p>' +
        '<p class="hint">Envoie un message à Pi : il apparaîtra ici en quelques secondes.</p></div>'
      );
    }
    const filters = hasFilters();
    const actions = [];
    if (filters) actions.push('<button class="ghost" data-action="clear-filters">Effacer les filtres</button>');
    if (NEXT_PERIOD[state.period]) actions.push('<button class="ghost" data-action="period-next">' + NEXT_PERIOD_LABEL[state.period] + "</button>");
    return (
      '<div class="empty"><p>Aucun prompt ' + (filters ? "ne correspond à ces filtres " : "") + PERIOD_SUB[state.period] + ".</p>" +
      (actions.length ? '<div class="empty-actions">' + actions.join("") + "</div>" : "") +
      "</div>"
    );
  }

  function dayGroups(list) {
    const sums = new Map();
    for (const p of list) {
      const key = dayStart(p.timestamp);
      const s = sums.get(key) || { n: 0, total: 0 };
      s.n += 1;
      s.total += p.total;
      sums.set(key, s);
    }
    return {
      keyOf: (p) => dayStart(p.timestamp),
      label: (key) =>
        '<span class="g-day">' + esc(relDay(key)) + '</span><span class="g-sum">' + plural(sums.get(key).n, "prompt", "prompts") + " · " + compact(sums.get(key).total) + " tokens</span>",
    };
  }

  function promptsView(list) {
    const total = list.reduce((s, p) => s + p.total, 0);
    const heaviest = heaviestIds(list);
    const biggest = list.reduce((a, b) => (b.total > a.total ? b : a));
    const flagged = list.filter((p) => issues(p).length).length;
    const sort = state.sorts.prompts;
    const grouped = sort.key === "time";
    const maxTotal = Math.max(...list.map((p) => p.total), 1);

    let html = tiles([
      { label: "Tokens consommés", value: compact(total), sub: plural(list.length, "prompt", "prompts") + ", " + PERIOD_SUB[state.period] },
      { label: "Par prompt", value: compact(total / list.length), sub: "en moyenne" },
      cacheTile(list),
      flagged || state.flaggedOnly
        ? {
            label: "Signalés",
            value: fmt.format(flagged),
            sub: state.flaggedOnly ? "filtre actif · tout afficher" : "signes de gaspillage · les voir",
            tone: "warn",
            attrs: 'data-action="toggle-flagged" aria-pressed="' + state.flaggedOnly + '"',
          }
        : { label: "Signalés", value: "0", sub: "aucun gaspillage repéré" },
      {
        label: "Le plus lourd",
        value: compact(biggest.total),
        sub: esc(biggest.text || "sans texte"),
        attrs: 'data-open="' + esc(biggest.id) + '" data-pid="' + esc(biggest.id) + '"',
      },
    ]);

    html += ribbon(null, list);

    const cols = [
      { key: "time", label: grouped ? "Heure" : "Date", cls: "when", sort: true, value: (p) => p.timestamp, cell: (p) => (grouped ? clock(p.timestamp) : when(p.timestamp)) },
      {
        key: "text",
        label: "Prompt",
        cls: "what",
        cell: (p) =>
          '<button class="row-link" data-open="' + esc(p.id) + '" title="' + esc(p.text) + '">' + esc(p.text || "sans texte") + "</button>" +
          '<div class="meta"><span class="meta-text">' + esc(p.project) + (p.model ? " · " + esc(p.model) : "") + "</span>" + flags(p) + "</div>",
      },
      numCol("calls", "Appels", "Requêtes envoyées au modèle pour ce prompt.", (p) => p.calls),
      numCol("tools", "Outils", "Outils utilisés : read, grep, edit…", (p) => p.toolCalls, { hide: true }),
      numCol("input", "Entrée", "Tokens envoyés au modèle hors cache.", (p) => p.input),
      numCol("cache", "Cache", "Tokens relus depuis le cache.", (p) => p.cacheRead, { hide: true }),
      rateCol(),
      numCol("output", "Sortie", "Tokens écrits par le modèle.", (p) => p.output),
      { ...barCol("total", "Total", "Entrée + cache + sortie.", (p) => p.total, maxTotal), card: false },
    ];
    html += dataTable({
      cols,
      rows: sortRows(list, cols, sort),
      sort,
      group: grouped ? dayGroups(list) : null,
      rowAttrs: (p) => 'data-pid="' + esc(p.id) + '"',
      rowClass: (p) => (heaviest.has(p.id) ? "heavy" : ""),
    });
    return html;
  }

  // Regroupe les prompts par clé, avec les totaux utiles aux vues agrégées.
  function groupBy(list, keyOf) {
    const groups = new Map();
    for (const p of list) {
      const key = keyOf(p);
      let g = groups.get(key);
      if (!g) {
        g = { key, prompts: [], calls: 0, toolCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, flagged: 0, first: p.timestamp, last: p.timestamp };
        groups.set(key, g);
      }
      g.prompts.push(p);
      g.calls += p.calls;
      g.toolCalls += p.toolCalls;
      g.input += p.input;
      g.output += p.output;
      g.cacheRead += p.cacheRead;
      g.cacheWrite += p.cacheWrite;
      g.total += p.total;
      if (issues(p).length) g.flagged += 1;
      g.first = Math.min(g.first, p.timestamp);
      g.last = Math.max(g.last, p.timestamp);
    }
    return [...groups.values()];
  }

  function sessionTitle(sessionId) {
    const first = state.prompts.find((p) => p.sessionId === sessionId && p.text);
    return first ? first.text : "sans texte";
  }

  function sessionsView(list) {
    const groups = groupBy(list, (p) => p.sessionId);
    const total = groups.reduce((s, g) => s + g.total, 0);
    const biggest = groups.reduce((a, b) => (b.total > a.total ? b : a));
    const max = Math.max(...groups.map((g) => g.total), 1);
    const sort = state.sorts.sessions;
    const cols = [
      { key: "last", label: "Dernier prompt", cls: "when", sort: true, value: (g) => g.last, cell: (g) => when(g.last) },
      {
        key: "title",
        label: "Session",
        cls: "what",
        cell: (g) => {
          const models = [...new Set(g.prompts.map((p) => p.model).filter(Boolean))];
          const title = sessionTitle(g.key);
          return (
            '<button class="row-link" data-scope="session" data-value="' + esc(g.key) + '" title="' + esc(title) + '">' + esc(title) + "</button>" +
            '<div class="meta"><span class="meta-text">' + esc(g.prompts[0].project) + (models.length ? " · " + esc(models.join(", ")) : "") + " · depuis " + when(g.first) + "</span>" +
            (g.flagged ? flagCount(g.flagged) : "") + "</div>"
          );
        },
      },
      numCol("prompts", "Prompts", "Prompts envoyés dans la session.", (g) => g.prompts.length),
      numCol("calls", "Appels", "Requêtes envoyées au modèle.", (g) => g.calls, { hide: true }),
      rateCol(),
      { ...barCol("total", "Total", "Tokens consommés par la session.", (g) => g.total, max), card: false },
    ];
    return (
      tiles([
        { label: "Tokens consommés", value: compact(total), sub: plural(groups.length, "session", "sessions") + ", " + PERIOD_SUB[state.period] },
        { label: "Par session", value: compact(total / groups.length), sub: "en moyenne" },
        cacheTile(list),
        {
          label: "La plus lourde",
          value: compact(biggest.total),
          sub: esc(sessionTitle(biggest.key)),
          attrs: 'data-scope="session" data-value="' + esc(biggest.key) + '"',
        },
      ]) +
      '<p class="hint">Plus une session s\'allonge, plus chaque prompt relit d\'historique. Un clic sur une session affiche ses prompts.</p>' +
      dataTable({ cols, rows: sortRows(groups, cols, sort), sort, rowClass: (g) => (g === biggest && groups.length > 1 ? "heavy" : "") })
    );
  }

  // Un groupe par jour de la période, jours sans prompt compris, du plus ancien au plus récent.
  function dailyGroups(list) {
    const byDay = new Map(groupBy(list, (p) => dayStart(p.timestamp)).map((g) => [g.key, g]));
    const keys = [...byDay.keys()];
    const day = state.scope && state.scope.type === "day";
    // Toute la période, jours vides compris ; « Tout » part du premier prompt.
    const from = Math.min(day || state.period === "all" ? Infinity : dayStart(since()), ...keys);
    const to = day ? Math.max(...keys) : Math.max(dayStart(Date.now()), ...keys);
    const days = [];
    for (let d = from; d <= to; d = nextDay(d)) {
      days.push(byDay.get(d) || { key: d, prompts: [], calls: 0, toolCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, flagged: 0 });
    }
    return days;
  }

  // Évolution de la consommation quotidienne entre la première et la seconde moitié de la période, en %.
  function trendOf(days) {
    if (days.length < 4) return null;
    const half = Math.floor(days.length / 2);
    const sum = (arr) => arr.reduce((s, g) => s + g.total, 0);
    const before = sum(days.slice(0, half)) / half;
    const after = sum(days.slice(days.length - half)) / half;
    if (!before) return null;
    return Math.round(((after - before) / before) * 100);
  }

  function trendTile(days) {
    const change = trendOf(days);
    if (change === null) return { label: "Tendance", value: "—", sub: "période trop courte pour comparer" };
    if (Math.abs(change) < 10) return { label: "Tendance", value: "Stable", sub: "2ᵉ moitié de la période vs 1ʳᵉ" };
    return {
      label: "Tendance",
      value: (change > 0 ? "▲ +" : "▼ −") + Math.abs(change) + " %",
      sub: (change > 0 ? "hausse" : "baisse") + " : 2ᵉ moitié de la période vs 1ʳᵉ",
      tone: change > 0 ? "warn" : "good",
    };
  }

  function daysView(list) {
    const days = dailyGroups(list);
    const active = days.filter((g) => g.prompts.length);
    const total = active.reduce((s, g) => s + g.total, 0);
    const peak = active.reduce((a, b) => (b.total > a.total ? b : a));
    const strip = days.slice(-120);
    const max = Math.max(...strip.map((g) => g.total), 1);
    const maxRow = Math.max(...active.map((g) => g.total), 1);
    const sort = state.sorts.days;

    let html = tiles([
      { label: "Par jour actif", value: compact(total / active.length), sub: "en moyenne, " + PERIOD_SUB[state.period] },
      { label: "Jours actifs", value: fmt.format(active.length), sub: "sur " + plural(days.length, "jour", "jours") },
      {
        label: "Jour le plus chargé",
        value: compact(peak.total),
        sub: esc(relDay(peak.key)) + ", " + plural(peak.prompts.length, "prompt", "prompts"),
        attrs: 'data-scope="day" data-value="' + peak.key + '" data-pid="d' + peak.key + '"',
      },
      trendTile(days),
    ]);

    html +=
      '<div class="chart-block"><div class="ribbon-head"><span>Tokens par jour<span class="aside"> · un clic affiche les prompts du jour</span></span>' + legend("le plus chargé") + "</div>" +
      '<div class="chart"><div class="axis"><span>' + compact(max) + "</span><span>" + compact(max / 2) + "</span><span>0</span></div>" +
      '<div class="plot">' +
      strip
        .map((g) => {
          const cache = Math.min(g.cacheRead, g.total);
          const tip = g.prompts.length
            ? fmt.format(g.total) + " tokens\n" + relDay(g.key) + "\n" + plural(g.prompts.length, "prompt", "prompts") + " · taux de cache " + pct(cacheRate(g))
            : relDay(g.key) + "\nAucun prompt";
          return (
            '<button class="bar' + (g === peak ? " heavy" : "") + '" data-pid="d' + g.key + '"' +
            (g.prompts.length ? ' data-scope="day" data-value="' + g.key + '"' : ' aria-disabled="true" tabindex="-1"') +
            ' data-tip="' + esc(tip) + '" aria-label="' + esc(tip.replace(/\n/g, ", ")) + '">' + stack(g.total, cache, max) + "</button>"
          );
        })
        .join("") +
      "</div></div>" +
      '<div class="ribbon-foot"><span>' + dayLabel(strip[0].key) + "</span><span>" + dayLabel(strip[strip.length - 1].key) + "</span></div></div>";

    const cols = [
      {
        key: "day",
        label: "Jour",
        cls: "what",
        sort: true,
        value: (g) => g.key,
        cell: (g) =>
          '<button class="row-link" data-scope="day" data-value="' + g.key + '">' + esc(relDay(g.key)) + "</button>" +
          (g.flagged ? '<div class="meta">' + flagCount(g.flagged) + "</div>" : ""),
      },
      numCol("prompts", "Prompts", "Prompts envoyés ce jour-là.", (g) => g.prompts.length),
      numCol("calls", "Appels", "Requêtes envoyées au modèle.", (g) => g.calls, { hide: true }),
      numCol("input", "Entrée", "Tokens envoyés au modèle hors cache.", (g) => g.input, { hide: true }),
      numCol("output", "Sortie", "Tokens écrits par le modèle.", (g) => g.output, { hide: true }),
      rateCol(),
      { ...barCol("total", "Total", "Tokens consommés ce jour-là.", (g) => g.total, maxRow), card: false },
    ];
    html += dataTable({
      cols,
      rows: sortRows(active, cols, sort),
      sort,
      rowAttrs: (g) => 'data-pid="d' + g.key + '"',
      rowClass: (g) => (g === peak ? "heavy" : ""),
    });
    return html;
  }

  const NO_MODEL = "modèle inconnu";

  function modelsView(list) {
    const groups = groupBy(list, (p) => p.model || NO_MODEL).map((g) => ({
      ...g,
      avg: g.total / g.prompts.length,
      avgCalls: g.calls / g.prompts.length,
      avgOutput: g.output / g.prompts.length,
    }));
    const total = groups.reduce((s, g) => s + g.total, 0);
    const maxAvg = Math.max(...groups.map((g) => g.avg), 1);
    const leanest = groups.reduce((a, b) => (b.avg < a.avg ? b : a));
    const hungriest = groups.reduce((a, b) => (b.avg > a.avg ? b : a));
    const sort = state.sorts.models;
    const modelLink = (g) => (g.key === NO_MODEL ? "" : 'data-model="' + esc(g.key) + '"');
    const cols = [
      {
        key: "name",
        label: "Modèle",
        cls: "what",
        cell: (g) =>
          (g.key === NO_MODEL
            ? '<span class="row-text">' + esc(g.key) + "</span>"
            : '<button class="row-link" data-model="' + esc(g.key) + '" title="' + esc(g.key) + '">' + esc(g.key) + "</button>") +
          '<div class="meta"><span class="meta-text">' + plural(new Set(g.prompts.map((p) => p.project)).size, "projet", "projets") + " · dernier usage " + when(g.last) + "</span></div>",
      },
      numCol("prompts", "Prompts", "Prompts envoyés avec ce modèle.", (g) => g.prompts.length),
      { ...barCol("avg", "Par prompt", "Tokens consommés par prompt, en moyenne.", (g) => g.avg, maxAvg), card: true },
      { ...numCol("calls", "Appels", "Appels au modèle par prompt, en moyenne.", (g) => g.avgCalls, { hide: true }), cell: (g) => g.avgCalls.toFixed(1).replace(".", ",") },
      numCol("output", "Sortie", "Tokens écrits par prompt, en moyenne.", (g) => g.avgOutput, { hide: true }),
      rateCol(),
      { ...numCol("flagged", "Signalés", "Part des prompts qui présentent un signe de gaspillage.", (g) => g.flagged / g.prompts.length), cell: (g) => Math.round((g.flagged / g.prompts.length) * 100) + " %" },
      {
        ...numCol("total", "Total", "Tokens consommés, et part du total de la période.", (g) => g.total),
        cell: (g) => compact(g.total) + '<span class="share">' + Math.round((g.total / (total || 1)) * 100) + " %</span>",
      },
    ];
    const several = groups.length > 1;
    return (
      tiles([
        { label: "Tokens consommés", value: compact(total), sub: plural(list.length, "prompt", "prompts") + ", " + PERIOD_SUB[state.period] },
        { label: "Modèles utilisés", value: fmt.format(groups.length), sub: several ? "comparés ci-dessous" : "un seul : élargis la période ou le projet" },
        several && { label: "Le plus économe, par prompt", value: compact(leanest.avg), sub: esc(leanest.key), attrs: modelLink(leanest) },
        several && { label: "Le plus gourmand, par prompt", value: compact(hungriest.avg), sub: esc(hungriest.key), attrs: modelLink(hungriest) },
      ]) +
      '<p class="hint">Les prompts diffèrent d\'un modèle à l\'autre : la comparaison vaut surtout pour des tâches proches. Un clic sur un modèle affiche ses prompts.</p>' +
      dataTable({
        cols,
        rows: sortRows(groups, cols, sort),
        sort,
        rowClass: (g) => (several && g === hungriest ? "heavy" : ""),
        linked: (g) => g.key !== NO_MODEL,
      })
    );
  }

  // ---------- Détail d'un prompt ----------

  function cutNote(shown, full) {
    return full > shown.length ? '<div class="cut">Tronqué : ' + fmt.format(shown.length) + " premiers caractères sur " + fmt.format(full) + ".</div>" : "";
  }

  function navButton(dir, enabled, label, tip) {
    return (
      '<button class="ghost" data-nav="' + dir + '" aria-label="' + label + '" data-tip="' + esc(tip) + '"' + (enabled ? "" : " disabled") + ">" +
      (dir === "prev" ? icon("prev") + '<span class="label">' + label + "</span>" : '<span class="label">' + label + "</span>" + icon("next")) +
      "</button>"
    );
  }

  function renderDetail() {
    const p = state.current;
    const d = state.detail;
    const list = filtered();
    const idx = list.findIndex((x) => x.id === p.id);
    let html =
      header() +
      '<div class="detail-bar">' +
      '<button class="ghost" data-action="back" aria-label="Revenir à la liste des prompts" data-tip="Revenir à la liste\nÉchap">' + icon("back") + "<span>Prompts</span></button>" +
      '<span class="pos">' + (idx >= 0 ? "Prompt " + fmt.format(idx + 1) + " sur " + fmt.format(list.length) : "") + "</span>" +
      '<span class="pager">' +
      navButton("prev", idx > 0, "Précédent", "Prompt précédent\nFlèche gauche") +
      navButton("next", idx >= 0 && idx < list.length - 1, "Suivant", "Prompt suivant\nFlèche droite") +
      "</span></div>" +
      '<div class="detail-ribbon">' + ribbon(p.id, list, true) + "</div>";

    if (!d) {
      app.innerHTML = html + '<p class="empty">Lecture de la session…</p>';
      return;
    }
    if (!d.found) {
      app.innerHTML = html + '<p class="empty">Ce prompt n\'est plus dans le fichier de session. Il a peut-être été supprimé ou la session a été réécrite.</p>';
      return;
    }

    const calls = d.calls;
    const totalTools = calls.reduce((s, c) => s + c.toolCalls.length, 0);
    const toolErrors = calls.reduce((s, c) => s + c.results.filter((r) => r.isError).length, 0);
    const long = d.text.length > 600;
    const expanded = state.expanded.has(p.id);
    html +=
      '<div class="quote' + (long && !expanded ? " long" : "") + '">' + esc(d.text || "sans texte") + "</div>" +
      (long ? '<button class="expand" data-action="expand">' + (expanded ? "Réduire le prompt" : "Afficher tout le prompt") + "</button>" : "") +
      '<p class="meta-line">Envoyé ' + (when(d.timestamp).includes(",") ? "le " : "à ") + when(d.timestamp) +
      " dans " + esc(p.project) + (p.model ? " avec " + esc(p.model) : "") + ".</p>" +
      tiles([
        { label: "Tokens au total", value: fmt.format(p.total), sub: p.cacheRead ? "dont " + compact(p.cacheRead) + " relus du cache" : "aucun relu du cache" },
        { label: "Appels au modèle", value: fmt.format(calls.length), sub: calls.length > 1 ? "chacun relit la conversation" : "" },
        {
          label: "Outils utilisés",
          value: fmt.format(totalTools),
          sub: toolErrors ? plural(toolErrors, "appel en erreur", "appels en erreur") : totalTools ? "aucune erreur" : "",
          tone: toolErrors ? "warn" : "",
        },
        cacheTile(p),
        { label: "Écrits par le modèle", value: fmt.format(p.output), sub: "tokens de sortie" },
      ]);

    if (d.providerLog && d.providerLog.matched === 0 && calls.length) {
      html +=
        (d.providerLog.exists
          ? '<div class="notice"><p class="notice-title">Requêtes brutes indisponibles pour ce prompt</p>' +
            "<p>Le logger est installé, mais ce prompt a été envoyé avant son activation (ou Pi n'a pas été relancé depuis).</p>"
          : '<div class="notice"><p class="notice-title">Voir les requêtes brutes envoyées au provider</p>' +
            "<p>Le logger enregistre, pour chaque appel au modèle, le JSON exact envoyé et la réponse reçue.</p>" +
            '<ol class="notice-steps"><li>Installez le logger dans Pi.</li><li>Relancez Pi.</li><li>Les prochains prompts afficheront leurs requêtes ici.</li></ol>' +
            '<button class="ghost" data-action="install">Installer le logger</button>') +
        '<p class="notice-path">Fichier de log : <code>' + esc(d.providerLog.file) + "</code></p></div>";
    }

    const found = issues(p);
    const results = calls.flatMap((c) => c.results.map((r) => ({ ...r, call: c.index }))).sort((a, b) => b.chars - a.chars).slice(0, 6);
    const jumps = [];
    if (found.length) jumps.push(["sec-issues", "Points d'attention", found.length]);
    if (calls.length) jumps.push(["sec-context", "Contexte relu"]);
    if (results.length) jumps.push(["sec-results", "Résultats lourds"]);
    jumps.push(["sec-flow", "Déroulé"]);
    html +=
      '<nav class="jump" aria-label="Sections du détail">' +
      jumps.map(([id, label, n]) => '<button data-jump="' + id + '">' + label + (n ? '<span class="count">' + n + "</span>" : "") + "</button>").join("") +
      "</nav>";

    if (found.length) {
      html +=
        '<section id="sec-issues"><h2>Points d\'attention</h2>' +
        '<ul class="issues">' + found.map((i) => '<li><span class="flag">' + esc(i.short) + "</span>" + esc(i.long) + "</li>").join("") + "</ul></section>";
    }

    if (calls.length) {
      const maxContext = Math.max(...calls.map((c) => c.context), 1);
      const repeated = calls.reduce((sum, c) => sum + (c.afterCompaction ? 0 : c.context - Math.max(c.contextDelta, 0)), 0);
      const readTotal = calls.reduce((sum, c) => sum + c.context, 0);
      const cachedTotal = calls.reduce((sum, c) => sum + c.cacheRead, 0);
      const swatch = (cls, label) => '<span class="key"><i class="' + cls + '"></i>' + label + "</span>";
      html +=
        '<section id="sec-context"><h2>Ce que le modèle a relu à chaque appel</h2>' +
        '<p class="hint">À chaque appel, Pi renvoie toute la conversation au modèle, qui n\'a pas de mémoire. Un token vaut environ 4 caractères.</p>' +
        '<div class="legend">' +
        swatch("old", "Déjà lu") +
        swatch("new", "Nouveau") +
        (calls.some((c) => c.afterCompaction) ? swatch("reset", "Historique résumé par Pi") : "") +
        "</div>" +
        '<div class="growth">' +
        calls
          .map((c) => {
            const added = c.afterCompaction ? 0 : Math.max(c.contextDelta, 0);
            const old = c.afterCompaction ? 0 : c.context - added;
            let why;
            if (c.afterCompaction) why = "résumé";
            else if (c.index === 1) why = "";
            else why = (c.contextDelta < 0 ? "" : "+") + fmt.format(c.contextDelta);
            const tip = c.afterCompaction
              ? fmt.format(c.context) + " tokens\nPi a remplacé l'historique par un résumé."
              : fmt.format(c.context) + " tokens\n" + fmt.format(old) + " renvoyés, " + fmt.format(added) + " nouveaux";
            return (
              '<span class="label">Appel ' + c.index + "</span>" +
              '<div class="track" data-tip="' + esc(tip) + '" data-style="width:' + (c.context / maxContext) * 100 + '%">' +
              (c.afterCompaction
                ? '<span class="reset" data-style="flex-grow:1"></span>'
                : '<span class="old" data-style="flex-grow:' + old + '"></span><span class="new" data-style="flex-grow:' + added + '"></span>') +
              "</div>" +
              '<span class="val"><b>' + fmt.format(c.context) + "</b> tokens" + (why ? "<small>" + esc(why) + "</small>" : "") + "</span>"
            );
          })
          .join("") +
        "</div>" +
        (calls.length > 1
          ? '<p class="takeaway"><strong>' + Math.round((repeated / (readTotal || 1)) * 100) + " % de ce que le modèle a lu, il l'avait déjà reçu.</strong>" +
            (cachedTotal ? " Le cache réduit le coût de ces relectures." : "") + "</p>"
          : "") +
        "</section>";

      if (results.length) {
        html +=
          '<section id="sec-results"><h2>Résultats d\'outils les plus lourds</h2>' +
          '<p class="hint">Ils sont relus à chaque appel suivant.</p>' +
          '<ul class="ranking">' +
          results
            .map(
              (r) =>
                "<li" + (r.estTokens > 2000 ? ' class="heavy"' : "") + "><span>" + esc(r.toolName || "outil") + ", appel " + r.call + (r.isError ? ", en erreur" : "") +
                "</span><span><b>~" + fmt.format(r.estTokens) + "</b> tokens</span></li>",
            )
            .join("") +
          "</ul></section>";
      }
    }

    html +=
      '<section id="sec-flow"><div class="flow-head"><h2>Déroulé</h2><span class="flow-tools">' + tabs("flow", FLOWS, state.flow, "tabs", "Présentation du déroulé") +
      (calls.length ? '<button class="ghost small" data-action="toggle-all">Tout déplier</button>' : "") + "</span></div>" +
      (state.flow === "tech"
        ? '<p class="hint">Un bloc par requête au provider : tokens, timing, contenu de la réponse, appels d\'outils et résultats bruts.</p>'
        : '<p class="hint">À chaque appel, le modèle répond ou demande à Pi d\'utiliser un outil.</p>');
    if (!calls.length) html += '<p class="hint">Le modèle n\'a pas encore répondu à ce prompt.</p>';
    if (state.flow === "tech") {
      for (const c of calls) html += techStep(c, calls, d, p);
      html += "</section>";
      app.innerHTML = html;
      return;
    }
    for (const c of calls) {
      const isLast = c.index === calls.length;
      html +=
        '<article class="step' + (isLast ? " last" : "") + '"><div class="step-num">Appel ' + c.index + "<small>" + (c.timestamp ? when(c.timestamp) : "") + "</small></div><div>" +
        '<p class="step-summary">' + stepSummary(c, isLast) + "</p>";
      if (!blank(c.text)) {
        html += '<div class="said">' + esc(c.text) + "</div>" + cutNote(c.text, c.textChars);
      }
      if (c.toolCalls.length || c.results.length) html += '<ol class="actions">';
      for (const tc of c.toolCalls) {
        const r = c.results.find((x) => x.toolCallId && x.toolCallId === tc.id);
        html += actionItem(tc.name, tc.args, tc.argsChars, r);
      }
      for (const r of c.results.filter((x) => !c.toolCalls.some((tc) => tc.id && tc.id === x.toolCallId))) {
        html += actionItem(r.toolName || "outil", "", 0, r);
      }
      if (c.toolCalls.length || c.results.length) html += "</ol>";
      if (c.thinkingChars) {
        html += "<details><summary>Voir sa réflexion (" + fmt.format(c.thinkingChars) + " caractères)</summary><pre>" + esc(c.thinking) + "</pre>" + cutNote(c.thinking, c.thinkingChars) + "</details>";
      }
      html +=
        '<p class="step-cost" data-tip="' + esc("Lu " + fmt.format(c.context) + " tokens\nEntrée " + fmt.format(c.input) + ", cache lu " + fmt.format(c.cacheRead) + ", cache écrit " + fmt.format(c.cacheWrite) + ", sortie " + fmt.format(c.output)) + '">' +
        "Lu <b>" + fmt.format(c.context) + "</b> tokens" +
        (c.cacheRead ? " (dont " + fmt.format(c.cacheRead) + " depuis le cache, moins cher)" : "") +
        ", écrit <b>" + fmt.format(c.output) + "</b>" +
        (c.model && c.model !== p.model ? ", modèle " + esc(c.model) : "") + "</p>";
      html += "</div>";
      for (const e of d.events.filter((x) => x.afterCall === c.index)) html += '<div class="event">' + esc(e.label) + "</div>";
      html += "</article>";
    }
    html += "</section>";
    app.innerHTML = html;
  }

  function newMessages(pv, prevCall) {
    const msgs = pv.messages;
    if (prevCall && prevCall.provider) return Math.max(0, Math.min(msgs.length, msgs.length - prevCall.provider.messages.length));
    let n = 0;
    for (let i = msgs.length - 1; i >= 0 && msgs[i].role !== "assistant"; i--) n++;
    return n;
  }

  function paramText(params) {
    return Object.entries(params)
      .map(([k, v]) => esc(k) + " " + esc(typeof v === "object" ? JSON.stringify(v) : String(v)))
      .join(", ");
  }

  function seconds(ms) {
    return ms >= 1000 ? (ms / 1000).toFixed(1).replace(".", ",") + " s" : Math.round(ms) + " ms";
  }

  function providerBlock(c, prevCall) {
    const pv = c.provider;
    const fresh = newMessages(pv, prevCall);
    const history = pv.messages.slice(0, pv.messages.length - fresh);
    const added = pv.messages.slice(pv.messages.length - fresh);
    const historyChars = history.reduce((s, m) => s + m.chars, 0);
    const addedChars = added.reduce((s, m) => s + m.chars, 0);
    const overhead = Math.max(0, pv.requestChars - pv.systemChars - pv.toolsChars - historyChars - addedChars);
    const parts = [
      ["sys", "Prompt système", pv.systemChars, ""],
      ["tools", "Définitions d'outils", pv.toolsChars, pv.toolNames.length ? plural(pv.toolNames.length, "outil", "outils") + " : " + pv.toolNames.join(", ") : ""],
      ["hist", "Historique déjà envoyé", historyChars, plural(history.length, "message", "messages")],
      ["new", "Ajouté pour cet appel", addedChars, added.length ? plural(added.length, "message", "messages") + " : " + added.map((m) => m.role).join(", ") : "rien"],
      ["over", "Paramètres et structure JSON", overhead, ""],
    ];
    const headers = Object.entries(pv.headers || {});
    return (
      '<div class="req">' +
      '<p class="req-line">Requête de ' + fmt.format(pv.requestChars) + " caractères (~" + fmt.format(Math.round(pv.requestChars / 4)) + " tokens), répartis ainsi :</p>" +
      '<div class="compo">' +
      parts
        .filter((x) => x[2] > 0)
        .map((x) => '<span class="c-' + x[0] + '" data-style="flex-grow:' + x[2] + '" data-tip="' + esc(fmt.format(x[2]) + " caractères\n" + x[1]) + '"></span>')
        .join("") +
      "</div>" +
      '<ul class="compo-list">' +
      parts
        .map((x) => '<li><i class="c-' + x[0] + '"></i><span>' + x[1] + (x[3] ? "<small>" + esc(x[3]) + "</small>" : "") + "</span><b>" + fmt.format(x[2]) + "</b></li>")
        .join("") +
      "</ul>" +
      (Object.keys(pv.params).length ? '<p class="params">Paramètres : ' + paramText(pv.params) + "</p>" : "") +
      "</div>" +
      "<details><summary>Requête JSON complète, " + fmt.format(pv.requestChars) + " caractères</summary><pre>" + esc(pv.requestPreview) + "</pre>" +
      cutNote(pv.requestPreview, pv.requestPreview.length < pv.requestChars ? pv.requestChars : pv.requestPreview.length) +
      '<button class="ghost raw" data-raw="request" data-ts="' + c.timestamp + '">Ouvrir la requête dans l\'éditeur</button></details>' +
      "<details><summary>Réponse du provider, " + fmt.format(pv.responseChars) + " caractères" + (pv.streamEvents ? ", " + plural(pv.streamEvents, "événement", "événements") + " de stream" : "") + "</summary><pre>" + esc(pv.responsePreview) + "</pre>" +
      '<button class="ghost raw" data-raw="response" data-ts="' + c.timestamp + '">Ouvrir la réponse dans l\'éditeur</button></details>' +
      (headers.length ? "<details><summary>En-têtes HTTP de la réponse, " + headers.length + "</summary><pre>" + esc(headers.map(([k, v]) => k + ": " + v).join("\n")) + "</pre></details>" : "")
    );
  }

  function kv(label, value, cls) {
    return '<div class="kv' + (cls ? " " + cls : "") + '"><span>' + label + "</span><b>" + value + "</b></div>";
  }

  function rawDetails(summary, text, total) {
    return "<details><summary>" + summary + "</summary><pre>" + esc(text || "(vide)") + "</pre>" + cutNote(text || "", total) + "</details>";
  }

  function techStep(c, calls, d, p) {
    const isLast = c.index === calls.length;
    const reason = outcomeOf(c, isLast);
    const pv = c.provider;
    const delta = c.afterCompaction ? "résumé" : c.index === 1 ? "—" : (c.contextDelta < 0 ? "" : "+") + fmt.format(c.contextDelta);
    let h =
      '<article class="tstep"><header class="tstep-head">' +
      "<b>#" + c.index + "</b>" +
      "<span>" + (c.timestamp ? esc(when(c.timestamp)) : "") + "</span>" +
      (reason ? '<span class="outcome o-' + esc(reason) + '">stop_reason: ' + esc(reason) + "</span>" : "") +
      "<code>" + esc(c.model || p.model || "?") + "</code>" +
      (pv
        ? "<span>" + (pv.status && pv.status < 400 ? "Requête réussie" : "Requête HTTP " + esc(pv.status || "?")) +
          (pv.firstByteMs !== null ? " · début de réponse après " + seconds(pv.firstByteMs) : "") +
          (pv.durationMs !== null ? " · terminée en " + seconds(pv.durationMs) : "") + "</span>"
        : '<span class="muted">pas de log provider</span>') +
      "</header>" +
      '<div class="kvs">' +
      kv("entrée (non cachée)", fmt.format(c.input)) +
      kv("relu du cache", fmt.format(c.cacheRead), "k-cache") +
      kv("mis en cache", fmt.format(c.cacheWrite)) +
      kv("sortie", fmt.format(c.output), "k-out") +
      kv("contexte total", fmt.format(c.context)) +
      kv("Δ contexte", esc(delta)) +
      "</div>";
    if (pv) h += providerBlock(c, calls[c.index - 2]);
    h += '<ol class="blocks">';
    if (c.thinkingChars) h += '<li><span class="btype">thinking</span><span class="bmeta">' + fmt.format(c.thinkingChars) + " car.</span>" + rawDetails("contenu", c.thinking, c.thinkingChars) + "</li>";
    if (!blank(c.text)) h += '<li><span class="btype">text</span><span class="bmeta">' + fmt.format(c.textChars) + ' car.</span><pre class="inline">' + esc(c.text) + "</pre>" + cutNote(c.text, c.textChars) + "</li>";
    const shown = new Set();
    for (const tc of c.toolCalls) {
      const r = c.results.find((x) => x.toolCallId && x.toolCallId === tc.id);
      if (r) shown.add(r);
      h +=
        '<li><span class="btype">tool_use</span><code>' + esc(tc.name) + "</code>" + (tc.id ? '<span class="bmeta">' + esc(tc.id) + "</span>" : "") +
        '<pre class="inline">' + esc(emptyArgs(tc.args) ? "{}" : tc.args) + "</pre>" + cutNote(tc.args || "", tc.argsChars) + techResult(r) + "</li>";
    }
    for (const r of c.results.filter((x) => !shown.has(x))) h += '<li><span class="btype">tool_result</span><code>' + esc(r.toolName || "?") + "</code>" + techResult(r) + "</li>";
    h += "</ol>";
    for (const e of d.events.filter((x) => x.afterCall === c.index)) h += '<div class="event">' + esc(e.label) + "</div>";
    return h + "</article>";
  }

  function techResult(r) {
    if (!r) return '<div class="tres muted">→ tool_result absent de la session</div>';
    const cls = r.isError ? " error" : r.estTokens > 2000 ? " heavy" : "";
    return (
      '<div class="tres' + cls + '">→ tool_result' + (r.isError ? " (is_error)" : "") + " · " + fmt.format(r.chars) + " car. · ~" + fmt.format(r.estTokens) + " tokens</div>" +
      rawDetails("contenu", r.text, r.chars)
    );
  }

  const TOOLS = {
    read: ["Lit le fichier", ["path", "file_path", "filePath"]],
    bash: ["Lance la commande", ["command", "cmd"]],
    edit: ["Modifie le fichier", ["path", "file_path", "filePath"]],
    write: ["Écrit le fichier", ["path", "file_path", "filePath"]],
    grep: ["Cherche dans le code", ["pattern", "query"]],
    find: ["Cherche des fichiers", ["pattern", "glob", "path"]],
    ls: ["Liste le dossier", ["path"]],
  };

  function toolTarget(name, args) {
    const keys = (TOOLS[name] || [null, ["path", "file_path", "command", "pattern", "query", "url"]])[1];
    let obj = null;
    try {
      obj = JSON.parse(args);
    } catch (_) {}
    if (obj && typeof obj === "object") {
      for (const k of keys) if (typeof obj[k] === "string" && obj[k]) return obj[k];
      return "";
    }
    for (const k of keys) {
      const m = new RegExp('"' + k + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)').exec(args || "");
      if (m) return m[1].replace(/\\(.)/g, (_, ch) => (ch === "n" ? " " : ch));
    }
    return "";
  }

  const GENERIC = { read: "Lit un fichier", bash: "Lance une commande", edit: "Modifie un fichier", write: "Écrit un fichier", ls: "Liste un dossier" };

  function toolVerb(name, hasTarget) {
    if (!hasTarget && GENERIC[name]) return GENERIC[name];
    return TOOLS[name] ? TOOLS[name][0] : "Utilise l'outil " + name;
  }

  const blank = (text) => !text || /^[\s.…]*$/.test(text);
  const emptyArgs = (args) => !args || /^\s*(\{\s*\}|\[\s*\]|null|"")\s*$/.test(args);

  function outcomeOf(c, isLast) {
    if (c.stopReason) return c.stopReason;
    if (c.toolCalls.length) return "toolUse";
    return isLast ? "stop" : "";
  }

  function stepSummary(c, isLast) {
    const did = [];
    if (c.thinkingChars) did.push("réfléchi");
    if (!blank(c.text)) did.push("écrit un message");
    if (c.toolCalls.length) did.push("demandé à Pi " + (c.toolCalls.length === 1 ? "une action" : c.toolCalls.length + " actions"));
    const reason = outcomeOf(c, isLast);
    let s = did.length ? "Le modèle a " + did.join(", ").replace(/, ([^,]*)$/, " et $1") + "." : "Le contenu de cette réponse n'a pas été enregistré.";
    const end = {
      toolUse: "Il attend les résultats pour continuer.",
      stop: "C'est sa réponse finale.",
      length: "Sa réponse a été coupée : elle dépassait la longueur maximale autorisée.",
      error: "L'appel a échoué.",
      aborted: "L'appel a été interrompu.",
    }[reason];
    if (end) s += " " + end;
    const badge = reason ? '<span class="outcome o-' + esc(reason) + '">' + esc(STOP[reason] || "Fin : " + reason) + "</span>" : "";
    return badge + esc(s);
  }

  function actionItem(name, args, argsChars, r) {
    const target = toolTarget(name, args);
    let out =
      '<li class="action"><div class="action-head"><span class="verb">' + esc(toolVerb(name, !!target)) + "</span>" +
      (target ? ' <code class="target" title="' + esc(target) + '">' + esc(target.length > 120 ? target.slice(0, 120) + "…" : target) + "</code>" : "") + "</div>";
    if (r) {
      const cls = r.isError ? " error" : r.estTokens > 2000 ? " heavy" : "";
      out +=
        '<div class="tool-result' + cls + '">' +
        (r.isError
          ? "Échec. Le message d'erreur (~" + fmt.format(r.estTokens) + " tokens) est renvoyé au modèle."
          : "Résultat de ~" + fmt.format(r.estTokens) + " tokens ajouté à la conversation" + (r.estTokens > 2000 ? ", lourd : il sera relu à chaque appel suivant" : "") + ".") +
        "</div>" +
        "<details><summary>Voir le résultat</summary><pre>" + esc(r.text || "(vide)") + "</pre>" + cutNote(r.text, r.chars) + "</details>";
    } else {
      out += '<div class="tool-result muted">Résultat non enregistré dans la session.</div>';
    }
    if (!emptyArgs(args)) out += "<details><summary>Paramètres envoyés (" + fmt.format(argsChars) + " caractères)</summary><pre>" + esc(args) + "</pre>" + cutNote(args, argsChars) + "</details>";
    return out + "</li>";
  }

  // ---------- Rendu ----------

  // Clé stable d'un élément interactif, pour lui rendre le focus après un nouveau rendu.
  function focusKey(el) {
    if (!el || el === document.body || !app.contains(el)) return null;
    const d = el.dataset;
    const kind = el.tagName + "." + (el.classList[0] || "");
    const group = el.closest("[data-tabs]");
    if (group) return kind + "|tabs|" + group.dataset.tabs + "|" + d.value;
    for (const k of ["search", "filter", "sortKey", "action", "nav", "open", "scope", "model", "setting", "jump"]) {
      if (k in d) return kind + "|" + k + "|" + d[k] + "|" + (d.value || "");
    }
    return null;
  }

  // Signature de l'écran : si elle ne change pas, les blocs <details> ouverts le restent après un nouveau rendu.
  let lastSignature = "";

  function render() {
    hideTip();
    highlighted = null;
    const active = document.activeElement;
    const key = focusKey(active);
    const selection = key && active.tagName === "INPUT" && active.type !== "checkbox" ? [active.selectionStart, active.selectionEnd] : null;
    const signature = state.view + "|" + (state.current ? state.current.id : "") + "|" + state.flow;
    const open = signature === lastSignature ? [...app.querySelectorAll("details")].map((el) => el.open) : null;

    if (state.view === "detail") renderDetail();
    else renderList();

    lastSignature = signature;
    if (open) app.querySelectorAll("details").forEach((el, i) => open[i] && (el.open = true));
    if (key) {
      const el = [...app.querySelectorAll("button, input, select")].find((x) => focusKey(x) === key);
      if (el && !el.disabled) {
        el.focus({ preventScroll: true });
        if (selection && el.setSelectionRange) {
          try {
            el.setSelectionRange(selection[0], selection[1]);
          } catch (_) {}
        }
      }
    }
  }

  // Regroupe les rendus déclenchés par la frappe dans la recherche.
  let pending = 0;
  function scheduleRender() {
    if (!pending) pending = requestAnimationFrame(() => {
      pending = 0;
      render();
    });
  }

  function open(id, fromNav) {
    const p = state.prompts.find((x) => x.id === id);
    if (!p) return;
    if (state.view === "list") state.listScroll = window.scrollY;
    state.view = "detail";
    state.current = p;
    state.detail = null;
    state.menuOpen = false;
    render();
    window.scrollTo(0, 0);
    if (!fromNav) {
      const backButton = app.querySelector('[data-action="back"]');
      if (backButton) backButton.focus({ preventScroll: true });
    }
    requestDetail(p);
  }

  function step(delta) {
    if (state.view !== "detail" || !state.current) return;
    const list = filtered();
    const i = list.findIndex((x) => x.id === state.current.id);
    const target = i < 0 ? null : list[i + delta];
    if (target) open(target.id, true);
  }

  // Retour à la liste : même position de défilement, focus et surbrillance sur la ligne d'où l'on vient.
  function back() {
    const from = state.current;
    state.view = "list";
    state.detail = null;
    render();
    window.scrollTo(0, state.listScroll);
    if (!from) return;
    const link = app.querySelector('.row-link[data-open="' + CSS.escape(from.id) + '"]');
    if (!link) return;
    link.focus({ preventScroll: true });
    const row = link.closest("tr");
    // Après ← →, la ligne du prompt consulté peut être loin de la position de départ : on la ramène à l'écran.
    const bar = app.querySelector(".toolbar");
    const top = bar && getComputedStyle(bar).position === "sticky" ? bar.offsetHeight : 0;
    const r = row.getBoundingClientRect();
    if (r.top < top || r.bottom > window.innerHeight) row.scrollIntoView({ block: "center" });
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1200);
  }

  function showPrompts() {
    state.mode = "prompts";
    state.view = "list";
    state.limit = PAGE;
    saveUi();
    render();
    window.scrollTo(0, 0);
  }

  function sortBy(key) {
    const sort = state.sorts[state.mode];
    if (sort.key === key) sort.dir = sort.dir === "desc" ? "asc" : "desc";
    else state.sorts[state.mode] = { key, dir: "desc" };
    state.limit = PAGE;
    saveUi();
    render();
  }

  function jump(id) {
    const target = document.getElementById(id);
    if (!target) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }

  // Une seule demande de détail à la fois : pendant un prompt en cours, les mises à jour arrivées entre-temps
  // sont regroupées en une seule relecture, lancée quand la réponse précédente est reçue.
  let awaitingDetail = false;
  let staleDetail = false;

  function requestDetail(p) {
    state.requestId += 1;
    awaitingDetail = true;
    staleDetail = false;
    vscode.postMessage({ type: "detail", id: state.requestId, file: p.sessionFile, entryId: p.entryId, sessionId: p.sessionId });
  }

  // ---------- Infobulles et surbrillance croisée graphique / tableau ----------

  // Une seule infobulle, hors de #app. Contenu inséré en textContent : les prompts sont des données non fiables.
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.appendChild(tip);
  let tipFor = null;

  function showTip(el) {
    tipFor = el;
    const lines = el.dataset.tip.split("\n");
    tip.replaceChildren(
      ...lines.map((line, i) => {
        const node = document.createElement(i ? "span" : "strong");
        node.textContent = line;
        return node;
      }),
    );
    tip.hidden = false;
    const anchor = el.querySelector(".col") || el;
    const r = anchor.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
    let top = r.top - h - 8;
    if (top < 8) top = r.bottom + 8;
    tip.style.left = left + "px";
    tip.style.top = top + "px";
  }

  function hideTip() {
    tipFor = null;
    tip.hidden = true;
  }

  let highlighted = null;

  function highlight(el) {
    const id = el ? el.dataset.pid : null;
    if (id === highlighted) return;
    for (const n of app.querySelectorAll(".hl")) n.classList.remove("hl");
    highlighted = id;
    if (id) for (const n of app.querySelectorAll('[data-pid="' + CSS.escape(id) + '"]')) n.classList.add("hl");
  }

  app.addEventListener("mouseover", (e) => {
    const el = e.target.closest("[data-tip]");
    if (el && el !== tipFor) showTip(el);
    else if (!el && tipFor) hideTip();
    highlight(e.target.closest("[data-pid]"));
  });
  app.addEventListener("mouseleave", () => {
    hideTip();
    highlight(null);
  });
  // Au focus, seulement pendant une navigation au clavier : un focus posé par le code après un clic n'affiche rien.
  app.addEventListener("focusin", (e) => {
    const el = e.target.closest("[data-tip]");
    if (el && e.target.matches(":focus-visible")) showTip(el);
  });
  app.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, { passive: true });

  // ---------- Toasts ----------

  // Toasts : hors de #app pour survivre aux re-rendus. Un toast de même id remplace le précédent.
  const toastRegion = document.createElement("div");
  toastRegion.className = "toasts";
  toastRegion.setAttribute("role", "status");
  toastRegion.setAttribute("aria-live", "polite");
  document.body.appendChild(toastRegion);
  const TOAST_MS = 5000;
  const TOAST_ICON = { info: "i", success: "✓", error: "!" };

  function closeToast(el) {
    clearTimeout(el._timer);
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 160);
  }

  function armToast(el, ms) {
    clearTimeout(el._timer);
    el._timer = setTimeout(() => closeToast(el), ms || TOAST_MS);
  }

  function showToast(t) {
    const old = toastRegion.querySelector('[data-toast-id="' + CSS.escape(t.id) + '"]');
    const el = document.createElement("div");
    el.className = "toast " + (TOAST_ICON[t.kind] ? t.kind : "info");
    el.dataset.toastId = t.id;
    if (t.kind === "error") el.setAttribute("role", "alert");
    el.innerHTML =
      '<span class="toast-icon" aria-hidden="true">' + (t.busy ? '<span class="spinner"></span>' : TOAST_ICON[t.kind] || "i") + "</span>" +
      '<div class="toast-body"><p>' + esc(t.text) + "</p>" +
      (t.actions && t.actions.length
        ? '<div class="toast-actions">' + t.actions.map((a) => '<button data-toast-action="' + esc(a.id) + '">' + esc(a.label) + "</button>").join("") + "</div>"
        : "") +
      "</div>" +
      '<button class="toast-close" aria-label="Fermer" title="Fermer">×</button>';
    if (old) old.replaceWith(el);
    else toastRegion.appendChild(el);
    // Fermeture auto après 5 s, sauf opération en cours ou choix attendu. Le survol suspend le délai.
    if (!t.busy && !(t.actions && t.actions.length)) {
      armToast(el, t.ms);
      el.addEventListener("mouseenter", () => clearTimeout(el._timer));
      el.addEventListener("mouseleave", () => armToast(el, t.ms));
    }
  }

  toastRegion.addEventListener("click", (e) => {
    const button = e.target.closest("button");
    if (!button) return;
    const el = button.closest(".toast");
    if (button.classList.contains("toast-close")) return closeToast(el);
    if (button.dataset.toastAction) {
      vscode.postMessage({ type: "toastAction", action: button.dataset.toastAction });
      // « Voir les changements » laisse le choix ouvert ; les autres actions seront suivies d'un nouveau toast.
      if (button.dataset.toastAction !== "changes") closeToast(el);
    }
  });

  // ---------- Événements ----------

  let refreshTimer = 0;

  function closeMenu() {
    if (!state.menuOpen) return;
    state.menuOpen = false;
    render();
  }

  app.addEventListener("click", (e) => {
    const target = e.target.closest("button");
    if (!target) {
      // Un clic n'importe où sur une ligne fait comme son lien principal (sauf sélection de texte en cours).
      const row = e.target.closest("tr.row");
      if (row && !e.target.closest("a, input, select, details") && !String(window.getSelection() || "")) {
        const link = row.querySelector(".row-link");
        if (link) link.click();
      }
      return;
    }
    if (target.disabled || target.getAttribute("aria-disabled") === "true") return;
    const d = target.dataset;
    if (d.open) return open(d.open);
    if (d.nav) return step(d.nav === "prev" ? -1 : 1);
    if (d.sortKey) return sortBy(d.sortKey);
    if (d.jump) return jump(d.jump);
    if (d.scope === "session") {
      state.scope = { type: "session", value: d.value, label: "Session : " + clip(sessionTitle(d.value), 40) };
      return showPrompts();
    }
    if (d.scope === "day") {
      const day = Number(d.value);
      state.scope = { type: "day", value: day, label: "Jour : " + relDay(day) };
      if (day < since()) state.period = "all";
      return showPrompts();
    }
    if (d.model) {
      state.model = d.model;
      return showPrompts();
    }
    if (d.raw && state.current) {
      return vscode.postMessage({
        type: "openRaw",
        file: state.current.sessionFile,
        sessionId: state.current.sessionId,
        timestamp: Number(d.ts),
        part: d.raw,
      });
    }
    switch (d.action) {
      case "refresh":
        if (state.refreshing) return;
        state.refreshing = true;
        render();
        vscode.postMessage({ type: "refresh" });
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          if (!state.refreshing) return;
          state.refreshing = false;
          render();
        }, 8000);
        return;
      case "menu":
        state.menuOpen = !state.menuOpen;
        return render();
      case "check-update":
        closeMenu();
        return vscode.postMessage({ type: "checkForUpdates" });
      case "install":
        closeMenu();
        return vscode.postMessage({ type: "installLogger" });
      case "clear-scope":
        state.scope = null;
        state.limit = PAGE;
        return render();
      case "clear-flagged":
        state.flaggedOnly = false;
        state.limit = PAGE;
        return render();
      case "toggle-flagged":
        state.flaggedOnly = !state.flaggedOnly;
        state.limit = PAGE;
        return render();
      case "clear-filters":
        clearFilters();
        return render();
      case "period-next":
        state.period = NEXT_PERIOD[state.period] || "all";
        state.limit = PAGE;
        saveUi();
        return render();
      case "more-rows":
        state.limit += PAGE;
        return render();
      case "back":
        return back();
      case "expand":
        if (state.current) {
          if (state.expanded.has(state.current.id)) state.expanded.delete(state.current.id);
          else state.expanded.add(state.current.id);
        }
        return render();
      case "toggle-all": {
        const all = [...app.querySelectorAll("#sec-flow details")];
        const openAll = all.some((el) => !el.open);
        for (const el of all) el.open = openAll;
        target.textContent = openAll ? "Tout replier" : "Tout déplier";
        return;
      }
    }
    const group = target.closest("[data-tabs]");
    if (!group) return;
    const name = group.dataset.tabs;
    if (name === "theme") {
      document.documentElement.dataset.theme = d.value;
      vscode.postMessage({ type: "setTheme", theme: d.value });
      return render();
    }
    state[name] = d.value;
    state.limit = PAGE;
    saveUi();
    render();
  });

  // Un clic hors du menu le referme.
  document.addEventListener("click", (e) => {
    if (state.menuOpen && !e.target.closest(".menu-anchor")) closeMenu();
  });

  document.addEventListener("keydown", (e) => {
    const typing = e.target.closest && e.target.closest("input, select, textarea");
    if (e.key === "Escape") {
      if (state.menuOpen) {
        closeMenu();
        const button = app.querySelector('[data-action="menu"]');
        if (button) button.focus();
        return;
      }
      if (tipFor) hideTip();
      if (e.target.matches && e.target.matches("[data-search]")) {
        if (state.query) {
          state.query = "";
          state.limit = PAGE;
          render();
        } else {
          e.target.blur();
        }
        return;
      }
      if (state.view === "detail") {
        e.preventDefault();
        back();
      }
      return;
    }
    if (typing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "/" && state.view === "list" && state.mode === "prompts") {
      const search = app.querySelector("[data-search]");
      if (search) {
        e.preventDefault();
        search.focus();
        search.select();
      }
      return;
    }
    if (state.view === "detail" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      step(e.key === "ArrowLeft" ? -1 : 1);
    }
  });

  app.addEventListener("input", (e) => {
    if (!e.target.matches("[data-search]")) return;
    state.query = e.target.value;
    state.limit = PAGE;
    scheduleRender();
  });

  app.addEventListener("change", (e) => {
    const setting = e.target.dataset && e.target.dataset.setting;
    if (setting) {
      state.settings[setting] = e.target.checked;
      return vscode.postMessage({ type: "setSetting", key: setting, value: e.target.checked });
    }
    const name = e.target.dataset && e.target.dataset.filter;
    if (!name) return;
    state[name] = e.target.value;
    state.limit = PAGE;
    render();
  });

  window.addEventListener("message", (e) => {
    const msg = e.data || {};
    if (msg.type === "ui") {
      applyUi(msg.ui);
      render();
    }
    if (msg.type === "data") {
      state.prompts = msg.prompts;
      state.dirs = msg.dirs;
      state.loaded = true;
      const refreshed = state.refreshing;
      if (refreshed) {
        state.refreshing = false;
        clearTimeout(refreshTimer);
        showToast({ id: "refresh", kind: "success", text: "Sessions relues : " + plural(state.prompts.length, "prompt", "prompts") + ".", ms: 2500 });
      }
      if (state.view === "list") render();
      else if (state.current) {
        const fresh = state.prompts.find((x) => x.id === state.current.id);
        if (fresh && fresh.total !== state.current.total) {
          state.current = fresh;
          if (awaitingDetail) staleDetail = true;
          else requestDetail(fresh);
        }
        if (refreshed) render();
      }
    }
    if (msg.type === "toast" && msg.toast && typeof msg.toast.text === "string") showToast(msg.toast);
    if (msg.type === "settings") {
      state.settings = { ...state.settings, ...msg.settings };
      if (state.menuOpen) render();
    }
    if (msg.type === "theme" && THEMES[msg.theme] && msg.theme !== theme()) {
      document.documentElement.dataset.theme = msg.theme;
      render();
    }
    if (msg.type === "detail" && msg.id === state.requestId) {
      awaitingDetail = false;
      if (state.view !== "detail") return;
      state.detail = msg.detail;
      render();
      if (staleDetail && state.current) requestDetail(state.current);
    }
  });

  render();
  vscode.postMessage({ type: "ready" });
})();
