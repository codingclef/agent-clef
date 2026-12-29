# `public/app.js`와 `public/styles.css` 분리 설계

기준 커밋: `3430e9d` (2026-12-28, 0.10.0). 처음 설계는 `8a9fd5e`에서 썼고, 병합된 작업에 맞춰 다시 조사했다. 그 뒤 병합된 PR #28(Codex 잠금 안내)도 반영했다. `styles.css`와 `app.js` 모두 나눴다. 결과는 4장과 5장에 있다. 1장과 7장은 나누기 전 기준 커밋의 기록이다.

지켜야 할 것: 화면과 동작은 그대로 둔다. npm 패키지, 프레임워크, 빌드 과정을 추가하지 않는다.

## 1. 나누기 전 구조

`app.js` 2,933줄은 함수 91개와 최상위 실행 코드로 되어 있다. `i18n.js`, `changelog.js` 다음에 일반 script로 불러온다. 예약 봇 창인 `schedule-ui.js` 361줄은 모듈이다.

### 초기화 순서

1. `i18n.js`가 `window.AGENTCLEF_I18N`과 `window.AGENTCLEF_SERVER_TEXT`에 번역을, `changelog.js`가 `window.AGENTCLEF_CHANGELOG`에 변경 내역을 넣는다.
2. `app.js`가 상수와 `state`를 만든다. 이때 저장된 언어, 보기, 설정 배너 닫힘 여부를 읽는다.
3. 2167~2847행에서 버튼과 입력창에 이벤트를 연결한다.
4. 언어 선택값, 고정 문구, 변경 내역을 적용하고, 강조색과 테마를 복원한다.
5. `/api/state`를 한 번 받아 쓰다 만 질문·계획 답변을 되살리고 보드를 그린 뒤 `/api/stream`에 연결한다. 연결되면 서버가 최신 상태를 바로 한 번 더 보낸다. 첫 조회가 실패하면 3초 뒤 다시 한다.
6. `schedule-ui.js`는 모듈이라 문서를 다 읽은 뒤, 곧 `app.js` 다음에 실행된다.

### 전역 상태

| 상태 | 누가 바꾸나 |
|---|---|
| `tasks`, `epics`, `knownRepos`, `schedules`, `adapters`, `system`, `setup`, `settings` | 서버 응답만. 같은 복사 코드가 3곳에 있다(새 작업 시작 직후 2709행, SSE 수신 2880행, 첫 조회 2918행) |
| `lang`, `view`, `agentFilter`, `statusFilter`, `search`, `setupBannerDismissed` | 상단 영역 이벤트. `view`는 새 작업·Epic 생성 뒤에도 바뀐다 |
| `selectedTaskId`, `drawerImages`, `drawerUsed`, `sendBlock` | 상세 창. `selectedTaskId`는 임시 ID가 실제 ID로 바뀔 때 SSE 처리에서도 바뀐다 |
| `newTaskAgent`, `newTaskImages`, `selectedEpicColor` | 새 작업·Epic 창 |

`state` 밖에도 있다. 이 값은 쓰는 코드와 같은 파일에 둔다.

| 값 | 쓰는 곳 |
|---|---|
| `modelCatalogs` | 모델 선택. 예약 봇도 `getModelCatalog`로 읽는다 |
| `openRequests` | 질문·계획 응답 |
| `pendingNotes` | 상세 창 메모. 임시 ID가 바뀔 때 SSE 처리에서도 고친다 |
| `sendingPrompts`, `detailRequest`, `openingTask` | 상세 창 |
| `expandedFamilies`, `foldedSearchResults` | 카드의 하위 세션 목록. 검색어가 바뀌면 상단 이벤트가 `foldedSearchResults`를 비운다 |
| `conversation`, `conversationRequest` | 대화 창 |

화면 자체에도 상태가 있다. 입력 중인 글, 모델·권한 선택, 승인 배너의 `dataset.token`은 `state`에 없고 DOM에만 있다. 그래서 갱신할 때 이 요소를 새로 만들면 입력이 사라진다.

### 함수 의존 관계

