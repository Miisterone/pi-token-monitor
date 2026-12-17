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
  const state = {
    prompts: [],
    dirs: [],
    period: "today",
    project: "",
    model: "",
    sort: "recent",
    mode: "prompts",
    sessionSort: "recent",
    modelSort: "usage",
    // Restriction posée depuis une autre vue (une session, un jour) : { type, value, label } ou null.
    scope: null,
    view: "list",
    current: null,
    detail: null,
    requestId: 0,
    flow: (vscode.getState() || {}).flow || "tech",
    menuOpen: false,
    settings: { checkForUpdates: true },
  };

  const THEMES = { auto: "Auto", light: "Clair", dark: "Sombre" };
  const theme = () => document.documentElement.dataset.theme || "auto";

  const PERIODS = [
    ["today", "Aujourd'hui"],
    ["7", "7 jours"],
    ["30", "30 jours"],
    ["all", "Tout"],
  ];
  const STOP = {
    toolUse: "Appelle un outil",
    stop: "Réponse finale",
    length: "Coupé par la limite de sortie",
    error: "Erreur",
    aborted: "Interrompu",
  };
  const PERIOD_PHRASE ={ today: "Aujourd'hui", "7": "Sur 7 jours", "30": "Sur 30 jours", all: "Depuis le début" };

  function esc(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function compact(v) {
    if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1).replace(".", ",") + " M";
    if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e5 ? 0 : 1).replace(".", ",") + " k";
    return String(Math.round(v));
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

  // Signes de gaspillage d'un prompt : libellé court pour le tableau, explication pour le détail.
  function issues(p) {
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
    return list.length ? '<div class="flags">' + list.map((i) => '<span class="flag" title="' + esc(i.long) + '">' + esc(i.short) + "</span>").join("") + "</div>" : "";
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

  function when(ts) {
    const d = new Date(ts);
    const time = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === new Date().toDateString()) return time;
    return d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) + ", " + time;
  }

  function inScope(p) {
    const scope = state.scope;
    if (!scope) return true;
    if (scope.type === "session") return p.sessionId === scope.value;
    if (scope.type === "day") return p.timestamp >= scope.value && p.timestamp < nextDay(scope.value);
    return true;
  }

  // La vue Modèles compare tous les modèles : elle ignore le filtre de modèle.
  function filtered() {
    const from = since();
    const model = state.mode === "models" && state.view === "list" ? "" : state.model;
    return state.prompts.filter(
      (p) => p.timestamp >= from && (!state.project || p.project === state.project) && (!model || p.model === model) && inScope(p),
    );
  }

  const MODES = [
    ["prompts", "Prompts"],
    ["sessions", "Sessions"],
    ["days", "Jours"],
    ["models", "Modèles"],
  ];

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

  function options(values, current, label) {
    return (
      '<option value="">' + label + "</option>" +
      values.map((v) => '<option value="' + esc(v) + '"' + (v === current ? " selected" : "") + ">" + esc(v) + "</option>").join("")
    );
  }

  function tabs(name, items, current) {
    return (
      '<div class="tabs" role="group" data-tabs="' + name + '">' +
      items.map(([value, label]) => '<button data-value="' + value + '" aria-pressed="' + (value === current) + '">' + label + "</button>").join("") +
      "</div>"
    );
  }

  function header() {
    const where = state.dirs.length ? state.dirs.join(", ") : "aucun dossier de sessions trouvé, voir le réglage piTokenMonitor.sessionsPath";
    return (
      '<div class="top"><div><h1 data-style="display:inline">Tokens Pi</h1>' + (app.dataset.version ? '<span class="version">v' + esc(app.dataset.version) + "</span>" : "") + '<span class="where">' + esc(where) + "</span></div>" +
      '<span class="top-actions"><button class="ghost" data-action="refresh">Refresh les données</button>' +
      '<span class="menu-anchor"><button class="ghost" data-action="menu" aria-haspopup="true" aria-expanded="' + state.menuOpen + '">Réglages</button>' +
      (state.menuOpen ? settingsMenu() : "") +
      "</span></span></div>"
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
      "</div>"
    );
  }

  // Prompts les plus lourds parmi les blocs visibles du ruban (les 120 derniers).
  function ribbonHeaviest(list) {
    const strip = list.slice(-120);
    const max = Math.max(...strip.map((p) => p.total));
    return new Set(strip.filter((p) => p.total === max).map((p) => p.id));
  }

  function ribbon(activeId) {
    const list = filtered();
    if (!list.length) return "";
    const strip = list.slice(-120);
    const heaviest = ribbonHeaviest(list);
    const max = Math.max(...strip.map((p) => p.total), 1);
    const ticks = [max, max / 2];
    return (
      '<div class="ribbon-head"><span>Tokens par prompt, dans l\'ordre chronologique. Clique sur une barre pour le détail.</span>' +
      '<span class="keys"><span class="key"><i class="k-fresh"></i>nouveaux</span><span class="key"><i class="k-cache"></i>relus du cache</span><span class="key"><i></i>le plus lourd</span></span></div>' +
      '<div class="chart"><div class="axis">' + ticks.map((t) => "<span>" + compact(t) + "</span>").join("") + "<span>0</span></div>" +
      '<div class="plot">' +
      strip
        .map((p) => {
          const cache = Math.min(p.cacheRead || 0, p.total);
          const rate = cacheRate(p);
          return (
            '<button class="bar' + (heaviest.has(p.id) ? " heavy" : "") + (p.id === activeId ? " current" : "") + '" data-open="' + esc(p.id) +
            '" title="' + esc(when(p.timestamp) + " : " + fmt.format(p.total) + " tokens (" + fmt.format(cache) + " relus du cache, taux de cache " + pct(rate) + "), " + p.calls + " appels\n" + p.text) +
            '" aria-label="' + esc(p.text + ", " + fmt.format(p.total) + " tokens") + '">' +
            '<span class="col" data-style="height:' + Math.max((p.total / max) * 100, 1.5) + '%">' +
            '<span class="fresh" data-style="flex-grow:' + Math.max(p.total - cache, 0) + '"></span>' +
            '<span class="cache" data-style="flex-grow:' + cache + '"></span></span></button>'
          );
        })
        .join("") +
      "</div></div>" +
      '<div class="ribbon-foot"><span>' + when(strip[0].timestamp) + "</span><span>" + when(strip[strip.length - 1].timestamp) + "</span></div>"
    );
  }

  function renderList() {
    const projects = [...new Set(state.prompts.map((p) => p.project))].sort();
    const models = [...new Set(state.prompts.map((p) => p.model).filter(Boolean))].sort();
    const list = filtered();
    const sorts = {
      prompts: ["sort", [["recent", "Plus récents"], ["total", "Plus lourds"], ["flagged", "Signalés"]], state.sort],
      sessions: ["sessionSort", [["recent", "Plus récentes"], ["total", "Plus lourdes"]], state.sessionSort],
      models: ["modelSort", [["usage", "Plus utilisés"], ["avg", "Plus économes"]], state.modelSort],
    }[state.mode];

    let html =
      header() +
      '<div class="modes">' + tabs("mode", MODES, state.mode) + "</div>" +
      '<div class="filters">' +
      tabs("period", PERIODS, state.period) +
      '<select data-filter="project" aria-label="Projet">' + options(projects, state.project, "Tous les projets") + "</select>" +
      (state.mode === "models" ? "" : '<select data-filter="model" aria-label="Modèle">' + options(models, state.model, "Tous les modèles") + "</select>") +
      (state.scope
        ? '<span class="chip">' + esc(state.scope.label) + '<button data-action="clear-scope" title="Retirer ce filtre" aria-label="Retirer ce filtre">×</button></span>'
        : "") +
      '<span class="spacer"></span>' +
      (sorts ? tabs(...sorts) : "") +
      "</div>";

    if (list.length === 0) {
      html += '<p class="empty">Aucun prompt sur cette période. Envoie un message à Pi, il apparaîtra ici en quelques secondes.</p>';
      app.innerHTML = html;
      return;
    }
    if (state.mode === "sessions") {
      app.innerHTML = html + sessionsView(list);
      return;
    }
    if (state.mode === "days") {
      app.innerHTML = html + daysView(list);
      return;
    }
    if (state.mode === "models") {
      app.innerHTML = html + modelsView(list);
      return;
    }

    const total = list.reduce((s, p) => s + p.total, 0);
    const avg = total / list.length;
    const biggest = list.slice(-120).reduce((a, b) => (b.total > a.total ? b : a));
    const heaviest = ribbonHeaviest(list);
    const rate = cacheRate(list);
    const flagged = list.filter((p) => issues(p).length).length;

    html +=
      '<p class="lead">' + PERIOD_PHRASE[state.period] + ", " + plural(list.length, "prompt a", "prompts ont") +
      " consommé <strong>" + compact(total) + " tokens</strong>, soit " + compact(avg) + " par prompt en moyenne.</p>" +
      '<p class="support">Le plus lourd, <q>' + esc(biggest.text.slice(0, 80) || "sans texte") + "</q>, a pris " +
      compact(biggest.total) + " tokens en " + plural(biggest.calls, "appel", "appels") + " au modèle. " +
      (rate === null
        ? "Aucun contexte envoyé au modèle sur cette période."
        : "Taux de cache : <strong>" + pct(rate) + "</strong> du contexte envoyé au modèle a été relu depuis le cache" +
          (rate < LOW_CACHE ? ", c'est peu : le provider réutilise mal le début de la conversation." : ".")) +
      (flagged ? " " + plural(flagged, "prompt présente", "prompts présentent") + ' un signe de gaspillage, <button class="link" data-sort="flagged">voir lesquels</button>.' : "") +
      "</p>";

    html += ribbon(null);

    let rows;
    if (state.sort === "total") rows = [...list].sort((a, b) => b.total - a.total);
    else if (state.sort === "flagged") rows = list.filter((p) => issues(p).length).sort((a, b) => b.total - a.total);
    else rows = [...list].reverse();
    rows = rows.slice(0, 300);
    html +=
      '<div class="table-wrap"><table><thead><tr>' +
      "<th>Heure</th><th>Prompt</th>" +
      '<th class="num">Appels<span>requêtes au modèle</span></th>' +
      '<th class="num hide-sm">Outils<span>read, grep, edit…</span></th>' +
      '<th class="num">Entrée<span>envoyés au modèle</span></th>' +
      '<th class="num hide-sm">Cache<span>relus du cache</span></th>' +
      '<th class="num">% cache<span>du contexte</span></th>' +
      '<th class="num">Sortie<span>écrits par le modèle</span></th>' +
      '<th class="num">Total</th><th></th>' +
      "</tr></thead><tbody>" +
      rows
        .map(
          (p) =>
            "<tr" + (heaviest.has(p.id) ? ' class="heavy"' : "") + ">" +
            '<td class="when">' + when(p.timestamp) + "</td>" +
            '<td class="what"><div class="text" title="' + esc(p.text) + '">' + esc(p.text || "sans texte") + "</div>" +
            '<div class="meta">' + esc(p.project) + (p.model ? ", " + esc(p.model) : "") + "</div>" + flags(p) + "</td>" +
            '<td class="num" data-label="Appels">' + p.calls + "</td>" +
            '<td class="num hide-sm">' + p.toolCalls + "</td>" +
            '<td class="num" data-label="Entrée">' + fmt.format(p.input) + "</td>" +
            '<td class="num hide-sm">' + fmt.format(p.cacheRead) + "</td>" +
            cacheCell(p) +
            '<td class="num" data-label="Sortie">' + fmt.format(p.output) + "</td>" +
            '<td class="num total">' + fmt.format(p.total) + "</td>" +
            '<td><button class="more" data-open="' + esc(p.id) + '">Voir plus</button></td>' +
            "</tr>",
        )
        .join("") +
      "</tbody></table></div>" +
      (state.sort === "flagged" && !rows.length ? '<p class="empty">Aucun signe de gaspillage sur cette période.</p>' : "");

    app.innerHTML = html;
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

  function meter(value, max) {
    return '<span class="meter"><i data-style="width:' + Math.max((value / (max || 1)) * 100, 1) + '%"></i></span>';
  }

  function sessionTitle(sessionId) {
    const first = state.prompts.find((p) => p.sessionId === sessionId && p.text);
    return first ? first.text : "sans texte";
  }

  function sessionsView(list) {
    const groups = groupBy(list, (p) => p.sessionId);
    const total = groups.reduce((s, g) => s + g.total, 0);
    const biggest = groups.reduce((a, b) => (b.total > a.total ? b : a));
    const rows = state.sessionSort === "total" ? [...groups].sort((a, b) => b.total - a.total) : [...groups].sort((a, b) => b.last - a.last);
    const max = Math.max(...groups.map((g) => g.total), 1);
    return (
      '<p class="lead">' + PERIOD_PHRASE[state.period] + ", " + plural(groups.length, "session", "sessions") + " Pi, <strong>" + compact(total) +
      " tokens</strong>, soit " + compact(total / groups.length) + " par session en moyenne.</p>" +
      '<p class="support">La plus lourde, <q>' + esc(sessionTitle(biggest.key).slice(0, 80)) + "</q>, a pris " + compact(biggest.total) + " tokens en " +
      plural(biggest.prompts.length, "prompt", "prompts") + ". Plus une session s'allonge, plus chaque prompt relit d'historique.</p>" +
      '<div class="table-wrap"><table><thead><tr>' +
      "<th>Dernier prompt</th><th>Session</th>" +
      '<th class="num">Prompts</th>' +
      '<th class="num hide-sm">Appels<span>requêtes au modèle</span></th>' +
      '<th class="num">% cache<span>du contexte</span></th>' +
      '<th class="num">Total</th><th class="hide-sm"></th><th></th>' +
      "</tr></thead><tbody>" +
      rows
        .slice(0, 300)
        .map((g) => {
          const models = [...new Set(g.prompts.map((p) => p.model).filter(Boolean))];
          const title = sessionTitle(g.key);
          return (
            "<tr" + (g === biggest ? ' class="heavy"' : "") + ">" +
            '<td class="when">' + when(g.last) + "</td>" +
            '<td class="what"><div class="text" title="' + esc(title) + '">' + esc(title) + "</div>" +
            '<div class="meta">' + esc(g.prompts[0].project) + (models.length ? ", " + esc(models.join(", ")) : "") + ", depuis " + when(g.first) + "</div>" +
            (g.flagged ? '<div class="flags"><span class="flag">' + plural(g.flagged, "prompt signalé", "prompts signalés") + "</span></div>" : "") + "</td>" +
            '<td class="num" data-label="Prompts">' + g.prompts.length + "</td>" +
            '<td class="num hide-sm">' + fmt.format(g.calls) + "</td>" +
            cacheCell(g) +
            '<td class="num total">' + fmt.format(g.total) + "</td>" +
            '<td class="hide-sm">' + meter(g.total, max) + "</td>" +
            '<td><button class="more" data-scope="session" data-value="' + esc(g.key) + '">Voir les prompts</button></td>' +
            "</tr>"
          );
        })
        .join("") +
      "</tbody></table></div>"
    );
  }

  // Un groupe par jour de la période, jours sans prompt compris, du plus ancien au plus récent.
  function dailyGroups(list) {
    const byDay = new Map(groupBy(list, (p) => dayStart(p.timestamp)).map((g) => [g.key, g]));
    const keys = [...byDay.keys()];
    const day = state.scope && state.scope.type === "day";
    // Toute la période, jours vides compris ; "Tout" part du premier prompt.
    const from = Math.min(day || state.period === "all" ? Infinity : dayStart(since()), ...keys);
    const to = day ? Math.max(...keys) : Math.max(dayStart(Date.now()), ...keys);
    const days = [];
    for (let d = from; d <= to; d = nextDay(d)) {
      days.push(byDay.get(d) || { key: d, prompts: [], calls: 0, toolCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, flagged: 0 });
    }
    return days;
  }

  function trendSentence(days) {
    if (days.length < 4) return "";
    const half = Math.floor(days.length / 2);
    const sum = (arr) => arr.reduce((s, g) => s + g.total, 0);
    const before = sum(days.slice(0, half)) / half;
    const after = sum(days.slice(days.length - half)) / half;
    if (!before) return "";
    const change = Math.round(((after - before) / before) * 100);
    if (Math.abs(change) < 10) return " La consommation est stable entre la première et la seconde moitié de la période.";
    return (
      " Sur la seconde moitié de la période, la consommation quotidienne est en " + (change > 0 ? "hausse" : "baisse") + " de <strong>" +
      Math.abs(change) + " %</strong> par rapport à la première."
    );
  }

  function daysView(list) {
    const days = dailyGroups(list);
    const active = days.filter((g) => g.prompts.length);
    const total = active.reduce((s, g) => s + g.total, 0);
    const peak = active.reduce((a, b) => (b.total > a.total ? b : a));
    const strip = days.slice(-120);
    const max = Math.max(...strip.map((g) => g.total), 1);
    let html =
      '<p class="lead">' + PERIOD_PHRASE[state.period] + ", <strong>" + compact(total / active.length) + " tokens</strong> par jour d'activité en moyenne, sur " +
      plural(active.length, "jour actif", "jours actifs") + (days.length > active.length ? " (" + plural(days.length, "jour", "jours") + " au total)" : "") + ".</p>" +
      '<p class="support">Le jour le plus chargé, ' + dayLabel(peak.key, true) + ", a pris " + compact(peak.total) + " tokens en " +
      plural(peak.prompts.length, "prompt", "prompts") + "." + trendSentence(days) + "</p>";
    html +=
      '<div class="ribbon-head"><span>Tokens par jour. Clique sur une barre pour voir les prompts du jour.</span>' +
      '<span class="keys"><span class="key"><i class="k-fresh"></i>nouveaux</span><span class="key"><i class="k-cache"></i>relus du cache</span><span class="key"><i></i>le plus chargé</span></span></div>' +
      '<div class="chart"><div class="axis"><span>' + compact(max) + "</span><span>" + compact(max / 2) + "</span><span>0</span></div>" +
      '<div class="plot">' +
      strip
        .map((g) => {
          const cache = Math.min(g.cacheRead, g.total);
          const label = dayLabel(g.key, true) + " : " + (g.prompts.length ? fmt.format(g.total) + " tokens, " + plural(g.prompts.length, "prompt", "prompts") + ", taux de cache " + pct(cacheRate(g)) : "aucun prompt");
          return (
            '<button class="bar' + (g === peak ? " heavy" : "") + '"' + (g.prompts.length ? ' data-scope="day" data-value="' + g.key + '"' : " disabled") +
            ' title="' + esc(label) + '" aria-label="' + esc(label) + '">' +
            '<span class="col" data-style="height:' + (g.total ? Math.max((g.total / max) * 100, 1.5) : 0) + '%">' +
            '<span class="fresh" data-style="flex-grow:' + Math.max(g.total - cache, 0) + '"></span>' +
            '<span class="cache" data-style="flex-grow:' + cache + '"></span></span></button>'
          );
        })
        .join("") +
      "</div></div>" +
      '<div class="ribbon-foot"><span>' + dayLabel(strip[0].key) + "</span><span>" + dayLabel(strip[strip.length - 1].key) + "</span></div>";
    html +=
      '<div class="table-wrap"><table><thead><tr>' +
      "<th>Jour</th>" +
      '<th class="num">Prompts</th>' +
      '<th class="num hide-sm">Appels<span>requêtes au modèle</span></th>' +
      '<th class="num hide-sm">Entrée<span>envoyés au modèle</span></th>' +
      '<th class="num hide-sm">Sortie<span>écrits par le modèle</span></th>' +
      '<th class="num">% cache<span>du contexte</span></th>' +
      '<th class="num">Total</th><th class="what"></th><th></th>' +
      "</tr></thead><tbody>" +
      [...active]
        .reverse()
        .slice(0, 300)
        .map(
          (g) =>
            "<tr" + (g === peak ? ' class="heavy"' : "") + ">" +
            '<td class="when">' + dayLabel(g.key, true) + "</td>" +
            '<td class="num" data-label="Prompts">' + g.prompts.length + "</td>" +
            '<td class="num hide-sm">' + fmt.format(g.calls) + "</td>" +
            '<td class="num hide-sm">' + fmt.format(g.input) + "</td>" +
            '<td class="num hide-sm">' + fmt.format(g.output) + "</td>" +
            cacheCell(g) +
            '<td class="num total">' + fmt.format(g.total) + "</td>" +
            '<td class="what">' + (g.flagged ? '<span class="flag">' + plural(g.flagged, "prompt signalé", "prompts signalés") + "</span>" : "") + "</td>" +
            '<td><button class="more" data-scope="day" data-value="' + g.key + '">Voir les prompts</button></td>' +
            "</tr>",
        )
        .join("") +
      "</tbody></table></div>";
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
    const rows = state.modelSort === "avg" ? [...groups].sort((a, b) => a.avg - b.avg) : [...groups].sort((a, b) => b.prompts.length - a.prompts.length || b.total - a.total);
    const maxAvg = Math.max(...groups.map((g) => g.avg), 1);
    const leanest = groups.reduce((a, b) => (b.avg < a.avg ? b : a));
    const hungriest = groups.reduce((a, b) => (b.avg > a.avg ? b : a));
    let html =
      '<p class="lead">' + PERIOD_PHRASE[state.period] + ", " + plural(groups.length, "modèle utilisé", "modèles utilisés") + " pour " +
      plural(list.length, "prompt", "prompts") + ", <strong>" + compact(total) + " tokens</strong>.</p>";
    html +=
      '<p class="support">' +
      (groups.length > 1
        ? "Par prompt, le plus économe est <q>" + esc(leanest.key) + "</q> (" + compact(leanest.avg) + " tokens en moyenne) et le plus gourmand <q>" +
          esc(hungriest.key) + "</q> (" + compact(hungriest.avg) + "). Les prompts diffèrent d'un modèle à l'autre : la comparaison vaut surtout pour des tâches proches."
        : "Un seul modèle sur cette période : changez de période ou de projet pour en comparer plusieurs.") +
      "</p>";
    html +=
      '<div class="table-wrap"><table><thead><tr>' +
      "<th>Modèle</th>" +
      '<th class="num">Prompts</th>' +
      '<th class="num">Par prompt<span>tokens en moyenne</span></th><th class="hide-sm"></th>' +
      '<th class="num hide-sm">Appels<span>par prompt</span></th>' +
      '<th class="num hide-sm">Sortie<span>par prompt</span></th>' +
      '<th class="num">% cache<span>du contexte</span></th>' +
      '<th class="num">Signalés<span>part des prompts</span></th>' +
      '<th class="num">Total<span>part du total</span></th><th></th>' +
      "</tr></thead><tbody>" +
      rows
        .map(
          (g) =>
            "<tr" + (groups.length > 1 && g === hungriest ? ' class="heavy"' : "") + ">" +
            '<td class="what"><div class="text" title="' + esc(g.key) + '">' + esc(g.key) + "</div>" +
            '<div class="meta">' + plural(new Set(g.prompts.map((p) => p.project)).size, "projet", "projets") + ", dernier usage " + when(g.last) + "</div></td>" +
            '<td class="num" data-label="Prompts">' + fmt.format(g.prompts.length) + "</td>" +
            '<td class="num total" data-label="Par prompt">' + fmt.format(Math.round(g.avg)) + "</td>" +
            '<td class="hide-sm">' + meter(g.avg, maxAvg) + "</td>" +
            '<td class="num hide-sm">' + g.avgCalls.toFixed(1).replace(".", ",") + "</td>" +
            '<td class="num hide-sm">' + fmt.format(Math.round(g.avgOutput)) + "</td>" +
            cacheCell(g) +
            '<td class="num" data-label="Signalés">' + Math.round((g.flagged / g.prompts.length) * 100) + " %</td>" +
            '<td class="num" data-label="Total">' + compact(g.total) + "<span class=\"share\">" + Math.round((g.total / (total || 1)) * 100) + " %</span></td>" +
            "<td>" + (g.key === NO_MODEL ? "" : '<button class="more" data-model="' + esc(g.key) + '">Voir les prompts</button>') + "</td>" +
            "</tr>",
        )
        .join("") +
      "</tbody></table></div>";
    return html;
  }

  function cacheCell(p) {
    const rate = cacheRate(p);
    const low = rate !== null && rate < LOW_CACHE;
    return (
      '<td class="num rate' + (low ? " low" : "") + '" data-label="% cache"' +
      (low ? ' title="Moins de la moitié du contexte a été relue depuis le cache"' : "") + ">" + pct(rate) + "</td>"
    );
  }

  function cutNote(shown, full) {
    return full > shown.length ? '<div class="cut">Tronqué : ' + fmt.format(shown.length) + " premiers caractères sur " + fmt.format(full) + ".</div>" : "";
  }

  function renderDetail() {
    const p = state.current;
    const d = state.detail;
    let html = header() + '<div class="detail-ribbon">' + ribbon(p ? p.id : null) + "</div>" + '<p data-style="margin:18px 0 0"><button class="back" data-action="back">Retour aux prompts</button></p>';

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
    const long = d.text.length > 600;
    html +=
      '<div class="quote' + (long ? " long" : "") + '" id="quote">' + esc(d.text || "sans texte") + "</div>" +
      (long ? '<button class="expand" data-action="expand">Afficher tout le prompt</button>' : "") +
      '<p class="meta-line">Envoyé ' + (when(d.timestamp).includes(",") ? "le " : "à ") + when(d.timestamp) +
      " dans " + esc(p.project) + (p.model ? " avec " + esc(p.model) : "") + ". " +
      plural(calls.length, "appel", "appels") + " au modèle, " + plural(totalTools, "outil utilisé", "outils utilisés") +
      ", " + fmt.format(p.total) + " tokens au total" + (cacheRate(p) !== null ? ", taux de cache " + pct(cacheRate(p)) : "") + ".</p>";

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
    if (found.length) {
      html +=
        "<section><h2>Points d'attention</h2>" +
        '<ul class="issues">' + found.map((i) => '<li><span class="flag">' + esc(i.short) + "</span>" + esc(i.long) + "</li>").join("") + "</ul></section>";
    }

    if (calls.length) {
      const maxContext = Math.max(...calls.map((c) => c.context), 1);
      const repeated = calls.reduce((sum, c) => sum + (c.afterCompaction ? 0 : c.context - Math.max(c.contextDelta, 0)), 0);
      const readTotal = calls.reduce((sum, c) => sum + c.context, 0);
      const cachedTotal = calls.reduce((sum, c) => sum + c.cacheRead, 0);
      const swatch = (cls, label) => '<span class="key"><i class="' + cls + '"></i>' + label + "</span>";
      html +=
        "<section><h2>Ce que le modèle a relu à chaque appel</h2>" +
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
              ? "Pi a remplacé l'historique par un résumé de " + fmt.format(c.context) + " tokens."
              : fmt.format(old) + " tokens renvoyés, " + fmt.format(added) + " nouveaux.";
            return (
              '<span class="label">Appel ' + c.index + "</span>" +
              '<div class="track" title="' + esc(tip) + '" data-style="width:' + (c.context / maxContext) * 100 + '%">' +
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

      const results = calls.flatMap((c) => c.results.map((r) => ({ ...r, call: c.index }))).sort((a, b) => b.chars - a.chars).slice(0, 6);
      if (results.length) {
        html +=
          "<section><h2>Résultats d'outils les plus lourds</h2>" +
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
      '<section><div class="flow-head"><h2>Déroulé</h2>' + tabs("flow", [["simple", "Lisible"], ["tech", "Technique"]], state.flow) + "</div>" +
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
        '<p class="step-cost" title="Entrée ' + fmt.format(c.input) + ", cache lu " + fmt.format(c.cacheRead) + ", cache écrit " + fmt.format(c.cacheWrite) + ", sortie " + fmt.format(c.output) + '">' +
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
      '<div class="compo">' + parts.filter((x) => x[2] > 0).map((x) => '<span class="c-' + x[0] + '" data-style="flex-grow:' + x[2] + '" title="' + esc(x[1]) + '"></span>').join("") + "</div>" +
      '<ul class="compo-list">' +
      parts
        .map((x) => '<li><i class="c-' + x[0] + '"></i><span>' + x[1] + (x[3] ? '<small>' + esc(x[3]) + "</small>" : "") + "</span><b>" + fmt.format(x[2]) + "</b></li>")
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
      '<b>#' + c.index + "</b>" +
      "<span>" + (c.timestamp ? esc(when(c.timestamp)) : "") + "</span>" +
      (reason ? '<span class="outcome o-' + esc(reason) + '">stop_reason: ' + esc(reason) + "</span>" : "") +
      "<code>" + esc(c.model || p.model || "?") + "</code>" +
      (pv ? '<span title="HTTP ' + esc(pv.status || "?") + '">' + (pv.status && pv.status < 400 ? "Requête réussie" : "Requête HTTP " + esc(pv.status || "?")) +
        (pv.firstByteMs !== null ? " · début de réponse après " + seconds(pv.firstByteMs) : "") +
        (pv.durationMs !== null ? " · terminée en " + seconds(pv.durationMs) : "") + "</span>" : '<span class="muted">pas de log provider</span>') +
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
      h += '<li><span class="btype">tool_use</span><code>' + esc(tc.name) + "</code>" + (tc.id ? '<span class="bmeta">' + esc(tc.id) + "</span>" : "") +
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
    return '<div class="tres' + cls + '">→ tool_result' + (r.isError ? " (is_error)" : "") + " · " + fmt.format(r.chars) + " car. · ~" + fmt.format(r.estTokens) + " tokens</div>" +
      rawDetails("contenu", r.text, r.chars);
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
    try { obj = JSON.parse(args); } catch (_) {}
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
    let out = '<li class="action"><div class="action-head"><span class="verb">' + esc(toolVerb(name, !!target)) + "</span>" + (target ? ' <code class="target" title="' + esc(target) + '">' + esc(target.length > 120 ? target.slice(0, 120) + "…" : target) + "</code>" : "") + "</div>";
    if (r) {
      const cls = r.isError ? " error" : r.estTokens > 2000 ? " heavy" : "";
      out +=
        '<div class="tool-result' + cls + '">' +
        (r.isError ? "Échec. Le message d'erreur (~" + fmt.format(r.estTokens) + " tokens) est renvoyé au modèle." : "Résultat de ~" + fmt.format(r.estTokens) + " tokens ajouté à la conversation" + (r.estTokens > 2000 ? ", lourd : il sera relu à chaque appel suivant" : "") + ".") +
        "</div>" +
        "<details><summary>Voir le résultat</summary><pre>" + esc(r.text || "(vide)") + "</pre>" + cutNote(r.text, r.chars) + "</details>";
    } else {
      out += '<div class="tool-result muted">Résultat non enregistré dans la session.</div>';
    }
    if (!emptyArgs(args)) out += "<details><summary>Paramètres envoyés (" + fmt.format(argsChars) + " caractères)</summary><pre>" + esc(args) + "</pre>" + cutNote(args, argsChars) + "</details>";
    return out + "</li>";
  }

  function resultBlock(r) {
    const cls = r.isError ? " error" : r.estTokens > 2000 ? " heavy" : "";
    return (
      '<div class="tool-result' + cls + '">' + (r.isError ? "Erreur renvoyée : " : "Résultat : ") + fmt.format(r.chars) + " caractères, environ " + fmt.format(r.estTokens) + " tokens</div>" +
      "<details><summary>Voir le résultat</summary><pre>" + esc(r.text || "(vide)") + "</pre>" + cutNote(r.text, r.chars) + "</details>"
    );
  }

  function render() {
    if (state.view === "detail") renderDetail();
    else renderList();
  }

  function open(id) {
    const p = state.prompts.find((x) => x.id === id);
    if (!p) return;
    state.view = "detail";
    state.current = p;
    state.detail = null;
    render();
    window.scrollTo(0, 0);
    requestDetail(p);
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

  function armToast(el) {
    clearTimeout(el._timer);
    el._timer = setTimeout(() => closeToast(el), TOAST_MS);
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
      armToast(el);
      el.addEventListener("mouseenter", () => clearTimeout(el._timer));
      el.addEventListener("mouseleave", () => armToast(el));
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

  app.addEventListener("click", (e) => {
    const target = e.target.closest("button");
    if (!target) return;
    if (target.dataset.open) return open(target.dataset.open);
    if (target.dataset.action === "refresh") return vscode.postMessage({ type: "refresh" });
    if (target.dataset.action === "menu") {
      state.menuOpen = !state.menuOpen;
      return render();
    }
    if (target.dataset.action === "check-update") {
      state.menuOpen = false;
      render();
      return vscode.postMessage({ type: "checkForUpdates" });
    }
    if (target.dataset.action === "clear-scope") {
      state.scope = null;
      return render();
    }
    if (target.dataset.scope === "session") {
      state.scope = { type: "session", value: target.dataset.value, label: "Session : " + sessionTitle(target.dataset.value).slice(0, 40) };
      state.mode = "prompts";
      state.sort = "recent";
      render();
      return window.scrollTo(0, 0);
    }
    if (target.dataset.scope === "day") {
      const day = Number(target.dataset.value);
      state.scope = { type: "day", value: day, label: "Jour : " + dayLabel(day, true) };
      state.mode = "prompts";
      state.sort = "recent";
      if (day < since()) state.period = "all";
      render();
      return window.scrollTo(0, 0);
    }
    if (target.dataset.model) {
      state.model = target.dataset.model;
      state.mode = "prompts";
      state.sort = "recent";
      render();
      return window.scrollTo(0, 0);
    }
    if (target.dataset.sort) {
      state.sort = target.dataset.sort;
      return render();
    }
    if (target.dataset.action === "install") {
      if (state.menuOpen) {
        state.menuOpen = false;
        render();
      }
      return vscode.postMessage({ type: "installLogger" });
    }
    if (target.dataset.raw && state.current) {
      return vscode.postMessage({
        type: "openRaw",
        file: state.current.sessionFile,
        sessionId: state.current.sessionId,
        timestamp: Number(target.dataset.ts),
        part: target.dataset.raw,
      });
    }
    if (target.dataset.action === "back") {
      state.view = "list";
      state.detail = null;
      return render();
    }
    if (target.dataset.action === "expand") {
      document.getElementById("quote").classList.remove("long");
      return target.remove();
    }
    const group = target.closest("[data-tabs]");
    if (group && group.dataset.tabs === "theme") {
      document.documentElement.dataset.theme = target.dataset.value;
      vscode.postMessage({ type: "setTheme", theme: target.dataset.value });
      return render();
    }
    if (group) {
      state[group.dataset.tabs] = target.dataset.value;
      if (group.dataset.tabs === "flow") vscode.setState({ ...(vscode.getState() || {}), flow: state.flow });
      render();
    }
  });

  // Un clic hors du menu ou la touche Échap le referment.
  document.addEventListener("click", (e) => {
    if (state.menuOpen && !e.target.closest(".menu-anchor")) {
      state.menuOpen = false;
      render();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.menuOpen) {
      state.menuOpen = false;
      render();
      const button = app.querySelector('[data-action="menu"]');
      if (button) button.focus();
    }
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
    render();
  });

  window.addEventListener("message", (e) => {
    const msg = e.data || {};
    if (msg.type === "data") {
      state.prompts = msg.prompts;
      state.dirs = msg.dirs;
      if (state.view === "list") render();
      else if (state.current) {
        const fresh = state.prompts.find((x) => x.id === state.current.id);
        if (fresh && fresh.total !== state.current.total) {
          state.current = fresh;
          if (awaitingDetail) staleDetail = true;
          else requestDetail(fresh);
        }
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

  vscode.postMessage({ type: "ready" });
})();
