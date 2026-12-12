#!/bin/sh
# Launcher do Guia do Exilado para Omarchy / Hyprland (XWayland + NVIDIA/Mesa)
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

# Omarchy define ELECTRON_OZONE_PLATFORM_HINT=wayland e OZONE_PLATFORM=wayland na sessão,
# que o EarlyInit do Electron lê antes do JS rodar (conflitando com XWayland dos overlays).
if [ "${GDE_OZONE_PLATFORM:-x11}" = "x11" ]; then
  unset ELECTRON_OZONE_PLATFORM_HINT
  unset OZONE_PLATFORM
  export XDG_SESSION_TYPE=x11
  export GDK_BACKEND=x11
  exec "$ELECTRON_BIN" --ozone-platform=x11 --enable-transparent-visuals --disable-gpu-sandbox "$REPO_DIR" "$@"
fi

exec "$ELECTRON_BIN" --ozone-platform="${GDE_OZONE_PLATFORM}" "$REPO_DIR" "$@"