```
첫 조회·SSE ─→ 보드 ─→ 상세 창 ─→ 질문·계획, 승인, Git, 모델 선택, 이미지 첨부 ─→ 통신·알림·번역·형식
새 작업 창 ──→ 보드, 상세 창, 모델 선택, 이미지 첨부
대화 창, 변경 내역 창 ──→ 통신·번역·형식
예약 봇 창 ──→ 상세 창, 모델 목록, 통신·알림·번역·형식
```

함수 사이에 순환은 없다. 보드 카드가 상세 창을 열지만, 상세 창은 보드를 부르지 않고 서버 갱신을 기다린다. 분리할 때 이 방향을 유지한다. 예외는 `renderBoard`가 새 작업 창의 Antigravity 버튼을 바꾸는 `renderAgyAvailability`다. 2장에서 옮긴다.

### 중복

- 서버 상태를 `state`로 복사하는 코드 3곳. 내용이 같다.
- 보관 버튼 문구와 Worktree 버튼 표시 2곳. `openDrawer`가 `renderDrawerDynamic`을 부른 뒤 같은 내용을 다시 그린다. `openDrawer` 쪽을 지우면 된다.

## 2. 목표 구조

브라우저가 기본 지원하는 ES 모듈을 쓴다. 크기는 나눈 뒤의 실제 줄 수다.

| 파일 | 내용 | 가져오는 파일 | 크기 |
|---|---|---|---|
| `public/i18n.js`, `public/changelog.js` | 번역 문구, 변경 내역. 일반 script로 유지 | 없음 | 그대로 |
| `public/app/state.js` | `state`, `applySnapshot`, 하위 세션 묶기, 활성·보관 목록, 필터 | 없음 | 118줄 |
| `public/app/common.js` | `t`, 서버 문구 번역, 상태 이름, 이스케이프, 시간 표시, `api`, `trySave`, `showToast` | state | 197줄 |
| `public/app/markdown.js` | 에이전트 답장의 Markdown을 HTML로 변환. 상세 창과 대화 창이 함께 쓴다 | common, links | 나눈 뒤 추가 |
| `public/app/links.js` | 답장에서 링크와 이미지를 찾는다. 서버의 `src/links.mjs`와 내용이 같아야 하며 테스트가 비교한다 | 없음 | 나눈 뒤 추가 |
| `public/app/documents.js` | Antigravity가 사용자에게 쓴 문서를 여는 창 | common, markdown, pictures | 나눈 뒤 추가 |
| `public/app/pictures.js` | 답장 속 사진을 크게 보기, 불러오지 못한 이유 표시 | common | 나눈 뒤 추가 |
| `public/app/controls.js` | 모델·추론 선택과 모델 목록 조회, 이미지 첨부. 상세 창과 새 작업 창이 함께 쓴다 | state, common | 356줄 |
| `public/app/request.js` | Claude 질문·계획 응답 | state, common | 265줄 |
| `public/app/drawer.js` | 상세 창, 승인, Git, 권한 선택, 후속 지시, 상세 창 이벤트 | state, common, controls, request | 885줄 |
| `public/app/board.js` | 상단 수치, 카드, 하위 세션 목록, 보드 보기, 확인·대기 | state, common, request, drawer | 602줄 |
| `public/app/dialogs.js` | 새 작업 창, Epic 창, 대화 창, 변경 내역 창과 그 이벤트 | state, common, controls, board, drawer | 382줄 |
| `public/app/handoff.js` | 다른 에이전트에게 넘기는 창: 미리보기, 바뀐 대화 안내, 새 세션 시작 | state, common, controls, dialogs | 207줄 |
| `public/schedule-ui.js` | 예약 봇 창. 위치와 이름을 유지한다 | state, common, controls, drawer, schedule-clock | 371줄 |
| `public/app.js` | 시작점. 상단 이벤트, 언어·테마, 첫 조회, SSE | 위 전부 | 226줄 |

- 대화 창(80줄)과 변경 내역 창(35줄)은 작아서 파일을 따로 만들지 않고 `dialogs.js`에 둔다. CSS도 `dialogs.css`에 있어 짝이 맞는다. 이보다 더 나누지 않는다.
- `board.js`는 카드에 질문 요약을 쓰려고 `request.js`의 `requestCardText`도 가져온다.
- 하위 세션 상태를 판단하는 `childState`와 승인 대기를 판단하는 `awaitsApproval`은 여러 파일이 쓰고 `state`의 작업만 보므로 `state.js`에 둔다.
- `renderAgyAvailability`는 `renderBoard`에서 떼어 `dialogs.js`로 옮긴다. 결과가 서버 상태와 언어에만 달려 있으므로 `app.js`가 서버 상태를 받을 때와 언어를 바꿀 때, `dialogs.js`가 새 작업 시작 직후에 부른다.

