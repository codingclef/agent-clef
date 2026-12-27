#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${AGENTCLEF_REPO_URL:-https://github.com/codingclef/agent-clef.git}"
INSTALL_DIR="${AGENTCLEF_DIR:-$HOME/.agentclef/app}"
PORT="${PORT:-4173}"

echo ""
echo "  🎼 AgentClef One-Command Installer"
echo ""

if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)'; then
  echo "  ❌ Node.js (>=18) is required. Install it first (e.g. brew install node)."
  exit 1
fi
if ! command -v npm >/dev/null || ! command -v git >/dev/null; then
  echo "  npm and Git are required to install AgentClef."
  exit 1
fi
if ! command -v python3 >/dev/null; then
  echo "  Python 3 with sqlite3 is needed for Codex history and Antigravity summaries."
fi

# If executed from inside an existing clone, use that directory directly
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$SCRIPT_DIR/../src/server.mjs" ] && [ -f "$SCRIPT_DIR/../package.json" ]; then
  TARGET_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  TARGET_DIR="$INSTALL_DIR"
  if [ -d "$TARGET_DIR/.git" ]; then
    echo "  ↻ Updating existing installation in $TARGET_DIR..."
    git -C "$TARGET_DIR" pull --ff-only
  else
    echo "  ⬇ Cloning AgentClef into $TARGET_DIR..."
    mkdir -p "$(dirname "$TARGET_DIR")"
    if [ -z "${AGENTCLEF_REPO_URL:-}" ] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      gh repo clone codingclef/agent-clef "$TARGET_DIR"
    else
      git clone "$REPO_URL" "$TARGET_DIR"
    fi
  fi
fi

cd "$TARGET_DIR"
echo "  ⚙️ Registering global agent rules..."
npm run setup

if [ "$(uname -s)" = "Darwin" ]; then
  echo "  🚀 Installing macOS login autostart..."
  PORT="$PORT" npm run autostart:install
  sleep 1
  open "http://localhost:${PORT}" >/dev/null 2>&1 || true
else
  echo "  ✅ Setup complete! Run 'cd $TARGET_DIR && npm start' to launch."
fi

echo "  🎉 Done! AgentClef is running at http://localhost:${PORT}"
echo ""
