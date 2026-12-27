<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

**한국어** | [日本語](README.ja.md) | [English](README.md)

**Codex · Claude · Gemini(Antigravity)** 세션을 여러 리포지토리 · Git 브랜치/Worktree · Epic 단위로 한눈에 관제하고 직접 지시할 수 있는 로컬 웹 대시보드입니다.

## 주요 기능

- **외부 npm 의존성 0개**: `npm install`이나 빌드 없이 Node.js(`>=18`)만으로 즉시 실행되어 어떤 macOS 환경에서도 손쉽게 이식할 수 있습니다.
- **자동 어댑터 탐지**: 실행 환경의 `~` 기준 설치된 에이전트(`~/.codex`, `~/.claude`, `~/.gemini/antigravity`)만 경로 하드코딩 없이 자동 연결합니다.
- **한눈에 보는 상태와 액션**: `내 차례 (💬 답변·결정 필요 / ✅ 결과 확인)` · `막힘` · `진행 중 (단계 진행률 바)` · `완료`로 자동 분류하며, GitHub PR 칩, 원클릭 `✓ 확인` + `되돌리기` 토스트, macOS 시스템 알림과 브라우저 탭 뱃지를 제공합니다.
- **웹에서 직접 CLI 실행 & 후속 지시 (Codex · Claude)**: 격리된 Git Worktree로 새 Task 실행, 실시간 스트리밍 후속 지시 및 중단, 이미지 첨부(`⌘+V` 붙여넣기 · 파일 선택 · 드래그 앤 드롭), 실행 권한 모드(`기본` · `작업공간 자동 승인` · `읽기 전용`)를 지원합니다.
- **상세 드로어 인사이트**: 마지막 응답 전문, 최근 대화 미니 타임라인, 온디맨드 `git status` 및 파일 클릭 인라인 Diff 뷰어, AgentClef Worktree 1클릭 정리, 상단 실시간 CPU/RAM 표시를 제공합니다.
- **100% 로컬 & 프라이버시**: 로컬 메타데이터(`data/store.json`, `data/uploads/`)는 `.gitignore`로 분리되며 `http://localhost:4173`에서만 동작합니다.
- **UI 커스터마이징**: **KO / JP / EN** 즉시 언어 전환, 라이트/다크 모드, 5종 액센트 색상 테마를 지원합니다.

## 빠른 시작

```bash
npm start
```

브라우저에서 `http://localhost:4173`을 열면 됩니다. 포트를 바꾸려면:

```bash
PORT=4200 npm start
```

## 한 줄 자동 설치 (macOS)

클론 + 글로벌 규칙 자동 등록 + macOS 로그인 시 자동 실행 + 브라우저 오픈을 명령어 1줄로 끝냅니다:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash
```

*(수동 클론 후 실행: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*

## 수동 설치 (macOS)

1. Mac 환경에 이 리포지토리를 `git clone`합니다.
2. 필요에 따라 초기 설정과 로그인 시 자동 실행을 등록합니다:
   ```bash
   npm run setup -- --lang=ko  # 설치된 에이전트 글로벌 규칙에 상태 태그 자동 등록 (기본값: en)
   npm run autostart:install   # macOS 로그인 시 백그라운드 자동 실행 등록 (선택)
   ```
   *(상태 확인: `npm run autostart:status`, 해제: `npm run autostart:uninstall`)*
3. `npm run setup`을 잊고 바로 `npm start`를 실행해도, 대시보드 상단에 **1클릭 자동 등록** 배너가 자동으로 뜹니다.

### 선택 환경변수

- `PORT`: 웹 서버 포트 (기본값 `4173`)
- `CODEX_HOME`: Codex 홈 경로 재정의 (기본값 `~/.codex`)
- `CLAUDE_HOME`: Claude 홈 경로 재정의 (기본값 `~/.claude`)
- `ANTIGRAVITY_HOME`: Antigravity 홈 경로 재정의 (기본값 `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: 최근 며칠 이내 세션을 불러올지 (기본값 `14`)

### 다른 Mac에서 실행하기

Node.js 18 이상과 Git, 사용할 CLI를 설치하고 해당 CLI에 로그인하세요. Codex 기록과 Antigravity 요약 조회에는 SQLite를 지원하는 Python 3가 필요합니다. 회사 기기에서 전역 규칙 변경이나 로그인 자동 실행을 원하지 않으면 저장소를 복제한 뒤 `node src/server.mjs`로 실행하세요. 기존 원클릭 설치는 전역 규칙을 등록하고 macOS 로그인 자동 실행을 설정합니다. 터미널 열기, 알림과 로그인 자동 실행은 macOS용입니다.