`public/schedule-clock.js`는 서버(`src/scheduler.mjs`)도 가져다 쓴다. 옮기거나 브라우저 기능을 넣지 않는다.

### 규칙

- 표의 아래쪽 파일만 위쪽 파일을 가져온다. 위쪽에서 아래쪽이 필요해지면 `app.js`가 둘을 차례로 부르게 한다.
- `state`는 `state.js`가 만든 객체 하나만 쓴다. 속성은 바꿔도 되지만 객체를 새로 대입하지 않는다.
- 서버에서 온 값은 `applySnapshot(snap)`으로만 넣는다. 나머지 값은 1장 표의 담당 파일이 바꾼다. 임시 ID 전환은 `drawer.js`의 함수로 옮기고 SSE 처리에서는 호출만 한다.
- 가져오는 것만으로 화면이 바뀌거나 이벤트가 연결되면 안 된다. 각 파일은 `initDrawer()` 같은 함수를 내보내고 `app.js`가 지금 순서대로 부른다.
- 가져오기 경로는 `./app/state.js`처럼 상대 경로와 확장자를 모두 쓴다. 같은 파일을 `?v=1`처럼 다른 주소로 부르면 `state`가 두 개 생기므로 금지한다.

### `i18n.js`와 로딩 순서

`i18n.js`와 `changelog.js`는 일반 script로 두고 `app.js`만 `<script type="module" src="/app.js">`로 바꾼다. 일반 script가 먼저 실행되고 모듈은 문서를 다 읽은 뒤 실행되므로 번역이 항상 먼저 준비된다. 번역을 고치는 다른 작업에도 영향이 없다. `tests/translations.test.mjs`는 `app.js`와 `public/app/`의 파일을 함께 읽는다.

일반 script는 첫 화면을 그리기 전에 실행됐지만 모듈은 그 뒤에 실행될 수 있다. 그러면 저장된 밝은 테마나 다른 언어 대신 기본값인 어두운 테마와 한국어가 먼저 보인다. 요청마다 40ms 지연을 준 Chrome에서 14번 중 14번 나타났다. 그래서 `app.js`를 `<head>`에서 `blocking="render"`로 불러온다. 실행이 끝난 뒤 첫 화면을 그리므로 14번 중 0번이 됐다. Firefox는 아직 이 속성을 지원하지 않아 잠깐 보일 수 있다.

모듈 안의 함수는 `window`에서 보이지 않는다. 현재 HTML의 인라인 코드는 PR 링크의 `event.stopPropagation()`뿐이라 문제없다.

예약 봇은 다르다. `schedule-ui.js`는 이미 모듈이지만 `app.js`의 전역 이름 12개(`state`, `t`, `escapeHtml`, `api`, `showToast`, `openDrawer`, `FALLBACK_MODELS`, `getModelCatalog`, `getModelEfforts`, `loadModelCatalog`, `findListedModel`, `effortLabel`)를 가져오기 없이 쓴다. `app.js`만 모듈로 바꾸면 `escapeHtml is not defined` 오류로 예약 창이 열리지 않는다. 그래서 4장 1단계에서 `app.js`가 이 이름을 내보내고 `schedule-ui.js`가 가져오게 한다. `app.js`는 이 단계에서 `schedule-ui.js`를 가져오지 않으므로 순환하지 않는다. PR #4 복사본에서 이렇게 바꿔 Chrome으로 열었고, 예약 목록과 새 예약 창이 오류 없이 열렸다.

### 서버

`src/server.mjs`는 수정할 필요가 없다. 하위 폴더 파일을 `application/javascript`로 제공하고 캐시를 막는다. `state`, `api`, `t`를 `public/app/`으로 나눈 임시 복사본을 실제 서버와 Chromium 기반 브라우저에서 열어 확인했다. 보드 표시, 상세 창, 4초 갱신 중 입력 유지, 언어 전환이 동작했고 콘솔 오류가 없었다. Safari와 Firefox에서는 확인하지 않았다.

