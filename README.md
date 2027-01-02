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
- **Pull request watch**: turn it on in the `PR` tab to see the open pull requests you created, across repositories, as needing you, ready to merge or waiting for review, and be notified. See [Pull request watch](#pull-request-watch).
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

Clone AgentClef, then choose whether to add the global agent rule and macOS login autostart:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash
```

*(Or clone manually: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*

To read the script before running it:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh -o agentclef-install.sh
less agentclef-install.sh
bash agentclef-install.sh
```

### What the installer changes

| Change | Where | Asks first |
| --- | --- | --- |
| App and its data | `~/.agentclef/app` (or `AGENTCLEF_DIR`) | No |
| [Status tag rule](#1-global-agent-rules-inline-hidden-status-tag) | `~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, for installed agents only | Yes |
| Login autostart | `~/Library/LaunchAgents/com.agentclef.dashboard.plist`, log in `~/Library/Logs/agentclef.log` | Yes |

- For the last two, the installer shows the files and the exact text, then asks about each. Only `y` or `yes` agrees. The installation finishes either way and tells you how to start the dashboard or add the rest later.
- Without a terminal to ask on, both are skipped. For automation, answer in advance: `curl -fsSL … | AGENTCLEF_RULES=yes AGENTCLEF_AUTOSTART=no bash`.
- Running it again updates the app. Items that are already set up are left as they are without asking, and a registered dashboard restarts.

### Undoing the changes

Run these in the app folder (`cd ~/.agentclef/app`):

```bash
npm run setup:remove         # Removes only the status tag rule
npm run autostart:uninstall  # Removes only login autostart, and stops that server
npm run teardown             # Both
```

- Only text that is exactly what AgentClef added (English, Korean or Japanese, including earlier versions) is removed. If you edited it, or it may be quoted in a code block, it stays, and the file and line are shown. If the file held nothing else, an empty file is left.
- If you use `CODEX_HOME`, `CLAUDE_HOME`, `CLAUDE_CONFIG_DIR` or `ANTIGRAVITY_HOME`, set the same values when removing.
- The rule is shared by every copy of AgentClef on this Mac. Login autostart of another copy is left alone by `teardown`; `autostart:uninstall` removes it whichever folder it belongs to.
- Your app folder and `data/` are never deleted. Delete them yourself when you no longer need your notes and schedules.

## Manual Setup (macOS)

1. Clone this repository to your Mac.
2. Run the optional setup and login autostart scripts:
   ```bash
   npm run setup:preview      # Shows what setup would change, without changing it
   npm run setup              # Adds AgentClef status tag rule (supports --lang=en|ko|ja)
   npm run autostart:install  # Registers macOS launchd background autostart (optional)
   ```
   *(To check autostart: `npm run autostart:status`. To undo either one, see [Undoing the changes](#undoing-the-changes))*
3. If you skip `npm run setup` and run `npm start` directly, the dashboard automatically displays a **1-Click Setup** banner when any installed agent is missing the status tag rule.

### Optional Environment Variables

- `PORT`: Local HTTP server port (default `4173`)
- `CODEX_HOME`: Override Codex home directory (default `~/.codex`)
- `CLAUDE_HOME`: Override Claude home directory (default `~/.claude`)
- `ANTIGRAVITY_HOME`: Override Antigravity home directory (default `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: Lookback window in days for sessions (default `14`)

### Running on another Mac

Install Node.js 18+, Git and the CLI you use, then sign in to that CLI. Codex history and Antigravity summaries use Python 3 with SQLite. Codex compresses sessions after a week without activity; reading those takes Node.js 22.15+. On managed devices, clone the repo and run `node src/server.mjs` to skip global rule registration and login startup. The one-line installer asks before each of them. Terminal shortcuts, the Finder folder picker, desktop notifications and login startup target macOS.

New Claude and Codex tasks reuse a local process over stdio. External and unmarked sessions still resume per request. Prompts and files read by the CLI may go to your configured model provider. There is no additional relay. Review each approval before allowing it once or declining. Claude sessions started here also let you answer questions and review plans in the dashboard. A read-only plan stays read-only unless you approve it and pick a write permission; that permission then applies to the run, and a later read-only prompt starts a new process. Sessions that resume per request can't relay questions or plans. Read-only Codex tasks start a new process for each prompt so that saved "always allow" rules are ignored; this needs a Codex version with `codex exec --ignore-rules`. After a disconnect, the next prompt resumes the saved session. Check for partial changes before retrying a command.

- `AGENTCLEF_RESIDENT_MAX` defaults to 5. Set 0 for one-shot execution. Busy pools and unsupported CLI options also use one-shot execution.
- `AGENTCLEF_RESIDENT_IDLE_MINUTES` defaults to 30. Cleanup runs every minute and skips active turns and pending approvals.

Restart after changing CLI paths or settings. For login startup, rerun `npm run autostart:install` from the desired environment.

### Interrupted tasks

AgentClef tracks tasks started here and follow-ups sent here to existing conversations. After a disconnect or restart it checks delivery, completion and running processes. It never sends automatically. **Resume** sends a new instruction in the same conversation to verify changes and continue remaining work. Read-only stays read-only. Broader permissions and prior approvals are not restored automatically.

Codex matches commands to their results after the last instruction. Completed reads, searches, recognized tests and file additions or updates can resume when no calls remain open. No search matches and differences from `git diff --quiet` are normal outcomes. Check deletions, deployments, external writes, opaque scripts and missing or conflicting results manually. Verify any external effects of project test scripts before resuming.

Claude matches tool results by call ID and checks for failures and background execution. Antigravity CLI requires one command followed immediately by a numbered result with an exit code. Check destructive commands, external effects and uncertain results manually for all three agents. Failed continuations, including quota errors, do not replay the original prompt.

For **Check outcome**, inspect the conversation, files and external results. Close other sessions and check again, or send instructions manually. **Dismiss** only clears the notice. Claude needs live session listing and Codex needs lsof when checking a lock. External actions and sessions started in other apps can still overlap. Scheduled runs retain their own checks.

Once a running Codex, Claude or Antigravity CLI (agy) transcript is located, AgentClef requests a disk sync of changed files about once a second. Unwritten or unsynced data and storage failures can still cause loss. For manual follow-ups, a pre-reboot unfinished turn alone no longer triggers a warning when a fresh check confirms the session is idle. Uncertain command results still require review.

Local `data/recovery/runs.json` records IDs, directories, process and delivery state and prompt hashes without another copy of messages. Resolved entries expire on the next write after 30 days. An unreadable journal can prevent sending. Preserve both files and verify results before any repair. Restoring an older backup may reopen a spent request.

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
  - If there is an obvious next message for the user to send, add it as the last field: `| next=The full message, ready to send as written`. Otherwise leave it out.
```

If you installed the rule with version 0.12.0 or earlier, run `npm run setup:remove` and then `npm run setup` (with `-- --lang=ko` or `-- --lang=ja` for those languages) once to get suggested next messages (the `next` line).

### 2. Claude Code / Codex Native Hooks (Instant Updates)

Hooks are optional. With `UserPromptSubmit`, a session that goes on in a terminal or an app is marked as running elsewhere as soon as a message is sent there. Without it, AgentClef notices once the transcript changes. Add these to the hooks you already have.

- **Claude Code** (`~/.claude/settings.json`):
  ```json
  {
    "hooks": {
      "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node /path/to/agent-clef/scripts/clef-hook.mjs claude" }] }],
      "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "node /path/to/agent-clef/scripts/clef-hook.mjs claude" }] }],
      "Notification": [{ "hooks": [{ "type": "command", "command": "node /path/to/agent-clef/scripts/clef-hook.mjs claude" }] }],
      "Stop": [{ "hooks": [{ "type": "command", "command": "node /path/to/agent-clef/scripts/clef-hook.mjs claude" }] }]
    }
  }
  ```
- **Codex** (`~/.codex/config.toml`): `notify` only reports the end of a turn, so the start and approval requests need hooks. Put `notify` above every `[table]`.
  ```toml
  notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]

  [[hooks.UserPromptSubmit]]
  [[hooks.UserPromptSubmit.hooks]]
  type = "command"
  command = "node /path/to/agent-clef/scripts/clef-hook.mjs codex"

  [[hooks.PermissionRequest]]
  [[hooks.PermissionRequest.hooks]]
  type = "command"
  command = "node /path/to/agent-clef/scripts/clef-hook.mjs codex"
  ```
  Codex skips new or changed hooks until you trust them. Choose `Review hooks` when Codex starts, or run `/hooks`.

### 3. How Status Is Decided

- **Claude**: When the CLI supports `claude agents --json`, its own busy, idle or waiting state comes first. Otherwise AgentClef uses the transcript and hooks.
- **Codex**: The approval settings in the transcript show whether a command needs your approval. Whether you already answered comes from Codex's internal log (`logs_*.sqlite`), a few seconds late. That log is undocumented, so if it cannot be read the card stays on waiting for approval. A script that can still ask shows as waiting, even while an earlier command in it runs. If one of its commands was approved and is still running, the card says the approval is unconfirmed, because another command may be waiting beside it. The same applies to a script left in the background by an earlier turn, unless Codex is waiting for it, and to a script that runs functions stored by an earlier one, whose content cannot be seen.
- **Approval unconfirmed**: When a quiet tool could be either a long command or an approval prompt, the card stays in `Running` with this badge and sends no notification. Gemini gives no signal to confirm, so it always works this way.
- **Read failed / Unreadable record**: These are shown separately from "not installed". A banner gives the cause and the last cards that were read stay visible. Sessions with a changed record format appear in `Your Turn`.
- **Status uncertain**: Some records still open but no longer hold what the status is judged by, for example after a CLI update. The status, position and notifications stay as they are, and a badge and a banner say that the status may be wrong. Not every format change can be noticed.
- **Hand off to agent**: The details start a new session in the same folder that carries on the work. It gets the first instruction, your messages in between, the latest turns and the Git status, within about 40,000 characters, without tool output and with a note where messages were left out. You can preview the text, and nothing is sent if the conversation changed in the meantime. The conversation goes to the model provider set up in the receiving CLI. Both sessions are linked, and you are asked first when you prompt one, or open it in Terminal, while the other works. A session you open in a terminal yourself cannot be held back.
- **Original deleted** cards keep their last status in the archive. You can edit notes and epics, but cannot send messages or resume the original session. AgentClef stores card metadata such as IDs, source locations, titles, folders, status and timestamps in local `data/store.json`. It infers deletion when a previously observed session disappears from the same app inventory on two successful checks at least 10 seconds apart. Display limits, date filters and failed reads alone do not count. Sessions gone before the first observation cannot be recovered.
- **Message queue**: While a task runs in AgentClef, up to 5 follow-ups can wait in its queue. They are sent in order, one after each run, and can be edited or deleted until then. If the agent ends with a question, you stop the run, it fails, or AgentClef restarts, they are put on hold until you press `Continue sending`. `Deliver now` hands a waiting message to the run in progress without stopping it: Codex takes it at once, Claude and Antigravity after the current command or answer. It works for tasks started in AgentClef, with the model and permission of that run, and not while the agent waits for an answer. Questions are recognized by their wording, so one may be missed. Scheduled runs take no queued messages.
- **Unsent text**: What you write to a session is saved in this browser and is still there after a reload. Clearing the site data of the browser removes it. When it can no longer be sent, because the original was deleted or its conversation record was not found, it joins the waiting messages in local `data/store.json`. You can copy or delete it on the card, and it is never sent by itself. The card is in the archive when the deletion is confirmed, and on the board as `Record not found` when it is not. Cards with waiting messages stay beyond the lookback window.
- **Follow-up prompts**: You are asked to confirm before sending to a session that is running in another terminal or app. While the Codex app or a terminal keeps a conversation open, Codex refuses other senders even between turns, so nothing is sent and you are told why. Quit the app completely, or exit Codex in the terminal, to send. This check uses `lsof`; without it, prompts are sent unchecked. If it takes over 10 seconds, nothing is sent and you choose whether to try again or send anyway.
- **Total tokens**: Input, cache and output for the whole session. Claude subagent usage is not included.

## Pull request watch

It runs only after you press **Watch pull requests** in the `PR` tab. It needs the [GitHub CLI](https://cli.github.com) (`gh`), signed in with `gh auth login`; everything else works without it. For GitHub Enterprise, start AgentClef with the `GH_HOST` environment variable set.

- While on, it reads the GitHub API every 5 minutes and when you press **Check now**. It never merges, comments or approves by itself. While off, it does not connect.
- **Needs you**: new review comments, requested changes, conflicts, failed checks, or a base branch that has to be merged in. `Mark read` takes comments off the list. Bot comments in the conversation are not counted.
- **Ready to merge**: enough approvals, every check finished and passed, and GitHub does not block the merge. The number of approvals follows the repository's rule; without a readable rule it is the number chosen on the page (2 by default).
- **Send to session…** hands new comments, a conflict and failed checks to the session that works on that branch, as one message. You see and can edit the whole message first. By default the session fixes and reports. If you choose **Reply too**, the session commits, pushes and replies from your GitHub account. If the session is busy, the message goes once it is free.
- Comments are written by other people. They are marked as reference material in the message, but that alone cannot stop every malicious instruction, so check the message and the permission before you send. Only read-only carries over from the session by itself. Any wider permission is one you choose in the window. Antigravity app sessions are read-only, so an Antigravity CLI session is offered instead.
- Without a session on the branch, a new one starts in a folder that is on the branch, or in a new worktree under `~/.agentclef/worktrees`.
- Notifications follow the Notify ON/OFF button. The first check after turning it on does not notify.
- Up to 200 pull requests are read, most recently updated first. `data/pr-watch.json` keeps only pull request addresses and what was read and notified. What you send is kept in `data/pr-send.json`, readable only by you: the message until it has been delivered or cancelled, then only which items went to which session, with its title. This is forgotten soon after the pull request closes, while watching is on.

## Local scheduled tasks

On a managed Mac, start with `node src/server.mjs` from the checkout. This does not register login startup or global rules. Check Git, CLI versions and sign-in in the schedules panel. Choose a trusted Git repository root and its current branch. New schedules and duplicates start disabled. If permitted, rerun the optional `npm run autostart:install` after PATH or environment changes.

- Automatic execution requires macOS and Claude Code or Codex. No particular version is needed. Claude’s permissions are checked at the start of every run. Codex is tested once per installed version with a real write that must be refused, without calling a model. A version that lets the write through is blocked. If the test cannot finish, Codex still runs, with a warning when “always allow” rules exist. Keep unsupported configurations as drafts. Managed policies or failed permission checks may block execution. Read-only is the default. Reads may extend beyond the project. On a version that passed the test, Codex allow rules (`.codex/rules`) do not let scheduled runs write.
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
