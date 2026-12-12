#!/bin/sh
# Launcher do Guia do Exilado para Omarchy / Hyprland
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
ELECTRON_BIN="$REPO_DIR/node_modules/electron/dist/electron"

if [ ! -x "$ELECTRON_BIN" ]; then
  echo "Erro: binário do Electron não encontrado em $ELECTRON_BIN" >&2
  exit 1
fi

if [ ! -f "$REPO_DIR/dist/guia-do-exilado/browser/index.html" ]; then
  echo "Erro: build do frontend não encontrado. Rode 'npm run build' antes." >&2
  exit 1
fi

exec "$ELECTRON_BIN" "$REPO_DIR" "$@"