## 3. 시작 조건

처음 설계가 기다리던 작업(상태 신뢰도, Claude 질문·계획, 모델 목록, Antigravity, 예약 봇)과 그 뒤의 PR #24, #25, #26은 모두 `3430e9d`에 병합됐다. 옮기는 동안 `public/app.js`와 `public/styles/`를 고치는 다른 작업이 없어야 한다. 단계를 시작하기 전에 열린 PR을 확인한다.

## 4. `app.js` 옮기는 순서

한 단계를 한 커밋으로 한다. 옮기는 커밋에서는 이름과 내용을 바꾸지 않는다. `export`와 `import`, 이벤트를 `init` 함수로 감싸는 것만 허용한다. 중복 제거는 따로 커밋한다.

1. `index.html`에서 `app.js`를 모듈로 바꾼다. 코드는 옮기지 않는다. 같은 커밋에서 `app.js`의 이름 12개를 내보내고 `schedule-ui.js`가 `./app.js`에서 가져오게 한다. 코드를 옮길 때마다 이 가져오기 경로도 새 파일로 바꾼다.
2. `state.js`를 만든다.
3. 상태 복사 3곳을 `applySnapshot`으로 합친다.
4. `common.js`를 옮긴다.
5. `controls.js`를 옮긴다.
6. `openDrawer`의 중복 렌더링을 지운다.
7. `request.js`, `drawer.js` 순서로 옮긴다. 권한 선택(`renderPermissionOptions` 등)도 `drawer.js`로 간다.
8. `board.js`를 옮긴다.
9. `renderAgyAvailability` 호출을 `renderBoard`에서 떼어 낸 뒤 `dialogs.js`를 옮긴다.
10. `schedule-ui.js`의 최상위 실행 코드를 `initSchedules()`로 감싸 `app.js`가 부르게 하고, `index.html`의 별도 script를 지운다. `app.js`에 시작 코드만 남았는지 확인한다.

### 결과

10단계를 모두 했다. 설계와 다른 점은 세 가지다.

- `renderAgyAvailability`를 `renderBoard`에서 떼는 일을 9단계에서 8단계 앞으로 옮겼다. 그대로 두면 `board.js`가 `app.js`를 거꾸로 가져온다.
- 임시 ID 전환을 함수로 묶는 커밋(`carryPendingNotes`, `refreshDrawer`)을 7단계의 옮기는 커밋과 나눴다.
- 마지막에 `blocking="render"` 커밋을 더했다. 이유는 2장에 있다.

PR #28까지 병합된 `b856ef7`과 비교한 결과다.

| 확인 | 결과 |
|---|---|
| DOM 대역에서 화면 상태와 서버 요청 152가지(한국어, 영어) | 차이 0건. 단계마다 할 때는 148가지였고 역시 0건 |
| Chrome 화면 16개를 1280px와 390px, 라이트와 다크로 찍은 64장 | 픽셀까지 같음 |
| Chrome에서 같은 조작을 한 뒤 기록 비교(상세 창, Codex 잠금 안내, 보드와 새 작업, 예약 봇) | 차이 0건 |

Chrome 조작에는 갱신 중 입력·커서·스크롤 유지, 조합 중인 한글(Chrome 디버깅 명령으로 흉내 냄), 이미지 붙여넣기·끌어 놓기·4장 제한, Tab 순서, 언어·테마 변경, Epic 삭제, 예약 만들기·수정·복제·삭제, 서버 재시작 뒤 재연결이 들어 있다. 폴더·터미널 열기, Worktree 정리, 예약 실행 중지는 보낸 요청만 확인했다.

### 단계마다 확인할 것

1. `npm test`
2. `git diff --color-moved=dimmed-zebra HEAD~1`로 옮긴 줄 외에 바뀐 곳이 없는지 확인
3. 임시 HOME과 앱 복사본을 비어 있는 포트에서 열어 콘솔 오류 확인
4. 1, 7, 10단계 뒤에는 아래 수동 확인 목록 전체 확인

### 되돌리는 방법

문제가 생기면 그 단계의 커밋만 `git revert`한다. 뒤 단계가 이미 있으면 최신 커밋부터 차례로 되돌린다. 서버 데이터와 저장 형식을 바꾸지 않으므로 데이터는 되돌릴 것이 없다. 열려 있던 탭은 새로고침한다.

