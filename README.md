<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

[한국어](README.ko.md) | [日本語](README.ja.md) | **English**

A local web dashboard for monitoring and steering **Codex · Claude · Gemini (Antigravity)** sessions across multiple repositories, Git branches/worktrees, and Epics from one place.

[Project principles (Korean)](docs/PRINCIPLES.md)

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

### Running on another Mac

Install Node.js 18+, Git and the CLI you use, then sign in to that CLI. Codex history and Antigravity summaries use Python 3 with SQLite. On managed devices, clone the repo and run `node src/server.mjs` to skip global rule registration and login startup. The one-line installer configures both on macOS. Terminal shortcuts, desktop notifications and login startup target macOS.

New Claude and Codex tasks reuse a local process over stdio. External and unmarked sessions still resume per request. Prompts and files read by the CLI may go to your configured model provider. There is no additional relay. Review each approval before allowing it once or declining. Claude sessions started here also let you answer questions and review plans in the dashboard. A read-only plan stays read-only unless you approve it and pick a write permission; that permission then applies to the run, and a later read-only prompt starts a new process. Sessions that resume per request can't relay questions or plans. Read-only Codex tasks start a new process for each prompt so that saved "always allow" rules are ignored; this needs a Codex version with `codex exec --ignore-rules`. After a disconnect, the next prompt resumes the saved session. Check for partial changes before retrying a command.

- `AGENTCLEF_RESIDENT_MAX` defaults to 5. Set 0 for one-shot execution. Busy pools and unsupported CLI options also use one-shot execution.
- `AGENTCLEF_RESIDENT_IDLE_MINUTES` defaults to 30. Cleanup runs every minute and skips active turns and pending approvals.

Restart after changing CLI paths or settings. For login startup, rerun `npm run autostart:install` from the desired environment.

### Optional Antigravity CLI

Follow [Google’s installation guide](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) and sign in from the terminal on each device. Tested with `agy` 1.6.4. The server checks PATH and `~/.local/bin`. Run `~/.local/bin/agy` directly if needed. Missing or incompatible ACP support prevents new CLI runs. App and IDE history remains visible.

- Select Antigravity CLI in New Task for text prompts using local `agy acp` with the CLI’s default model and permissions. It shares the Claude and Codex resident limit. After a disconnect the next input resumes the conversation without resending the previous prompt.
- AgentClef reads `~/.gemini/antigravity-cli/brain` and saves session IDs, folders, run and handoff states in local `data/store.json`. External CLI sessions are view-only. After a macOS Terminal handoff, exit that conversation before reconnecting in AgentClef. Concurrent use outside AgentClef may go undetected.
- Prompts and code read by the CLI may reach the configured model provider. Configured hooks, MCP servers and plugins may receive data or run actions from session startup. Default permissions can allow writes and previously authorized actions without another prompt. Check company policy and CLI settings before use.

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

### 3. How Status Is Decided

- **Claude**: When the CLI supports `claude agents --json`, its own busy, idle or waiting state comes first. Otherwise AgentClef uses the transcript and hooks.
- **Codex**: The approval settings in the transcript show whether a command needs your approval. Whether you already answered comes from Codex's internal log (`logs_*.sqlite`), a few seconds late. That log is undocumented, so if it cannot be read the card stays on waiting for approval. A script that can still ask shows as waiting, even while an earlier command in it runs. If one of its commands was approved and is still running, the card says the approval is unconfirmed, because another command may be waiting beside it. The same applies to a script left in the background by an earlier turn, unless Codex is waiting for it, and to a script that runs functions stored by an earlier one, whose content cannot be seen.
- **Approval unconfirmed**: When a quiet tool could be either a long command or an approval prompt, the card stays in `Running` with this badge and sends no notification. Gemini gives no signal to confirm, so it always works this way.
- **Read failed / Unreadable record**: These are shown separately from "not installed". A banner gives the cause and the last cards that were read stay visible. Sessions with a changed record format appear in `Your Turn`.
- **Hand off to agent**: The details start a new session in the same folder that carries on the work. It gets the first instruction, your messages in between, the latest turns and the Git status, within about 40,000 characters, without tool output and with a note where messages were left out. You can preview the text, and nothing is sent if the conversation changed in the meantime. The conversation goes to the model provider set up in the receiving CLI. Both sessions are linked, and you are asked first when you prompt one, or open it in Terminal, while the other works. A session you open in a terminal yourself cannot be held back.
- **Follow-up prompts**: You are asked to confirm before sending to a session that is running in another terminal or app. While the Codex app or a terminal keeps a conversation open, Codex refuses other senders even between turns, so nothing is sent and you are told why. Quit the app completely, or exit Codex in the terminal, to send. This check uses `lsof`; without it, prompts are sent unchecked. If it takes over 10 seconds, nothing is sent and you choose whether to try again or send anyway.
- **Total tokens**: Input, cache and output for the whole session. Claude subagent usage is not included.

