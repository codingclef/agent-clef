<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

[한국어](README.ko.md) | **日本語** | [English](README.md)

複数のリポジトリ・Gitブランチ/Worktree・Epic単位で **Codex · Claude · Gemini (Antigravity)** のセッションを一目で監視・操作できるローカルWebダッシュボードです。

## 主な機能

- **外部npm依存パッケージ 0個**: `npm install` やビルド不要で Node.js (`>=18`) のみで即起動でき、どの macOS 環境へもスムーズに導入できます。
- **アダプター自動検出**: 実行環境の `~` 配下に導入済みのエージェント（`~/.codex`, `~/.claude`, `~/.gemini/antigravity`）のみをハードコードなしで自動接続します。
- **ステータスとアクションを一目で把握**: `自分の番 (💬 回答・判断が必要 / ✅ 結果確認)`・`停止`・`実行中 (ステップ進捗バー)`・`完了` に自動分類。GitHub PRチップ、ワンクリック確認 + 元に戻すトースト、macOSネイティブ通知とタブバッジを備えています。
- **Webから直接CLI実行 & 追加指示 (Codex · Claude)**: 隔離されたGit Worktreeでの新規タスク起動、リアルタイムストリーミング付きの追加指示・停止、画像添付（`⌘+V` 貼付・ファイル選択・ドラッグ&ドロップ）、実行権限モード（`標準`・`自動承認`・`読取専用`）に対応しています。
- **詳細ドロワー**: 応答全文、直近会話ミニタイムライン、オンデマンド `git status` + インラインDiff表示、管理Worktreeの1クリック削除、システムのリアルタイムCPU/RAM表示を提供します。
- **100%ローカル & プライバシー重視**: ローカルデータ（`data/store.json`, `data/uploads/`）は `.gitignore` で除外され、`http://localhost:4173` のみで動作します。
- **UIカスタマイズ**: **KO / JP / EN** 即時言語切替、ライト/ダークモード、5種類のアクセントカラーテーマに対応しています。

## クイックスタート

```bash
npm start
```

ブラウザで `http://localhost:4173` を開きます。ポートを変更する場合:

```bash
PORT=4200 npm start
```

## 1コマンド自動セットアップ (macOS)

クローン・グローバルルール登録・macOSログイン自動起動・ブラウザ起動までを1コマンドで完了します:

```bash
gh repo clone codingclef/agent-clef ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh
```

*(`gh` を使わない場合: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*  
*(Publicリポジトリの場合は `curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash` でも実行できます。)*

## 手動セットアップ (macOS)

1. Mac環境にこのリポジトリを `git clone` します。
2. 必要に応じて初期設定とログイン時自動起動を登録します:
   ```bash
   npm run setup -- --lang=ja  # 導入済みエージェントのグローバルルールに状態タグを自動登録 (デフォルト: en)
   npm run autostart:install   # macOS launchd によるログイン時バックグラウンド自動起動を登録（任意）
   ```
   *（状態確認: `npm run autostart:status`、解除: `npm run autostart:uninstall`）*
3. `npm run setup` をスキップして `npm start` を起動した場合でも、未登録エージェントがあればダッシュボード上部に **1クリック自動登録** バナーが自動表示されます。

### 任意の環境変数

- `PORT`: ローカルHTTPサーバーのポート（デフォルト `4173`）
- `CODEX_HOME`: Codexホームパスの上書き（デフォルト `~/.codex`）
- `CLAUDE_HOME`: Claudeホームパスの上書き（デフォルト `~/.claude`）
- `ANTIGRAVITY_HOME`: Antigravityホームパスの上書き（デフォルト `~/.gemini/antigravity`）
- `AGENTCLEF_LOOKBACK_DAYS`: 読み込むセッションの日数範囲（デフォルト `14`）

## 精度向上のための任意設定

### 1. グローバルルール（インライン隠し状態タグ）

`npm run setup -- --lang=ja` またはダッシュボードの **1クリック自動登録** を使うと、導入済みエージェント（`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`）に以下のルールが自動追記されます:

```markdown
## AgentClef ステータス報告

- 進捗ステータス（`update_focus`, `update_steps`, `update_plan`, `TodoWrite`）は日本語で記述する。
- 応答の最終行に AgentClef ダッシュボード用の隠しステータスタグを1行追加する:
  - ユーザーの判断・選択・承認・返信が必要なとき: `<!-- clef:status=decision | action=ユーザーが判断・確認すべき要点1行 -->`
  - 作業完了報告や一般案内のとき: `<!-- clef:status=review | summary=完了した要点1行 -->`
```

### 2. Claude Code / Codex ネイティブHook連携（即時検知）

- **Claude Code**（`~/.claude/settings.json` の `PermissionRequest`, `Stop`, `Notification` フック）:
  ```bash
  node /path/to/agent-clef/scripts/clef-hook.mjs claude
  ```
- **Codex**（`~/.codex/config.toml`）:
  ```toml
  notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]
  ```

## テスト

```bash
npm test
```