## 5. `styles.css` 분리

사용자가 2026-12-27에 5개 파일 구성을 정했다. 아래 순서의 1, 2단계까지 했다. 3단계는 화면이 바뀌므로 남겨 두었다. Tailwind, Sass, CSS Modules는 쓰지 않는다.

### 파일 구성

`public/styles/`에 두고 `index.html`에서 아래 순서대로 `<link>`로 불러온다.

| 파일 | 내용 | 크기 |
|---|---|---|
| `tokens.css` | 색상, 테마, 강조색 변수, 레이어 순서 | 55줄 |
| `base.css` | 기본값, 유틸리티, 버튼, 입력창, 배지, 상태 점, 보기 탭, 창 틀, 토스트, 모델 안내, 애니메이션. 여러 창이 함께 쓰는 `.drawer-section`, `.field-label`, `.image-chip`, `.timeline-turn` | 422줄 |
| `board.css` | 상단, 필터, 보드 안내줄, 카드, 하위 세션 목록, 이 화면의 반응형 규칙 | 745줄 |
| `drawer.css` | 상세 창, 승인·질문, Git diff, 후속 지시 | 347줄 |
| `dialogs.css` | 새 작업 창, 새 Epic 창, 예약 봇 창, 대화 창, 변경 내역 창 | 143줄 |

- 두 화면 이상에서 쓰는 규칙만 `base.css`에 둔다. 반응형 규칙은 해당 화면의 파일에 둔다.
- 글자 크기와 간격 변수는 아직 없다. 이동할 때 새로 만들지 않고, 값을 정리하는 별도 작업에서 `tokens.css`에 추가한다.
- 안내 상자도 지금은 공통 규칙이 없다. 이동할 때는 각 화면 파일에 두고, 통합할 때 공통 부분을 `base.css`로 옮긴다.

460px 이하 규칙 묶음에는 예약 봇 창과 상단 버튼 규칙이 함께 있어 두 파일에 나눠 적었다.

### 옮기는 순서

1. `styles.css`를 5개 파일로 나누고 `index.html`의 `<link>`를 바꾼다. 규칙 내용은 바꾸지 않고, 한 파일 안의 상대 순서도 원본대로 유지한다. 계산된 스타일을 비교한다.
2. 모든 파일에 `@layer`를 한 커밋으로 적용하고 같은 비교를 반복한다.
3. 안내 상자 통합, 대비, 값 편차 수정은 화면이 바뀌므로 별도 작업으로 한다. 목업 승인을 먼저 받는다.

레이어 순서는 가장 먼저 읽는 `tokens.css` 첫 줄에 적는다. 각 파일의 규칙은 자기 이름의 레이어로 감싼다.

```css
@layer tokens, base, board, drawer, dialogs;
```

### 주의할 점

- **선언 순서**: `.btn`과 `.btn-sm`·`.btn-ack`, `.select-input`과 `.select-sm`은 우선순위가 같아 뒤에 적은 규칙이 이긴다. `board.css`를 `base.css`보다 먼저 읽게 한 시험에서는 카드 버튼의 색과 크기가 바뀌었다.
- **레이어는 한꺼번에 적용**: 레이어 밖의 규칙은 레이어 안의 규칙보다 항상 우선한다. `board.css`에만 적용한 시험에서는 언어 선택 상자의 배경, 여백, 글자 크기가 바뀌었다.
- **레이어 적용 뒤의 우선순위**: 뒤 레이어의 단순한 선택자가 앞 레이어의 구체적인 선택자를 이긴다. 비교에서 한 가지가 나왔다. 카드의 하위 세션 목록에서 꺼진 확인 버튼의 커서가 `not-allowed`에서 `pointer`로 바뀌었다. `.family button`이 `.btn:disabled`를 이겼기 때문이며, `board.css`에 `.family .btn:disabled` 한 줄을 추가해 원래대로 두었다. 새 규칙을 쓸 때도 `.btn:disabled`, `.btn:hover`가 화면 규칙에 진다는 점에 주의한다.
- **`.hidden`의 `!important`는 유지**: `base`는 앞 레이어라 `!important`가 없으면 `.drawer`나 `.modal-two-col`의 `display`에 진다. `!important`끼리는 앞 레이어가 이기므로 `base`에 두면 모든 화면 규칙과 인라인 스타일보다 우선한다.
- **인라인 `style`**: HTML 15곳, JS 17곳에 있으며 레이어의 일반 규칙보다 우선한다. `.direct #drawer-approval-detail`의 `!important`는 인라인 값을 덮으려고 필요하다. 이동할 때 둘 다 그대로 둔다.
- **미사용 클래스**: 클래스 264개 중 `.card-summary`와 `.topbar-actions`는 사용처가 없다. 이동과 섞지 말고 따로 지운다. `badge-`, `dot-`, `is-`로 시작하는 이름은 JS가 조합하므로 단순 검색으로 판단하지 않는다.
- **비슷한 안내 상자**: `.approval-banner`, `.source-banner`, `.external-box`, `.request-panel`이 주황색 바탕과 테두리를 조금씩 다른 비율로 쓴다. 위 3단계에서 통합한다.