## Local scheduled tasks

On a managed Mac, start with `node src/server.mjs` from the checkout. This does not register login startup or global rules. Check Git, CLI versions and sign-in in the schedules panel. Choose a trusted Git repository root and its current branch. New schedules and duplicates start disabled. If permitted, rerun the optional `npm run autostart:install` after PATH or environment changes.

- Automatic execution requires macOS and Claude Code 2.1.351 or later within 2.1.x, or Codex 0.180.0. Keep unsupported configurations as drafts. Managed policies or failed permission checks may block execution. Read-only is the default. Reads may extend beyond the project. Codex allow rules (`.codex/rules`) do not let scheduled runs write.
- Claude editing creates a fresh worktree from the selected branch’s commit without uncommitted changes. Activation is refused when the selected commit uses external Git filters such as git-lfs. Each write needs approval within five minutes. Runs stop after 30 minutes. Failed edit setup before dispatch pauses the schedule, except for **Run now**. History shows the path and branch. There is no automatic commit, push or cleanup. If no Task exists, inspect `git worktree list` and preserve changes before manual cleanup.
- Keep the computer awake and server running. The browser can close. Checks run every 15 seconds. Runs at least 60 seconds late are skipped without automatic catch-up. **Run now** in the list or history starts one run without changing the next scheduled time. The saved time zone stays fixed. Missing dates and times are skipped and repeated times run only once at the first occurrence. Pause and delete affect future runs. Stop a current run separately in history.
- At most two runs can execute together, one per Git repository. Manual residents are never evicted. `AGENTCLEF_RESIDENT_MAX=0` disables execution. The rolling 24-hour budget defaults to 24 attempts. Set `AGENTCLEF_SCHEDULE_LIMIT` to adjust it. Costs can vary.
- Prompts and material read by the CLI may reach its configured provider (normally Anthropic or OpenAI) and consume quota or incur API charges. No extra relay or result forwarding is added. CLIs may retain transcripts. Plaintext schedules live in `data/schedules.json`. Completed history older than 31 days, except the most recent runs, moves to `data/schedule-runs-YYYY-MM.json`.
- Use local storage on one host. Do not copy `~/.agentclef/scheduler-install.json`. Reselect the project and enable schedules after installation identity or data path changes. Only the owner of `data/schedules.lock` can modify schedules. Locks left by a crash are recovered automatically, and a waiting server takes over when the owner stops. Preserve corrupted files and restore from backup. Inspect processes and changes before acknowledging an unknown outcome to unblock its repository.

## Versions

The version next to the product name opens the release notes. When merging into `main`, raise `version` in `package.json` and add an entry in Korean, Japanese and English at the top of `public/changelog.js`.

- New feature: raise the middle number (0.4.0 → 0.5.0)
- Fixes or small improvements only: raise the last number (0.4.0 → 0.4.1)

`npm test` fails when the two versions differ or a translation is missing.

## Tests

```bash
npm test
```
