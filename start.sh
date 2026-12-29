#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST="${HOST:-${INPULSE_HOST:-127.0.0.1}}"
PORT="${PORT:-${INPULSE_PORT:-8000}}"
REBUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      HOST="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --rebuild)
      REBUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: ./start.sh [--host 127.0.0.1] [--port 8000] [--rebuild]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

VENV_DIR="$SCRIPT_DIR/.venv"
if [[ ! -x "$VENV_DIR/bin/uvicorn" ]]; then
  echo "[IN-PULSE] Python virtualenv not found at $VENV_DIR" >&2
  echo "[IN-PULSE] Run: python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'" >&2
  exit 1
fi

mkdir -p "$SCRIPT_DIR/data"

if [[ "$REBUILD" -eq 1 || ! -d "$SCRIPT_DIR/frontend/dist" ]]; then
  echo "[IN-PULSE] Building frontend bundle..."
  npm --prefix "$SCRIPT_DIR/frontend" run build
fi

echo "[IN-PULSE] Starting server on http://${HOST}:${PORT} (ws=wsproto)"
cd "$SCRIPT_DIR"
exec "$VENV_DIR/bin/uvicorn" backend.main:app --host "$HOST" --port "$PORT" --ws wsproto