### 계산된 스타일 비교

Node와 컴퓨터에 설치된 Chrome만 쓴다. 개발 중에만 하는 확인이며 `npm test`에는 넣지 않는다.

1. `tests/helpers/page.mjs`로 화면을 열어 상태별 HTML을 저장한다. 보드 4개 보기, 카드의 모든 상태, 하위 세션 목록, 에이전트와 승인·질문·계획·실행 상태별 상세 창, 새 작업 창, Epic 창, 대화 창, 변경 내역 창, 예약 봇의 각 화면, 토스트를 포함한다.
2. Node로 임시 서버를 열고, 임시 프로필을 쓰는 Chrome을 화면 없이(`--headless=new`) 실행한다.
3. 같은 HTML을 iframe 두 개에 넣고 한쪽에는 이전 CSS, 다른 쪽에는 새 CSS를 넣는다. iframe 폭은 1280, 900, 600, 390px로 바꾼다. 반응형 기준인 960px와 640px의 양쪽을 확인하기 위해서다.
4. 모든 요소와 `::before`, `::after`의 `getComputedStyle` 값을 전부 비교한다. 라이트와 다크를 모두 확인하고, 강조색 5개는 보드에서 확인한다. 비교 전에 애니메이션을 취소한다.
5. `:hover`, `:focus`, `:focus-visible`, `:disabled`는 비교할 때만 양쪽 CSS에서 같은 임시 클래스로 바꿔 모든 요소에 하나씩, 그리고 한꺼번에 적용한다. `:checked`와 `[open]`은 실제 상태로 만들고, 대화상자는 `showModal()`로 열어 `::backdrop`도 비교한다.
6. 같은 CSS끼리는 차이가 0건이고, 파일 순서를 일부러 바꾸면 차이가 나오는지 먼저 확인한다.

PR #28까지 병합된 `b856ef7`의 CSS와 비교한 결과다. 잠금 안내의 세 상태(첫 안내, 확인 중, 아직 잠김)를 포함한다. 화면 상태 50개를 폭, 테마, 강조색, 입력 상태로 나눠 508가지로 열고, 요소를 누적 121,904회 비교했다. Chrome 8개로 나눠 약 1분 걸렸다. 일부러 잘못 적용한 세 가지는 넓은 화면의 어두운 테마에서만 확인했다.

| 비교 대상 | 차이 |
|---|---|
| 같은 CSS | 0건 |
| 5개 파일로 분리 | 0건 |
| 5개 파일 + `@layer` | 0건 (위의 커서 한 줄을 넣기 전에는 11건) |
| `board.css`에만 `@layer` (일부러 잘못 적용) | 18,293건 |
| `board.css`를 `base.css`보다 먼저 읽음 (일부러 잘못 적용) | 14,534건 |
| 레이어 순서에서 `board`를 `base` 앞에 둠 (일부러 잘못 적용) | 18,293건 |

이 방법은 스크롤 막대, 실제 화면 그림, Safari와 Firefox의 차이를 확인하지 못한다. 그래서 예시 데이터로 실제 서버를 띄우고 이동 전후 화면 16개를 1280px와 390px, 라이트와 다크에서 찍어 비교했다. 64장이 모두 픽셀까지 같았다.

### 서버와 브라우저

