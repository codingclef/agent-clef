<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

[한국어](README.ko.md) | [日本語](README.ja.md) | **English**

A local web dashboard for monitoring and steering **Codex · Claude · Gemini (Antigravity)** sessions across multiple repositories, Git branches/worktrees, and Epics from one place.

## Key Features

- **Zero external npm dependencies**: Runs directly on Node.js (`>=18`) with no `npm install` or build step — portable across any macOS environment.
- **Auto-detecting adapters**: Automatically connects read-only to installed local agents under `~` (`~/.codex`, `~/.claude`, `~/.gemini/antigravity`) with no hardcoded paths.
- **At-a-glance status & actions**: Separates **Your Turn (Decision Needed vs. Review Result)**, **Blocked**, **Running** (with step progress bars), and **Done**, plus clickable GitHub PR chips, 1-click acknowledge with Undo toast, and macOS native notifications.
- **Direct CLI steering (Codex & Claude)**: Launch new tasks in isolated Git worktrees, send follow-up prompts with live streaming output and stop control, attach screenshots (`⌘+V` paste / upload / drag-and-drop), and choose execution permission modes (`default`, `workspace_auto`, `readonly`).
- **Drawer insights**: Inspect full summaries, recent conversation mini-timeline, on-demand `git status` + inline file diffs, 1-click managed worktree cleanup, and live system CPU/RAM usage.
- **Privacy & portability**: Local metadata (`data/store.json`, `data/uploads/`) is `.gitignore`d and stays 100% local on `http://localhost:4173`.
- **UI customization**: Instant **KO / JP / EN** language switcher, Light/Dark mode, and 5 accent color themes.

## Quick Start

```bash
npm start
```

Open `http://localhost:4173` in your browser. To use a custom port:

```bash
PORT=4200 npm start
```

## One-Command Install (macOS)

Clone, register global agent rules, enable macOS login autostart, and open the dashboard in one command:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash
```

*(Or clone manually: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*

## Manual Setup (macOS)

1. Clone this repository to your Mac.
2. Run the optional setup and login autostart scripts:
   ```bash
   npm run setup              # Adds AgentClef status tag rule (supports --lang=en|ko|ja)
   npm run autostart:install  # Registers macOS launchd background autostart (optional)
   ```
   *(To check or remove autostart: `npm run autostart:status`, `npm run autostart:uninstall`)*
3. If you skip `npm run setup` and run `npm start` directly, the dashboard automatically displays a **1-Click Setup** banner when any installed agent is missing the status tag rule.

### Optional Environment Variables

- `PORT`: Local HTTP server port (default `4173`)
- `CODEX_HOME`: Override Codex home directory (default `~/.codex`)
- `CLAUDE_HOME`: Override Claude home directory (default `~/.claude`)
- `ANTIGRAVITY_HOME`: Override Antigravity home directory (default `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: Lookback window in days for sessions (default `14`)

## Accuracy Enhancements (Optional)

### 1. Global Agent Rules (Inline Hidden Status Tag)

Running `npm run setup` (or clicking the **1-Click Setup** banner) appends the following rule to installed agents (`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`):

```markdown
## AgentClef Status Reporting

- Write progress updates (`update_focus`, `update_steps`, `update_plan`, `TodoWrite`) in the user's preferred language.
- Append one hidden status tag at the very end of every response for the AgentClef dashboard:
  - When user decision, choice, approval, or reply is required: `<!-- clef:status=decision | action=One-line action or question for the user -->`
  - When waiting on external CI/CD, review, deploy, or another task: `<!-- clef:status=waiting | reason=One-line waiting reason -->`
  - When reporting completed work or general info: `<!-- clef:status=review | summary=One-line summary of the completed result -->`
```

### 2. Claude Code / Codex Native Hooks (Instant Updates)

- **Claude Code** (`~/.claude/settings.json` hooks for `PermissionRequest`, `Stop`, `Notification`):
  ```bash
  node /path/to/agent-clef/scripts/clef-hook.mjs claude
  ```
- **Codex** (`~/.codex/config.toml`):
  ```toml
  notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]
  ```

## Tests

```bash
npm test
```
