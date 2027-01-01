#!/bin/sh
# Numéro de version des écrans : nombre de commits qui ont touché www/.
cd "$(dirname "$0")"
printf '{"version":"1.0.%s"}\n' "$(git rev-list --count HEAD -- www)"
