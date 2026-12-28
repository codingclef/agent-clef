<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

[한국어](README.ko.md) | **日本語** | [English](README.md)

複数のリポジトリ・Gitブランチ/Worktree・Epic単位で **Codex · Claude · Gemini (Antigravity)** のセッションを一目で監視・操作できるローカルWebダッシュボードです。

[開発前に読む基本原則（韓国語）](docs/PRINCIPLES.md)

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
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash
```

*(手動クローンして実行する場合: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*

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

### 別の Mac での実行

Node.js 18 以上、Git と使用する CLI をインストールし、その CLI にログインしてください。Codex の履歴と Antigravity の要約には SQLite 対応の Python 3 が必要です。会社の端末でグローバルルール登録や自動起動を避けたい場合は、リポジトリを複製して `node src/server.mjs` を実行してください。ワンライナーは macOS で両方を設定します。ターミナルを開く機能、通知、ログイン時の自動起動は macOS 向けです。

直接開始した Claude と Codex のセッションでは標準入出力で常駐プロセスを再利用します。外部セッションや出所不明のセッションは毎回再開します。指示と CLI が読んだファイルは設定済みのモデル提供者へ送信される場合があります。追加の中継サーバーはありません。内容を確認して今回のみ許可または拒否してください。ここで開始した Claude セッションでは、質問への回答と計画の確認もダッシュボードで行えます。読み取り専用の計画は、承認して書き込み権限を選んだ場合にだけ権限が変わり、その後の読み取り専用の指示は新しいプロセスで実行します。毎回再開するセッションでは質問と計画を中継できません。Codex の読み取り専用タスクは、保存済みの「常に許可」ルールを無視するため指示ごとに新しいプロセスで実行します。`codex exec --ignore-rules` に対応したバージョンが必要です。切断後は次の入力で保存済みのセッションを再開します。再実行前に変更内容を確認してください。

- `AGENTCLEF_RESIDENT_MAX` は既定で 5 です。0 の場合、全枠が使用中の場合、必要な CLI オプションがない場合は単発で実行します。
- `AGENTCLEF_RESIDENT_IDLE_MINUTES` は既定で 30 分です。毎分確認し、実行中や承認待ちのプロセスは終了しません。

CLI のパスや設定の変更後は再起動し、自動起動の場合はその環境で `npm run autostart:install` を再実行してください。

## 精度向上のための任意設定

### 1. グローバルルール（インライン隠し状態タグ）

`npm run setup -- --lang=ja` またはダッシュボードの **1クリック自動登録** を使うと、導入済みエージェント（`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`）に以下のルールが自動追記されます:

```markdown
## AgentClef ステータス報告

- 進捗ステータス（`update_focus`, `update_steps`, `update_plan`, `TodoWrite`）は日本語で記述する。
- 応答の最終行に AgentClef ダッシュボード用の隠しステータスタグを1行追加する:
  - ユーザーの判断・選択・承認・返信が必要なとき: `<!-- clef:status=decision | action=ユーザーが判断・確認すべき要点1行 -->`
  - CI/CD・レビュー・デプロイ・他タスク待ちのとき: `<!-- clef:status=waiting | reason=待機理由1行 -->`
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

### 3. 状態の判定方法

- **Claude**: `claude agents --json` に対応した CLI では、CLI が報告する実行中・待機・承認待ちの状態を優先します。非対応の場合は記録とフックで判定します。
- **Codex**: 記録に残る承認設定から、ユーザーの承認が必要なコマンドかを判別します。承認済みかどうかは Codex の内部ログ（`logs_*.sqlite`）で確認し、数秒遅れることがあります。公式の形式ではないため、読み取れない場合は承認待ちと表示します。承認を求める可能性があるスクリプトは、先のコマンドが実行中でも承認待ちと表示します。承認したコマンドがまだ実行中の場合は、別のコマンドが承認を待っているか区別できないため、承認が未確認であることを表示します。以前のターンでバックグラウンドに移ったスクリプトも、Codex が待機中でなければ同じ表示になります。以前に保存した関数を読み込んで実行するスクリプトも、内容を確認できないため同様です。
- **承認待ちか未確認**: 静かなツールが長いコマンドか承認待ちか分からない場合は、`実行中` のままこのバッジを付け、通知は送りません。Gemini には確認できる信号がないため、常にこの方式です。
- **読み取り失敗 / 記録を解釈できません**: 未インストールと区別し、原因をバナーに表示して、最後に読み取ったカードを残します。記録形式が変わったセッションは `自分の番` に表示します。
- **追加指示**: 別のターミナルやアプリで実行中のセッションには、送信前に一度確認します。
- **累計トークン**: セッション全体の入力・キャッシュ・出力の合計です。Claude のサブエージェント使用量は含みません。

## バージョン管理

製品名の横のバージョンを押すと変更履歴が開きます。`main` にマージするときは `package.json` の `version` を上げ、`public/changelog.js` の先頭に韓国語・日本語・英語の履歴を追加します。

- 機能追加：中央の番号を上げます (0.4.0 → 0.5.0)
- 修正や小さな改善のみ：末尾の番号を上げます (0.4.0 → 0.4.1)

2つのバージョンが異なる場合や翻訳が欠けている場合、`npm test` は失敗します。

## テスト

```bash
npm test
```