AgentClef에서 직접 시작한 Claude·Codex 작업은 프로세스를 재사용합니다. 외부 세션과 출처가 없는 세션은 기존처럼 요청마다 재개합니다. 로컬 CLI와 표준 입출력으로 통신하며 프롬프트와 CLI가 읽은 자료는 기존 모델 제공자에게 전달될 수 있습니다. 추가 중계 서버는 없습니다. 명령을 검토한 후 이번 요청만 승인하거나 거절하세요. 연결이 끊기면 다음 입력에서 같은 세션을 재개합니다. 결과가 불명확할 때는 변경 사항을 확인한 뒤 다시 지시하세요.

- `AGENTCLEF_RESIDENT_MAX`는 상주 한도입니다. 기본 5개이며 0이면 매번 실행합니다. 모두 사용 중이거나 필요한 CLI 옵션이 없으면 일회성 실행을 사용합니다.
- `AGENTCLEF_RESIDENT_IDLE_MINUTES`는 유휴 정리 시간입니다. 기본 30분이며 매분 확인합니다. 실행·승인 대기 중에는 정리하지 않습니다.

CLI 경로나 환경변수를 바꿨다면 서버를 재시작하세요. 로그인 자동 실행은 원하는 환경에서 `npm run autostart:install`을 다시 실행해야 설정이 반영됩니다.

### Antigravity CLI (선택)

[Google 설치 안내](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli)에 따라 각 기기에서 `agy`를 설치하고 터미널에서 로그인하세요. 1.6.4에서 확인했습니다. 서버는 PATH와 `~/.local/bin`에서 실행 파일을 찾습니다. 터미널에서 명령을 찾지 못하면 `~/.local/bin/agy`를 직접 실행하세요. CLI가 없거나 ACP가 지원되지 않으면 새 CLI 작업을 시작할 수 없습니다. 기존 App·IDE 기록은 계속 보입니다.

- 새 Task에서 Antigravity CLI를 선택하면 로컬 `agy acp`가 기본 모델과 권한 설정으로 텍스트 지시를 처리합니다. Claude·Codex와 상주 한도를 공유합니다. 연결이 끊기면 다음 입력에서 같은 대화에 연결합니다. 이전 지시는 자동 재전송하지 않습니다.
- CLI 기록은 `~/.gemini/antigravity-cli/brain`에서 읽습니다. 세션 ID, 폴더, 실행 상태와 인계 정보는 로컬 `data/store.json`에 저장합니다. 외부 CLI 대화는 조회 전용입니다. macOS에서 터미널로 넘긴 뒤에는 해당 대화를 종료하고 대시보드에서 다시 연결하세요. 별도로 연 대화의 동시 실행은 감지하지 못할 수 있습니다.
- 지시와 CLI가 읽은 코드가 설정된 모델 제공자에게 전송될 수 있습니다. 세션을 열 때부터 설정된 훅·MCP·플러그인도 데이터를 받거나 작업을 실행할 수 있습니다. 기본 권한은 읽기 전용을 보장하지 않습니다. CLI에서 이미 허용한 동작은 추가 확인 없이 실행될 수 있습니다. 회사 기기에서는 실행 전에 조직 정책과 CLI 설정을 확인하세요.

## 정확도 극대화 (선택 설정)

### 1. 글로벌 에이전트 규칙 (인라인 숨김 상태 태그)

`npm run setup -- --lang=ko` 또는 대시보드의 **1클릭 자동 등록**을 누르면 설치된 에이전트 규칙(`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`)에 아래 내용이 자동 추가됩니다:

```markdown
## AgentClef 상태 보고

- 진행 상태(`update_focus`, `update_steps`, `update_plan`, `TodoWrite`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: `<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->`
  - CI/CD·리뷰·배포·다른 작업 완료를 기다릴 때: `<!-- clef:status=waiting | reason=대기 중인 사유 1줄 -->`
  - 작업 완료 보고나 단순 안내일 때: `<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->`
```

### 2. Claude Code / Codex 네이티브 Hook 연동 (즉시 감지)

- **Claude Code** (`~/.claude/settings.json`의 `PermissionRequest`, `Stop`, `Notification` 훅):
  ```bash
  node /path/to/agent-clef/scripts/clef-hook.mjs claude
  ```
- **Codex** (`~/.codex/config.toml`):
  ```toml
  notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]
  ```

## 테스트

```bash
npm test
```
