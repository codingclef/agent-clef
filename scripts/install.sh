#!/usr/bin/env bash
# Installs or updates AgentClef. Before it changes anything outside the app folder (global agent
# rules, login autostart) it shows the change and asks. To answer in advance, for automation:
#   AGENTCLEF_RULES=yes|no      add the status tag rule to the global agent rule files
#   AGENTCLEF_AUTOSTART=yes|no  start the dashboard at macOS login
# Without an answer and without a terminal, both are skipped.
set -euo pipefail

REPO_URL="${AGENTCLEF_REPO_URL:-https://github.com/codingclef/agent-clef.git}"
INSTALL_DIR="${AGENTCLEF_DIR:-$HOME/.agentclef/app}"

# If executed from inside an existing clone, use that directory directly
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$SCRIPT_DIR/../src/server.mjs" ] && [ -f "$SCRIPT_DIR/../package.json" ]; then
  CLONE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  CLONE_DIR=""
fi

# With `curl | bash`, stdin is this script, so questions go to the terminal itself.
has_terminal() { ( : </dev/tty >/dev/tty ) 2>/dev/null; }

# consent <variable name> <question>: succeeds only on an explicit yes.
consent() {
  local preset="${!1:-}" answer=""
  case "$preset" in
    yes) echo "  $1=yes"; return 0 ;;
    no) echo "  $1=no"; return 1 ;;
    "") ;;
    *) echo "  Ignoring $1=$preset (use yes or no)." ;;
  esac
  if ! has_terminal; then
    echo "  No terminal to ask on, so this step is skipped."
    return 1
  fi
  printf '  %s [y/N] ' "$2" >/dev/tty
  IFS= read -r answer </dev/tty || { answer=""; echo >/dev/tty; }
  case "$answer" in
    [yY]|[yY][eE][sS]) return 0 ;;
    *) return 1 ;;
  esac
}

# Prints a command that can be pasted even if the path has spaces or quotes.
later() {
  echo "     cd '$(printf '%s' "$TARGET_DIR" | sed "s/'/'\\\\''/g")' && $1"
}

# What is on the port: 0 AgentClef, 1 nothing, 2 something else, or it does not answer yet.
probe() {
  node -e '
    const req = require("http").get({ host: "127.0.0.1", port: process.argv[1], path: "/", timeout: 1000 }, (res) => {
      let body = "";
      res.on("data", (part) => { body += part; });
      res.on("end", () => process.exit(body.includes("AgentClef") ? 0 : 2));
    });
    req.on("timeout", () => process.exit(2));
    req.on("error", (err) => process.exit(err.code === "ECONNREFUSED" ? 1 : 2));
  ' "$1" </dev/null >/dev/null 2>&1
}

setup_rules() {
  local pending
  echo ""
  echo "  1) Global agent rules (optional)"
  if ! pending="$(node scripts/setup.mjs --pending)"; then
    echo "  ⚠️ Could not check the rule files. Nothing was changed."
    return 0
  fi
  node scripts/setup.mjs --preview || true
  [ -n "$pending" ] || return 0
  if consent AGENTCLEF_RULES "Add this text to the files above?"; then
    npm run setup || echo "  ⚠️ Some rule files could not be updated. See above."
  else
    echo "  Skipped. No rule file was changed. To add the rule later:"
    later "npm run setup"
  fi
}

setup_autostart() {
  local state
  echo ""
  echo "  2) macOS login autostart (optional)"
  if ! state="$(node scripts/autostart.mjs check)"; then
    echo "  ⚠️ Could not check the current registration. Nothing was changed."
    return 0
  fi
  case "$state" in
    current\ *)
      PORT="${state#current }"
      AUTOSTART=1
      echo "  Already registered (unchanged). Restarting the dashboard..."
      if ! node scripts/autostart.mjs restart; then
        AUTOSTART=""
        echo "  ⚠️ The registered dashboard could not be restarted. See above."
      fi
      return 0 ;;
  esac
  if [ "$state" = orphan ]; then
    echo "  ⚠️ The registration file is gone, but macOS still runs that dashboard. Nothing was changed."
    echo "     To stop it, run this and then install again:"
    echo "     launchctl remove com.agentclef.dashboard"
    return 0
  fi
  # Through npm like the installation below, which puts npm's PATH into the file.
  PORT="${PORT:-4173}" npm run --silent autostart:preview
  if consent AGENTCLEF_AUTOSTART "Register login autostart?"; then
    if PORT="${PORT:-4173}" npm run autostart:install; then
      AUTOSTART=1
    else
      echo "  ⚠️ Login autostart could not be registered."
    fi
  else
    echo "  Skipped. The login autostart registration was not changed. To register it later:"
    later "${PORT:+PORT=$PORT }npm run autostart:install"
  fi
}

main() {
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

  if [ -n "$CLONE_DIR" ]; then
    TARGET_DIR="$CLONE_DIR"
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
  TARGET_DIR="$PWD"
  AUTOSTART=""
  setup_rules
  if [ "$(uname -s)" = "Darwin" ]; then
    # PORT is left unset unless the user chose one, so an existing registration keeps its port.
    setup_autostart
  fi
  PORT="${PORT:-4173}"

  echo ""
  if [ -z "$AUTOSTART" ]; then
    echo "  ✅ Installed in $TARGET_DIR."
    if [ "$(uname -s)" = "Darwin" ]; then
      local loaded=0
      node scripts/autostart.mjs loaded || loaded=$?
      case "$loaded" in
        0) echo "  A dashboard registered earlier is still running or being restarted by macOS." ;;
        2) echo "  A dashboard registered earlier may still be running. macOS could not be asked." ;;
      esac
      [ "$loaded" = 1 ] || echo "  Stop it first, or use another port, before starting this one."
    fi
    echo "  To start the dashboard:"
    if [ "$PORT" = 4173 ]; then later "npm start"; else later "PORT=$PORT npm start"; fi
    echo "  Then open http://localhost:${PORT}"
    echo ""
    return 0
  fi

  # Another program, or another copy of AgentClef, may be the one on this port.
  local tries=0 found owner
  while true; do
    found=0; probe "$PORT" || found=$?
    owner=1
    if [ "$found" != 1 ]; then
      owner=0; node scripts/autostart.mjs serving "$PORT" || owner=$?
    fi
    [ "$found$owner" != 00 ] || break
    tries=$((tries + 1))
    if [ "$owner" = 2 ] || [ "$tries" -ge 10 ]; then
      if [ "$owner" = 2 ]; then
        echo "  ⚠️ Installed and registered. Something is on port ${PORT}, but whether it is the registered dashboard could not be checked."
        echo "     Open http://localhost:${PORT} to see."
      elif [ "$found" != 1 ] && [ "$owner" = 1 ]; then
        echo "  ⚠️ Installed and registered, but another program is using port ${PORT}."
      else
        echo "  ⚠️ Installed and registered, but the dashboard does not respond at http://localhost:${PORT} yet. It may still be starting."
      fi
      echo "     Log file: $HOME/Library/Logs/agentclef.log"
      echo ""
      return 0
    fi
    sleep 0.5
  done
  open "http://localhost:${PORT}" >/dev/null 2>&1 || true
  echo "  🎉 Done! AgentClef is running at http://localhost:${PORT}"
  echo ""
}

# Everything runs from this last line, so a download that is cut off does nothing.
main
