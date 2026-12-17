# Pi Token Monitor

Extension VS Code qui affiche la consommation de tokens de l'agent **Pi**, prompt par prompt.
Elle lit les sessions enregistrées par Pi dans `~/.pi/agent/sessions`, sans rien modifier.

<p align="center"><img src="docs/dashboard.png" alt="Tableau de bord Pi Token Monitor" width="600"></p>

## Sommaire

1. [Fonctionnalités](#fonctionnalités)
2. [Installer et configurer Pi](#installer-et-configurer-pi)
3. [Installer l'extension](#installer-lextension)
4. [Utiliser l'extension](#utiliser-lextension)
5. [Réglages](#réglages)
6. [Tools et règles fournis (optionnel)](#tools-et-règles-fournis-optionnel)
7. [Dépannage](#dépannage)
8. [Licence](#licence)

---

## Fonctionnalités

| | |
| --- | --- |
| **Tableau de bord** | Tokens par prompt (entrée, cache, sortie, total), taux de cache, nombre d'appels au modèle et d'outils, filtres par période, projet et modèle. |
| **Vue par session** | Une ligne par session Pi : prompts, appels, taux de cache, total. Un clic filtre les prompts de la session. |
| **Tendance par jour** | Graphique et tableau des tokens par jour, jour le plus chargé, hausse ou baisse sur la période. |
| **Comparaison des modèles** | Tokens, appels et sortie moyens par prompt, taux de cache et part de prompts signalés pour chaque modèle. |
| **Repérage du gaspillage** | Les prompts qui gaspillent des tokens sont signalés, avec la cause et une piste pour l'éviter. |
| **Détail d'un prompt** | Ce que le modèle a relu à chaque appel, résultats d'outils les plus lourds, compactions, changements de modèle, coût. |
| **Requêtes brutes** | Avec le [provider logger](#tools-tools), requêtes et réponses du provider visibles dans le détail. |
| **Barre d'état** | Tokens de la session en cours et du jour. Un clic ouvre le tableau de bord. |
| **Multi-sessions, multi-projets** | Toutes les sessions Pi sont prises en compte. |
| **Lecture incrémentale** | Les fichiers `.jsonl` sont relus par polling, seules les nouvelles lignes sont lues. |

---

## Installer et configurer Pi

### 1. Prérequis

- **Node.js 22.19 ou plus récent** (`node --version` pour vérifier).
- Une clé d'API pour un provider compatible OpenAI.

### 2. Installer Pi

```bash
# Linux / macOS / WSL
curl -fsSL https://pi.dev/install.sh | sh
```

```powershell
# Windows (PowerShell)
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

L'installeur épingle les dépendances. Pour mettre Pi à jour ensuite : `pi update`.

Autres méthodes :

| Méthode | Commande |
| --- | --- |
| npm (dépendances transitives non épinglées) | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` |
| Nix (macOS/Linux) | `nix profile add github:earendil-works/pi/stable` |

### 3. Déclarer le provider

Créez ou complétez `~/.pi/agent/models.json`.
Remplacez `<URL_DU_PROVIDER>` par l'URL de votre provider, `<VOTRE_CLE_API>` par votre clé et `<ID_DU_MODELE>` par l'identifiant du modèle :

```json
{
  "providers": {
    "mon-provider": {
      "baseUrl": "<URL_DU_PROVIDER>",
      "api": "openai-completions",
      "apiKey": "<VOTRE_CLE_API>",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false
      },
      "models": [
        {
          "id": "<ID_DU_MODELE>",
          "name": "Mon modèle"
        }
      ]
    }
  }
}
```

### 4. En faire le provider par défaut

Dans `~/.pi/agent/settings.json` :

```json
{
  "defaultProvider": "mon-provider",
  "defaultModel": "<ID_DU_MODELE>",
  "hideThinkingBlock": false
}
```

### 5. Vérifier

Lancez `pi` dans un projet et envoyez un premier prompt.
Un fichier `.jsonl` doit apparaître dans `~/.pi/agent/sessions/` : c'est lui que lit l'extension.

Arborescence attendue :

```text
~/.pi/agent/
├── models.json        # providers et modèles
├── settings.json      # provider et modèle par défaut
├── sessions/          # une session Pi = un fichier .jsonl (lu par l'extension)
├── extensions/        # tools Pi (ex. provider-logger.ts)
└── provider-log/      # requêtes brutes, si le provider logger est installé
```

---

## Installer l'extension

### En une commande

Télécharge la dernière release et l'installe (nécessite la commande `code` dans le PATH, aucun compte GitHub requis) :

```bash
# Linux / macOS / WSL
curl -fsSL -o /tmp/pi-token-monitor.vsix https://github.com/Miisterone/pi-token-monitor/releases/latest/download/pi-token-monitor.vsix && code --install-extension /tmp/pi-token-monitor.vsix --force
```

```powershell
# Windows (PowerShell)
curl.exe -fsSL -o "$env:TEMP\pi-token-monitor.vsix" https://github.com/Miisterone/pi-token-monitor/releases/latest/download/pi-token-monitor.vsix; code --install-extension "$env:TEMP\pi-token-monitor.vsix" --force
```

Rechargez ensuite VS Code : palette de commandes (`Ctrl+Shift+P`) → **Developer: Reload Window**.

### Depuis les sources

```bash
npm install
npm run compile
npm run package             # génère pi-token-monitor-<version>.vsix
npm run install-extension   # installe le .vsix (nécessite la commande `code` dans le PATH)
```

Rechargez ensuite VS Code : palette de commandes (`Ctrl+Shift+P`) → **Developer: Reload Window**.

### Depuis un fichier `.vsix`

**Extensions** (`Ctrl+Shift+X`) → menu `...` → **Install from VSIX…** → choisissez le fichier `.vsix`.

### Mises à jour

L'extension n'est pas publiée sur le Marketplace : le bouton **Auto Update** de VS Code n'a donc pas d'effet sur elle.
À la place, elle vérifie une fois par jour les [releases GitHub](https://github.com/Miisterone/pi-token-monitor/releases) et propose d'installer la nouvelle version (**Mettre à jour**, puis **Recharger**).
Pour vérifier tout de suite : **Réglages** → **Rechercher une mise à jour** dans le tableau de bord, ou la commande **Pi Token Monitor : rechercher une mise à jour**. Pour désactiver : `piTokenMonitor.checkForUpdates` à `false`.

> **WSL** : si Pi tourne dans WSL et VS Code sous Windows, l'extension détecte automatiquement les sessions côté WSL. Sinon, renseignez `piTokenMonitor.sessionsPath`.

---

## Utiliser l'extension

### Barre d'état

Dès le démarrage de VS Code, la barre d'état affiche les tokens de la session en cours et du jour.
Le survol montre le dernier prompt et le taux de cache de la session et du jour. Un clic ouvre le tableau de bord.

<p align="center"><img src="docs/status-bar.png" alt="Barre d'état" width="600"></p>

### Tableau de bord

Ouvrez-le par un clic sur la barre d'état ou via la commande **Pi Token Monitor : ouvrir le tableau de bord**.

- **Vue** : Prompts, Sessions, Jours ou Modèles.
- **Période** : Aujourd'hui, 7 jours, 30 jours, Tout.
- **Filtres** : projet, modèle et recherche dans le texte des prompts (touche <kbd>/</kbd>). Les filtres s'appliquent aux chiffres clés, au graphique et au tableau. **Tout effacer** les retire.
- **Chiffres clés** : tokens consommés, moyenne par prompt, taux de cache, prompts signalés et prompt le plus lourd. Un clic sur **Signalés** n'affiche que les prompts signalés ; un clic sur **Le plus lourd** ouvre son détail.
- **Graphique** : un bâton par prompt (tokens nouveaux / relus depuis le cache). Le plus lourd est en orange. Le survol affiche le prompt et ses chiffres, un clic ouvre le détail.
- **Tableau** : un clic sur une ligne ouvre le détail. Un clic sur l'en-tête d'une colonne trie le tableau, un second clic inverse l'ordre. Trié par heure, il est découpé par jour avec le total de chaque jour.
- **Réglages** (en haut à droite) : thème, vérification quotidienne des mises à jour, recherche d'une mise à jour, installation du logger de requêtes et rappel des raccourcis clavier.

La vue, la période et les tris choisis sont retrouvés à la prochaine ouverture.

Colonnes du tableau (le survol d'un en-tête rappelle sa signification) :

| Colonne | Signification |
| --- | --- |
| Appels | Requêtes envoyées au modèle pour ce prompt |
| Outils | Outils utilisés (read, grep, edit…) |
| Entrée | Tokens envoyés au modèle hors cache |
| Cache | Tokens relus depuis le cache |
| % cache | Taux de cache : part du contexte envoyé au modèle (entrée + cache) relue depuis le cache. En orange sous 50 %. |
| Sortie | Tokens écrits par le modèle |
| Total | Somme des trois |

### Vue par session

L'onglet **Sessions** regroupe les prompts par session Pi, de la plus récente à la plus lourde au choix. Chaque ligne montre le premier prompt de la session, le projet, les modèles, le nombre de prompts et d'appels, le taux de cache, le total et le nombre de prompts signalés.
Un clic sur une session revient à la liste, filtrée sur cette session. La croix du filtre le retire.

### Tendance par jour

L'onglet **Jours** montre un bâton par jour de la période, jours sans prompt compris (le plus chargé est en orange), puis un tableau des jours actifs : prompts, appels, entrée, sortie, taux de cache, total et prompts signalés.
La phrase d'introduction compare la consommation de la seconde moitié de la période à celle de la première.
Un clic sur un bâton ou sur une ligne revient à la liste, filtrée sur ce jour.

### Comparaison des modèles

L'onglet **Modèles** compare les modèles utilisés sur la période et le projet choisis. Il ignore le filtre Modèle.
Pour chaque modèle : nombre de prompts, tokens moyens par prompt, appels et sortie moyens par prompt, taux de cache, part des prompts signalés, total et part du total. Le plus gourmand par prompt est en orange.
Les prompts ne sont pas les mêmes d'un modèle à l'autre : la comparaison vaut surtout pour des tâches proches.
Un clic sur un modèle revient à la liste, filtrée sur ce modèle.

### Repérage du gaspillage

Sous le texte d'un prompt, des étiquettes orange signalent les gaspillages. Le survol d'une étiquette donne l'explication, reprise dans la section **Points d'attention** du détail.

| Étiquette | Signalé quand |
| --- | --- |
| Résultat lourd | Un résultat d'outil d'au moins 4 000 tokens a été relu par les appels suivants |
| Compaction | Pi a dû résumer l'historique pendant le prompt |
| Réponse coupée | Une réponse a atteint la limite de sortie du modèle |
| Erreurs d'outils | Au moins 3 appels d'outils en erreur |
| Beaucoup d'appels | Au moins 20 appels au modèle |
| Cache peu utilisé | Taux de cache sous 50 % sur au moins 3 appels |

### Détail d'un prompt

Clic sur une ligne du tableau ou sur un bâton du graphique.
**Précédent** et **Suivant** (ou les flèches <kbd>←</kbd> <kbd>→</kbd>) passent au prompt voisin dans la liste filtrée ; **Prompts** (ou <kbd>Échap</kbd>) revient à la liste, à la même position.

<p align="center"><img src="docs/detail.png" alt="Détail d'un prompt" width="600"></p>

- **Points d'attention** : les gaspillages repérés sur ce prompt, avec leur explication.
- **Ce que le modèle a relu à chaque appel** : Pi renvoie toute la conversation à chaque appel. Les barres montrent la part déjà lue et la part nouvelle. Les hachures signalent une compaction (historique résumé par Pi).
- **Résultats d'outils les plus lourds** : ceux qui gonflent le contexte des appels suivants.
- **Déroulé** : vue *Lisible* ou *Technique* (tokens, timing, contenu de la réponse, appels d'outils). **Tout déplier** ouvre tous les blocs. Avec le provider logger, la requête JSON complète et la réponse brute sont consultables.

### Commandes

| Commande | Effet |
| --- | --- |
| Pi Token Monitor : ouvrir le tableau de bord | Ouvre le tableau de bord |
| Pi Token Monitor : installer le logger de requêtes dans Pi | Copie `provider-logger.ts` dans `~/.pi/agent/extensions/`. Relancez Pi ensuite. |
| Pi Token Monitor : relire les sessions | Relit tous les fichiers de session depuis le début |
| Pi Token Monitor : rechercher une mise à jour | Vérifie tout de suite si une nouvelle release GitHub est disponible |

---

## Réglages

**Fichier → Préférences → Paramètres**, puis recherchez `Pi Token Monitor`.

| Réglage | Défaut | Description |
| --- | --- | --- |
| `piTokenMonitor.sessionsPath` | `""` | Dossier des sessions. Vide : `~/.pi/agent/sessions`, avec détection automatique de WSL sous Windows. |
| `piTokenMonitor.providerLogPath` | `""` | Dossier des logs du provider. Vide : dossier `provider-log` à côté des sessions. |
| `piTokenMonitor.pollIntervalMs` | `2000` | Intervalle de relecture en ms (minimum 500). |
| `piTokenMonitor.checkForUpdates` | `true` | Vérifie une fois par jour les releases GitHub et propose d'installer la nouvelle version. |

Exemple dans `settings.json` de VS Code :

```json
{
  "piTokenMonitor.sessionsPath": "",
  "piTokenMonitor.pollIntervalMs": 1000
}
```

---

## Tools et règles fournis (optionnel)

Le dépôt contient des extensions et des règles pour Pi. Elles ne sont pas nécessaires au fonctionnement de l'extension VS Code.

### Où les installer

| Type | Dossier (découvert automatiquement) |
| --- | --- |
| Tools (extensions Pi) | `~/.pi/agent/extensions/` (global) ou `.pi/extensions/` (projet) |
| Skills (dossiers contenant un `SKILL.md`) | `~/.agents/skills/` |

D'autres emplacements peuvent être déclarés via les clés `extensions` et `skills` de `~/.pi/agent/settings.json`.

### Tools (`tools/`)

- **`provider-logger.ts`** : enregistre les requêtes et réponses brutes du provider en `.jsonl` dans `provider-log` (rétention configurable). Requis pour voir les échanges bruts dans le détail d'un prompt. Installation en un clic avec la commande **installer le logger de requêtes dans Pi**. Quand une nouvelle version de l'extension apporte un logger modifié, elle propose au démarrage de mettre à jour celui installé dans Pi.

  > **Confidentialité** : le logger écrit **en clair** le contenu complet de chaque échange avec le modèle (prompts, code, sorties d'outils, et tout secret que l'agent aurait lu). Les fichiers sont supprimés après 7 jours par défaut.
  >
  > | Variable d'environnement | Effet |
  > | --- | --- |
  > | `PI_PROVIDER_LOG_DAYS` | Durée de rétention en jours (défaut : 7) |
  > | `PI_PROVIDER_LOG_DIR` | Dossier des logs (défaut : `~/.pi/agent/provider-log`). Si vous le changez, renseignez aussi `piTokenMonitor.providerLogPath`. |
  > | `PI_PROVIDER_LOG_STREAM=1` | Conserve aussi chaque événement de stream (fichiers beaucoup plus gros) |
- **`find-block.ts`** : outil `find_block` qui renvoie uniquement les fonctions, méthodes, classes ou déclarations contenant un mot-clé, avec fichier et lignes. Nécessite `ast-grep` (`npm i -g @ast-grep/cli`).

### Règles (`skills/`)

- **`AGENTS-global.md`** : règles générales. Recherche de code avec `find_block` en priorité (grep/rg en dernier recours), sortie des commandes longues limitée, modifications minimales, réponses courtes, usage du skill `clarify`.
- **`AGENTS-projet.md`** : modèle de conventions pour un projet front (stack, commandes, arborescence, style de code).

---

## Dépannage

| Symptôme | Solution |
| --- | --- |
| Barre d'état : « Pi : aucune session » | Lancez au moins un prompt avec `pi`, ou renseignez `piTokenMonitor.sessionsPath`. |
| Le détail n'affiche pas les requêtes brutes | Installez le provider logger (commande dédiée) puis relancez Pi. Seuls les prompts suivants sont journalisés. |
| Les chiffres ne se mettent pas à jour | Bouton **Actualiser** ou commande **relire les sessions**. |
| `npm run install-extension` échoue | La commande `code` n'est pas dans le PATH : installez le `.vsix` à la main. |

---

## Licence

MIT