`src/server.mjs`는 수정할 필요가 없다. 하위 폴더의 `.css`를 `text/css`로 제공한다. `<link>` 5개는 모두 받은 뒤 화면을 그리므로 스타일이 늦게 적용되지 않는다. 파일 하나가 빠져도 화면은 열리므로, 이동한 뒤 5개 파일이 모두 200으로 응답하는지 확인한다.

`@layer`가 새로 요구하는 브라우저 버전은 없다. 이미 쓰고 있는 `color-mix()`가 더 최신 버전을 요구한다.

### 되돌리는 방법

파일 분리와 레이어 적용을 각각 한 커밋으로 둔다. 레이어에 문제가 있으면 그 커밋만 `git revert`하고, 분리까지 되돌리려면 레이어 커밋을 먼저 되돌린다. `styles.css` 삭제와 `<link>` 변경은 분리 커밋에 함께 넣어 한 번에 돌아오게 한다. 저장 데이터는 바뀌지 않는다.

## 6. 테스트

`tests/frontend.test.mjs`가 실제 `index.html`과 그 안의 script, 모듈을 불러와 사용자처럼 누르고 입력한 뒤 화면 내용과 서버 요청을 확인한다. `tests/helpers/page.mjs`가 이를 위한 작은 DOM 대역이다. `npm test`에 포함된다.

### 방법 비교

| 방법 | 장점 | 한계 |
|---|---|---|
| 함수만 떼어 검사 | 가장 간단함 | 파일을 옮기면 테스트도 바뀜. 화면과 이벤트를 확인하지 못함 |
| `node:vm` + 작은 DOM 대역 (선택) | 패키지 없이 `npm test`에서 바로 실행. 시간과 응답 순서를 정확히 조절함 | 배치, CSS, 실제 키 입력을 확인하지 못함. 대역에 없는 DOM 기능을 쓰면 추가해야 함 |
| 설치된 Chrome을 직접 조종 | 실제와 가장 가까움 | 브라우저가 없는 컴퓨터에서 실행할 수 없음. 느리고 연결 코드를 직접 만들어야 함 |
| jsdom, Playwright | 기능이 많음 | npm 패키지 금지 원칙에 맞지 않음 |

`node:vm`에서 ES 모듈을 실행하려면 별도 Node 옵션이 필요하다. 그래서 모듈로 된 앱은 임시 폴더에 복사해 일반 `import`로 불러온다. 일반 script, 모듈, 예약 봇처럼 둘을 함께 쓰는 화면을 같은 테스트로 검사하므로 분리할 때 테스트를 고칠 필요가 없다. 이 방식에서 앱 코드는 브라우저 기능을 `window.이름` 또는 `이름`으로 써야 하며 `globalThis.이름`은 지원하지 않는다.

다른 앱 복사본을 검사하려면 다음처럼 실행한다.

```bash
AGENTCLEF_PUBLIC_DIR=/path/to/public node --test tests/frontend.test.mjs
```

`/api/models` 응답은 `tests/frontend.test.mjs` 위쪽의 `models`에 있다. 응답 형식이 바뀌면 함께 맞춘다.

SSE 처리 코드는 화면을 그리다 난 오류도 숨긴다. 갱신 뒤 화면이 바뀌지 않아 테스트가 실패하면 DOM 대역에 없는 기능을 썼는지 먼저 확인한다.

### 모델 선택 테스트

