#!/bin/sh
# Met en ligne la page d'installation (site/) et la version iPhone (www/, dans app/).
set -e
cd "$(dirname "$0")"
site=$(git rev-parse HEAD:site)
app=$(git rev-parse HEAD:www)
arbre=$( { git ls-tree "$site"; printf '040000 tree %s\tapp\n' "$app"; } | git mktree)
git fetch -q origin gh-pages
commit=$(git commit-tree "$arbre" -p FETCH_HEAD -m "Mise en ligne")
git push origin "$commit:refs/heads/gh-pages"
