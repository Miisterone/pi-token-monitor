# Règles de travail

## Chercher du code
- Utilise toujours find_block en premier pour localiser une fonction, une classe ou un mot-clé.
- N'utilise grep ou rg que si find_block ne trouve rien, toujours avec -n et sur un dossier précis, jamais sur tout le projet.
- Ne lis jamais un fichier en entier si tu connais déjà les lignes utiles.
- Ne relis pas un fichier que tu viens de lire ou de modifier.

## Commandes
- Limite la sortie des commandes longues : ajoute | head -50 ou | tail -50.
- N'affiche jamais node_modules, dist, build, .git, .env ni les lockfiles.

## Réponses
- Fais la modification demandée, rien de plus. Pas de refactoring non demandé.
- Réponse courte : ce qui a changé et dans quels fichiers. Pas de récapitulatif.
- S'il manque une information, pose une question au lieu d'explorer le projet.
- Utilise le skill clarify