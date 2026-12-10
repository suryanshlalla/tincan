#!/bin/sh
# Runs ESLint without listing it in package.json (plugin users install from the lockfile, so dev tools stay out).
# Installs pinned versions into a cached temp folder and points ESLint at a copy of eslint.config.js there,
# so the config's imports resolve.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="${TMPDIR:-/tmp}/tincan-lint-eslint10.16.0"
if [ ! -x "$DIR/node_modules/.bin/eslint" ]; then
  mkdir -p "$DIR"
  npm install --prefix "$DIR" --no-save --no-package-lock --no-audit --no-fund --ignore-scripts \
    eslint@10.16.0 @eslint/js@10.0.1 globals@17.15.0 >/dev/null
fi
cp "$ROOT/eslint.config.js" "$DIR/eslint.config.js"
cd "$ROOT"
exec "$DIR/node_modules/.bin/eslint" --config "$DIR/eslint.config.js" "$@" .
