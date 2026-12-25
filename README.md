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
2. 회사 맥북에서 `git clone` 후 바로 `npm start` 실행
3. 회사 맥북의 `~/.codex`, `~/.claude`, `~/.gemini/antigravity`가 자동으로 감지됩니다.

### 선택 환경변수

- `PORT`: 웹 서버 포트 (기본값 `4173`)
- `CODEX_HOME`: Codex 홈 경로 재정의 (기본값 `~/.codex`)
- `CLAUDE_HOME`: Claude 홈 경로 재정의 (기본값 `~/.claude`)
- `ANTIGRAVITY_HOME`: Antigravity 홈 경로 재정의 (기본값 `~/.gemini/antigravity`)
- `AGENTCLEF_LOOKBACK_DAYS`: 최근 며칠 이내 세션을 불러올지 (기본값 `14`)