모델 목록 작업(PR #5)에서 `tests/frontend.test.mjs`에 추가했다.

1. 고른 추론 단계를 새 모델이 지원하지 않으면 기본값으로 바뀌고 안내가 나온다. 지원하면 유지된다.
2. 직접 입력에 목록의 모델 ID를 넣어도 1번과 같다.
3. 이전 실행의 모델이 목록에 없으면 직접 입력 칸에 남고 안내가 나온다. 별칭의 전체 ID이면 안내하지 않는다.
4. 목록이 늦게 와도 입력 중인 모델 ID와 고른 모델·추론 단계가 유지된다.
5. Codex 응답이 늦게 와도 Claude로 바꾼 화면을 덮지 않는다.
6. 조회에 실패하면 이전 목록이나 기본 선택지를 보여주고 다시 시도할 수 있다.
7. 언어를 바꾸면 안내가 번역되고, 추론 단계를 다시 고르면 안내가 사라진다.
8. 추론 단계가 없는 모델이면 추론 선택이 잠긴다.
9. 다른 곳에서 실행 중인 세션에 확인을 거쳐 보내도 고른 모델과 추론 단계가 그대로 전송된다.

### 수동 확인 목록

자동 테스트가 확인하지 못하는 동작이다.

- [ ] 넓은 화면과 390px에서 배치, 밝은 테마와 어두운 테마
- [ ] 상세 창을 여닫는 움직임, 갱신 중 보드와 상세 창의 스크롤 위치
- [ ] 한글 조합 중에 갱신이 와도 글자가 깨지지 않음, 조합 중 ⌘+Enter
- [ ] 이미지 붙여넣기와 끌어다 놓기, 첨부 취소, 4장 제한
- [ ] Tab 키 이동, 창을 열었을 때 입력 위치
- [ ] 알림 테스트, 폴더·터미널 열기, 세션 이어하기, 경로 복사
- [ ] Worktree 정리와 강제 정리 확인 창, Epic 삭제 확인 창
- [ ] 글로벌 규칙 자동 등록과 배너 닫기, CPU·RAM 표시
- [ ] 예약 봇: 목록과 기록, 새 예약·수정·복제, 실행 중지, Task 열기, 언어 변경
- [ ] 서버를 껐다 켰을 때 다시 연결됨
- [ ] Safari와 Firefox에서 첫 화면이 열림

## 7. 분리와 별개로 고칠 문제

기준 커밋에서 확인한 문제다. 테스트에서 정답으로 고정하지 않았다. 옮기는 커밋에 섞지 말고 따로 고친다. 모두 재현했다. 단, 4번에서 카드가 아닌 저장 동작은 코드로만 확인했다.

0.8.1에서 1, 2, 3, 5, 7, 8, 9번을, 0.8.2에서 4, 6, 10, 11번을 고쳤다. 실행 로그와 카드에 표시되는 서버의 진행 문구는 아직 한국어로만 나온다.

1. **메모가 사라짐**: 한 작업의 메모를 쓰고 0.5초 안에 다른 작업의 메모를 쓰면 앞 메모가 저장되지 않는다. 저장 타이머를 모든 작업이 함께 쓴다.
2. **다른 작업의 초안이 지워짐**: 후속 지시를 보내는 동안 다른 작업을 열고 글을 쓰면, 전송이 끝날 때 그 글이 지워진다.
3. **이미지가 다른 작업에 붙음**: 업로드 중에 다른 작업을 열면 그 작업에 첨부된다.
4. **실패해도 안내가 없음**: 카드의 확인·대기 요청이 실패하면 안내 없이 버튼이 꺼진 채 남는다. 제목, Epic, 상태, 메모, 보관 저장도 오류를 처리하지 않는다.
5. **첫 조회가 실패하면 다시 시도하지 않음**: 새로고침할 때까지 연결 실패 화면에 머문다.
6. **시작된 작업을 실패로 안내함**: 새 작업이 시작된 뒤 상태 조회만 실패해도 "Task 시작 실패"가 나온다. 이를 보고 다시 시작하면 작업이 중복된다.
7. **전송 버튼이 다시 켜짐**: 전송 중에 갱신이 오면 버튼이 켜져 같은 지시를 다시 요청할 수 있다. 서버는 실행 중인 세션의 요청을 거절한다.
8. **임시 ID 전환 뒤 정보가 남음**: 상세 창의 브랜치와 작업 폴더가 이전 값으로 남는다. 전환 직전에 쓴 메모는 임시 ID로 저장된다.
9. **갱신 오류를 숨김**: SSE 처리의 `catch`가 데이터 해석 오류뿐 아니라 화면 렌더링 오류도 무시한다.
10. **번역 누락**: 상세 창의 "전송", "미분류", 실행 상태와 대부분의 알림이 영어·일본어에서도 한국어로 나온다. `i18n.js`에는 쓰이지 않는 번역 키가 20개 넘게 있다. 상세 창을 연 채 언어를 바꾸면 이어하기 버튼도 이전 언어로 남는다.
11. **보관함의 필터 표시**: 상태 필터를 켠 채 보관함을 열면 필터가 적용된 것처럼 표시되지만 실제로는 적용되지 않는다.
