#!/bin/sh
# Met en ligne la page d'installation (site/), la version iPhone (app/)
# et la mise à jour automatique d'Android (maj/). Part du dernier commit.
set -e
cd "$(dirname "$0")"
[ -z "$(git status --porcelain www site)" ] || { echo "Valide d'abord tes changements (git commit)." >&2; exit 1; }
# Dernier numéro d'APK capable d'utiliser ces écrans. À augmenter si www/ a besoin d'une nouveauté Android.
NATIF_MIN=4
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
git archive HEAD:site | tar x -C "$T"
mkdir "$T/app" "$T/maj"
git archive HEAD:www | tar x -C "$T/app"
./version.sh > "$T/app/version.json"
V=$(sed 's/.*:"\(.*\)".*/\1/' "$T/app/version.json")
(cd "$T/app" && zip -qr "../maj/$V.zip" .)
# Sur le web, chaque version a ses propres adresses : le navigateur ne mélange pas ancien et nouveau code.
sed -i -E "s#(src|href)=\"((vendor/)?[a-z]+\.(js|css))\"#\1=\"\2?v=$V\"#" "$T/app/index.html"
S=$(sha256sum "$T/maj/$V.zip" | cut -d' ' -f1)
printf '{"version":"%s","checksum":"%s","natifMin":%s}\n' "$V" "$S" "$NATIF_MIN" > "$T/maj/version.json"
git fetch -q origin gh-pages
export GIT_INDEX_FILE="$T.index"
git --work-tree="$T" add -A -f .
arbre=$(git write-tree); rm -f "$GIT_INDEX_FILE"; unset GIT_INDEX_FILE
commit=$(git commit-tree "$arbre" -p FETCH_HEAD -m "Mise en ligne $V")
git push origin "$commit:refs/heads/gh-pages"
