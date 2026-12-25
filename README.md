# AgentClef

Codex · Claude · Gemini(Antigravity) 세션을 **Task / 리포지토리 / Epic(내 그룹)** 단위로 한눈에 관제하는 로컬 웹 대시보드입니다.

## 특징

- **외부 의존성 0개**: `npm install` 없이 Node.js만으로 즉시 실행 (개인 맥북 → 회사 맥북 이전 시 사내 프록시·빌드 오류 없음)
- **자동 어댑터 탐지**: 실행되는 맥북의 `~` 기준으로 설치된 에이전트(`~/.codex`, `~/.claude`, `~/.gemini/antigravity`)만 읽기 전용으로 자동 연결
- **코드와 데이터 분리**: 내가 만든 Epic·아카이브·메모는 `data/store.json`(`.gitignore` 처리)에만 저장되어 회사 프로젝트 정보가 Git에 올라가지 않음
- **100% 로컬 실행**: `http://localhost:4173`에서만 동작하며 외부 서버로 데이터를 전송하지 않음
- **macOS 시스템 알림 + 브라우저 탭 뱃지**: `내 차례` 또는 `막힘` 전환 시 네이티브 알림 발송

## 실행 방법

```bash
npm start
```

브라우저에서 `http://localhost:4173`을 열면 됩니다.  
포트를 바꾸려면:

```bash
PORT=4200 npm start
```

## 회사 맥북으로 옮기기

1. 이 폴더를 개인 Git(Private repo)에 push
2. 회사 맥북에서 `git clone` 후:
   ```bash
   npm run setup              # 설치된 에이전트 글로벌 규칙에 상태 태그 자동 등록
   npm run autostart:install  # macOS 로그인 시 백그라운드 자동 실행 등록 (선택)
   ```
   *(수동 실행만 원하면 `npm start`, 자동 실행 해제는 `npm run autostart:uninstall`, 상태 확인은 `npm run autostart:status`)*
3. `npm run setup`을 잊고 바로 `npm start`를 실행해도, 대시보드 상단에 **1클릭 자동 등록** 배너가 자동으로 뜹니다.
4. 회사 맥북의 `~/.codex`, `~/.claude`, `~/.gemini/antigravity`가 자동으로 감지됩니다.

### 선택 환경변수

- `PORT`: 웹 서버 포트 (기본값 `4173`)
- `CODEX_HOME`: Codex 홈 경로 재정의 (기본값 `~/.codex`)
- `CLAUDE_HOME`: Claude 홈 경로 재정의 (기본값 `~/.claude`)
- `ANTIGRAVITY_HOME`: Antigravity 홈 경로 재정의 (기본값 `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: 최근 며칠 이내 세션을 불러올지 (기본값 `14`)

## 정확도 극대화 (선택 설정)

### 1. 글로벌 에이전트 규칙 (인라인 숨김 상태 태그)
`~/.gemini/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`에 아래 내용을 추가하면 오탐 없이 100% 정확한 상태/액션이 표시됩니다:

```markdown
## AgentClef 상태 보고

- 진행 상태(`update_focus`, `update_steps`, `update_plan`, `TodoWrite`)는 한국어로 작성한다.
- 답변 맨 마지막 줄에 AgentClef 대시보드용 숨김 상태 태그를 1줄 남긴다:
  - 사용자의 결정·선택·승인·답변이 필요할 때: `<!-- clef:status=decision | action=사용자가 결정/확인할 핵심 1줄 -->`
  - 작업 완료 보고나 단순 안내일 때: `<!-- clef:status=review | summary=완료된 핵심 결과 1줄 -->`
```

### 2. Claude Code / Codex 네이티브 Hook 연동 (즉시 감지)
- **Claude Code** (`~/.claude/settings.json`의 `hooks`에 `PermissionRequest`, `Stop`, `Notification` 연결):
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
