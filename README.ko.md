<h1><img src="public/logo.svg" alt="AgentClef logo" width="36" /> AgentClef</h1>

**한국어** | [日本語](README.ja.md) | [English](README.md)

**Codex · Claude · Gemini(Antigravity)** 세션을 여러 리포지토리 · Git 브랜치/Worktree · Epic 단위로 한눈에 관제하고 직접 지시할 수 있는 로컬 웹 대시보드입니다.

[기여 전 필독 · 핵심 원칙](docs/PRINCIPLES.md)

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

AgentClef를 내려받은 뒤, 글로벌 에이전트 규칙과 macOS 로그인 자동 실행을 추가할지 각각 고릅니다:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh | bash
```

*(수동 클론 후 실행: `git clone https://github.com/codingclef/agent-clef.git ~/.agentclef/app && bash ~/.agentclef/app/scripts/install.sh`)*

스크립트를 먼저 읽어보고 설치하려면:

```bash
curl -fsSL https://raw.githubusercontent.com/codingclef/agent-clef/main/scripts/install.sh -o agentclef-install.sh
less agentclef-install.sh
bash agentclef-install.sh
```

### 설치할 때 바뀌는 것

| 바뀌는 것 | 위치 | 먼저 묻기 |
| --- | --- | --- |
| 앱과 데이터 | `~/.agentclef/app` (또는 `AGENTCLEF_DIR`) | 아니요 |
| [상태 태그 규칙](#1-글로벌-에이전트-규칙-인라인-숨김-상태-태그) | 설치된 에이전트의 `~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md` | 예 |
| 로그인 자동 실행 | `~/Library/LaunchAgents/com.agentclef.dashboard.plist`, 로그는 `~/Library/Logs/agentclef.log` | 예 |

- 아래 두 가지는 바뀔 파일과 들어갈 내용을 그대로 보여준 뒤 각각 묻습니다. `y` 또는 `yes`만 동의로 봅니다. 거절해도 설치는 끝나며, 대시보드 시작 방법과 나중에 추가하는 명령을 안내합니다.
- 물어볼 터미널이 없으면 둘 다 건너뜁니다. 자동화할 때는 미리 답할 수 있습니다: `curl -fsSL … | AGENTCLEF_RULES=yes AGENTCLEF_AUTOSTART=no bash`
- 다시 실행하면 앱을 업데이트합니다. 이미 설정된 항목은 묻지 않고 그대로 두며, 자동 실행이 등록된 대시보드는 재시작합니다.

### 되돌리기

앱 폴더(`cd ~/.agentclef/app`)에서 실행합니다:

```bash
npm run setup:remove         # 상태 태그 규칙만 제거
npm run autostart:uninstall  # 로그인 자동 실행만 해제하고 그 서버를 종료
npm run teardown             # 둘 다
```

- AgentClef가 추가한 내용과 정확히 같은 부분만 지웁니다(영어·한국어·일본어, 이전 버전 포함). 직접 고쳤거나 코드 블록에 인용한 것으로 보이면 지우지 않고 파일과 줄 번호를 알려줍니다. 다른 내용이 없던 파일은 빈 파일로 남깁니다.
- `CODEX_HOME`, `CLAUDE_HOME`, `CLAUDE_CONFIG_DIR`, `ANTIGRAVITY_HOME`을 쓴다면 제거할 때도 같은 값을 지정하세요.
- 규칙은 이 Mac의 모든 AgentClef 복제본이 함께 씁니다. `teardown`은 다른 복제본의 자동 실행을 건드리지 않고, `autostart:uninstall`은 어느 폴더의 등록이든 해제합니다.
- 앱 폴더와 `data/`는 지우지 않습니다. 메모와 예약이 더 필요 없을 때 직접 삭제하세요.

## 수동 설치 (macOS)

1. Mac 환경에 이 리포지토리를 `git clone`합니다.
2. 필요에 따라 초기 설정과 로그인 시 자동 실행을 등록합니다:
   ```bash
   npm run setup:preview -- --lang=ko  # 바뀔 내용만 보기 (파일은 그대로)
   npm run setup -- --lang=ko  # 설치된 에이전트 글로벌 규칙에 상태 태그 자동 등록 (기본값: en)
   npm run autostart:install   # macOS 로그인 시 백그라운드 자동 실행 등록 (선택)
   ```
   *(자동 실행 상태 확인: `npm run autostart:status`, 해제와 규칙 제거: [되돌리기](#되돌리기))*
3. `npm run setup`을 잊고 바로 `npm start`를 실행해도, 대시보드 상단에 **1클릭 자동 등록** 배너가 자동으로 뜹니다.

### 선택 환경변수

- `PORT`: 웹 서버 포트 (기본값 `4173`)
- `CODEX_HOME`: Codex 홈 경로 재정의 (기본값 `~/.codex`)
- `CLAUDE_HOME`: Claude 홈 경로 재정의 (기본값 `~/.claude`)
- `ANTIGRAVITY_HOME`: Antigravity 홈 경로 재정의 (기본값 `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: 최근 며칠 이내 세션을 불러올지 (기본값 `14`)

### 다른 Mac에서 실행하기

Node.js 18 이상과 Git, 사용할 CLI를 설치하고 해당 CLI에 로그인하세요. Codex 기록과 Antigravity 요약 조회에는 SQLite를 지원하는 Python 3가 필요합니다. Codex는 일주일 동안 쓰지 않은 세션 기록을 압축하며, 이 기록을 읽으려면 Node.js 22.15 이상이 필요합니다. 회사 기기에서 전역 규칙 변경이나 로그인 자동 실행을 원하지 않으면 저장소를 복제한 뒤 `node src/server.mjs`로 실행하세요. 한 줄 설치는 두 가지를 각각 물어본 뒤 설정합니다. 터미널 열기, Finder 폴더 선택, 알림과 로그인 자동 실행은 macOS용입니다.

AgentClef에서 직접 시작한 Claude·Codex 작업은 프로세스를 재사용합니다. 외부 세션과 출처가 없는 세션은 기존처럼 요청마다 재개합니다. 로컬 CLI와 표준 입출력으로 통신하며 프롬프트와 CLI가 읽은 자료는 기존 모델 제공자에게 전달될 수 있습니다. 추가 중계 서버는 없습니다. 명령을 검토한 후 이번 요청만 승인하거나 거절하세요. 여기서 시작한 Claude 세션은 질문 답변과 계획 확인도 대시보드에서 할 수 있습니다. 읽기 전용 계획은 승인하면서 쓰기 권한을 선택할 때만 권한이 바뀌며, 이후 읽기 전용 지시는 새 프로세스에서 실행합니다. 요청마다 재개하는 세션은 질문과 계획을 전달할 수 없습니다. Codex 읽기 전용 작업은 저장된 '항상 허용' 규칙을 무시하도록 요청마다 새 프로세스로 실행하며, `codex exec --ignore-rules`를 지원하는 버전이 필요합니다. 연결이 끊기면 다음 입력에서 같은 세션을 재개합니다. 결과가 불명확할 때는 변경 사항을 확인한 뒤 다시 지시하세요.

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
  - 사용자가 이어서 보낼 만한 메시지가 분명하면 태그의 마지막 항목으로 덧붙인다: `| next=그대로 보낼 수 있는 완성된 메시지`. 없으면 생략한다.
```

0.12.0 이하에서 규칙을 설치했다면 `npm run setup:remove`와 `npm run setup -- --lang=ko`를 차례로 한 번 실행해야 추천 다음 메시지(`next` 줄)가 나옵니다.

### 2. Claude Code / Codex 네이티브 Hook 연동 (즉시 감지)

- **Claude Code** (`~/.claude/settings.json`의 `PermissionRequest`, `Stop`, `Notification` 훅):
  ```bash
  node /path/to/agent-clef/scripts/clef-hook.mjs claude
  ```
- **Codex** (`~/.codex/config.toml`):
  ```toml
  notify = ["node", "/path/to/agent-clef/scripts/clef-hook.mjs", "codex"]
  ```

### 3. 상태 판정 방식

- **Claude**: `claude agents --json`을 지원하는 CLI면 CLI가 알려주는 실행·유휴·승인 대기 상태를 우선합니다. 지원하지 않으면 기록과 훅으로 판단합니다.
- **Codex**: 기록에 남은 승인 설정으로 사용자 승인이 필요한 명령인지 구분합니다. 이미 승인했는지는 Codex 내부 로그(`logs_*.sqlite`)에서 확인하며 몇 초 늦을 수 있습니다. 공식 형식이 아니어서 읽지 못하면 승인 대기로 표시합니다. 승인을 요청할 수 있는 스크립트는 앞선 명령이 실행 중이어도 승인 대기로 표시합니다. 그중 승인한 명령이 아직 실행 중이면 다른 명령이 승인을 기다리는지 가릴 수 없어 「승인 여부 미확인」으로 표시합니다. 이전 턴에서 백그라운드로 넘어간 스크립트도 Codex가 기다리는 중이 아니면 이렇게 표시합니다. 앞서 저장해 둔 함수를 불러와 실행하는 스크립트도 내용을 알 수 없어 마찬가지입니다.
- **승인 여부 미확인**: 도구가 조용한 이유가 긴 명령인지 승인 대기인지 알 수 없으면 `진행 중`에 두고 이 배지를 붙입니다. 알림은 보내지 않습니다. Gemini는 확인할 신호가 없어 항상 이 방식입니다.
- **읽기 실패 / 기록 해석 불가**: 미설치와 구분해 원인을 배너에 표시하고, 마지막으로 읽은 카드를 유지합니다. 기록 형식이 바뀐 세션은 `내 차례`에 표시합니다.
- **상태 불확실**: CLI 업데이트 등으로 기록은 읽히지만 상태 판단에 쓰는 내용을 찾을 수 없는 경우입니다. 상태·위치·알림은 그대로 두고, 실제와 다를 수 있다고 배지와 배너로 알립니다. 모든 형식 변경을 알아챌 수 있는 것은 아닙니다.
- **다른 에이전트에게 넘기기**: 상세 창에서 같은 폴더에 새 세션을 시작해 작업을 이어갑니다. 처음 지시, 중간의 사용자 메시지, 최근 대화와 Git 상태를 약 4만 자 안에서 보내며, 도구 출력은 빼고 넘친 메시지는 생략했다고 표시합니다. 보낼 내용은 미리 볼 수 있고, 그 사이 대화가 바뀌면 보내지 않습니다. 대화는 넘겨받는 CLI에 설정된 모델 제공자에게 전송됩니다. 두 세션은 서로 연결되며, 한쪽이 작업 중일 때 다른 쪽에 지시하거나 터미널로 열면 먼저 묻습니다. 터미널에서 직접 연 세션은 막을 수 없습니다.
- **전송 대기**: AgentClef에서 실행 중인 작업에는 후속 지시를 5건까지 대기열에 올릴 수 있습니다. 작업이 끝나면 한 건씩 순서대로 보내며, 보내기 전에는 수정하거나 삭제할 수 있습니다. 에이전트가 질문으로 끝냈거나, 작업을 중단했거나, 오류가 났거나, AgentClef를 다시 시작했으면 보내지 않고 보류합니다. 질문은 글의 표현으로 판단하므로 놓칠 수 있습니다. `이어서 보내기`를 누르면 다시 보냅니다. 예약 실행 중에는 올릴 수 없습니다.
- **후속 지시**: 다른 터미널이나 앱에서 실행 중인 세션이면 보내기 전에 한 번 확인합니다. Codex 앱이나 터미널이 대화를 열어 두고 있으면 작업이 끝났어도 Codex가 전송을 거부하므로, 보내지 않고 이유를 안내합니다. 앱을 완전히 종료하거나 터미널의 Codex를 종료하면 보낼 수 있습니다. 확인에는 `lsof`를 사용하며, 없으면 확인 없이 보냅니다. 10초 안에 끝나지 않으면 보내지 않고, 다시 시도할지 그래도 전송할지 묻습니다.
- **누적 토큰**: 세션 전체의 입력·캐시·출력 합계입니다. Claude 하위 에이전트 사용량은 포함하지 않습니다.

## 로컬 예약 봇

회사 Mac에서는 먼저 저장소에서 `node src/server.mjs`로 수동 실행하세요. 전역 규칙이나 로그인 자동 시작을 등록하지 않습니다. **예약 봇 → 실행 환경 확인**에서 Git과 CLI의 버전·로그인 상태를 확인한 다음, 신뢰하는 Git 프로젝트의 최상위 폴더와 현재 브랜치를 선택하세요. 새 예약과 복제본은 기본적으로 꺼져 있습니다. 자동 시작은 선택 사항입니다. PATH나 설정을 바꿨다면 허용된 환경에서만 `npm run autostart:install`로 다시 등록하세요.

- 자동 실행은 macOS에서 Claude Code 2.1.351 이상의 2.1.x와 Codex 0.180.0만 지원합니다. 다른 버전, 관리 정책 또는 권한 검증 실패로 실행이 제한될 수 있습니다. 먼저 초안으로 저장하세요. 기본은 읽기 전용입니다. 읽기 범위가 프로젝트 안으로만 제한된다는 보장은 없습니다. Codex의 허용 규칙(`.codex/rules`)이 있어도 예약 실행은 쓰기를 막습니다.
- Claude의 격리 편집은 매번 지정 브랜치의 커밋으로 새 worktree를 만듭니다. 미커밋 변경은 복사하지 않습니다. 선택한 커밋이 외부 Git 필터(git-lfs 등)를 사용하면 활성화할 때 차단합니다. 쓰기마다 승인이 필요하며 5분 무응답 또는 총 30분 경과 시 중지합니다. 편집 폴더 준비 중 지시 전송에 실패하면 반복 예약을 일시정지합니다(**지금 실행**은 제외). 기록에서 경로와 브랜치를 확인하세요. 자동 커밋·푸시·삭제는 없습니다. Task가 없으면 `git worktree list`로 확인한 뒤 변경 사항을 보존하고 직접 정리하세요.
- 컴퓨터가 깨어 있고 서버가 실행 중이어야 합니다. 브라우저는 닫아도 됩니다. 15초마다 확인하며 예정 시각부터 60초가 지나면 건너뜁니다. 자동 보충 실행은 없습니다. 놓친 예약은 목록이나 기록의 **지금 실행**으로 한 번 실행할 수 있으며, 다음 예약 시각은 바뀌지 않습니다. 저장한 시간대에서 없는 날짜·시각은 생략하고 중복 시각은 첫 번째만 실행합니다. 일시정지·삭제는 이후 일정에만 적용합니다. 실행 중인 회차는 기록에서 따로 중지하세요.
- 동시 실행은 전체 2개, 같은 Git 저장소는 1개입니다. 수동 상주 세션을 밀어내지 않습니다. `AGENTCLEF_RESIDENT_MAX=0`이면 예약을 실행하지 않습니다. 최근 24시간에 기본 24회까지 실행을 시도합니다. `AGENTCLEF_SCHEDULE_LIMIT`으로 조정할 수 있으며 금액 상한은 아닙니다.
- 프롬프트와 읽은 자료가 CLI에 설정된 모델 제공자(기본 Anthropic 또는 OpenAI)에 전송되어 구독량이나 API 비용을 사용할 수 있습니다. 별도 중계나 결과 전송은 없습니다. CLI 자체 대화 기록은 남을 수 있습니다. 예약 원문은 로컬 `data/schedules.json`에 평문으로 저장하며 31일이 지난 종료 이력은 최근 실행을 제외하고 월별 `data/schedule-runs-YYYY-MM.json`으로 보관합니다.
- 한 컴퓨터의 로컬 디스크에서만 사용하세요. 다른 컴퓨터로 `~/.agentclef/scheduler-install.json`을 복사하지 마세요. 설치 식별자나 데이터 경로가 바뀌면 프로젝트를 다시 지정하고 활성화하세요. `data/schedules.lock` 소유 서버만 예약을 변경합니다. 비정상 종료로 남은 잠금은 자동으로 회수하며, 소유 서버가 종료되면 대기 중이던 서버가 이어받습니다. 파일이 손상되면 원본을 보존하고 백업으로 복구하세요. 결과 미확인 회차는 프로세스와 변경 내역을 직접 확인해야 해당 저장소의 예약 보류를 해제할 수 있습니다.

## 버전 관리

제품 이름 옆의 버전을 누르면 변경 내역이 열립니다. `main`에 병합할 때 `package.json`의 `version`을 올리고, `public/changelog.js` 맨 위에 한국어·일본어·영어 내역을 추가합니다.

- 기능 추가: 가운데 번호를 올립니다 (0.4.0 → 0.5.0)
- 수정이나 작은 개선만: 끝 번호를 올립니다 (0.4.0 → 0.4.1)

두 버전이 다르거나 번역이 빠지면 `npm test`가 실패합니다.

## 테스트

```bash
npm test
```
