# 라이브 데모 배포

Vercel의 `codingclef/agent-clef` Git 연동에서 PR 브랜치는 Preview로,
`main`에 병합된 커밋은 Production으로 자동 배포한다.
로컬 작업 폴더에서 별도로 운영 배포할 필요가 없다.

## 배포 범위

- `vercel.json`은 프레임워크 자동 감지를 끄고 `node scripts/build-demo.mjs`로 만든
  `.vercel-static/`만 게시한다. 브라우저용 `public/app.js`를 서버 함수로 설정하지 않는다.
- `/`는 `demo/landing.html`, `/demo`와 `/demo/`는 같은 커밋의 `public/index.html`을 사용한다.
  배포 복사본에서만 앱 진입점 앞에 가상 API와 배너를 넣는다.
- 가상 API는 브라우저 메모리에서만 동작한다. 새로고침이나 초기화로 예시 데이터가 복원된다.
  폴더 선택은 예시 경로를 반환하고 예약은 편집과 수동 실행 이력만 시뮬레이션한다.
  실제 파일 접근, CLI 호출, 백그라운드 예약 실행, 알림 전송은 하지 않는다.
- 로컬 앱은 기존대로 `npm start`로 실행한다. 데모 준비 단계가 필요 없다.

## 변경 및 장애 점검

1. 화면이 새 API나 정적 파일 형식을 사용하면 `demo/demo-mock.js`의 응답과 배포 파일 목록을 확인한다.
   새 동작은 `tests/demo.test.mjs`에 추가하고 `npm test`를 실행한다.
2. PR의 Vercel Preview에서 소개 페이지 → 라이브 데모 → 카드 상세 → 대화와 Git 변경을 확인한다.
   개발자 도구에서 실제 `/api/` 요청이 외부로 나가지 않는지 확인한다.
3. 병합 후 Vercel Production 커밋과 GitHub main을 대조하고
   [소개 페이지](https://agent-clef.vercel.app/)와 [데모](https://agent-clef.vercel.app/demo)를 연다.
   HTTP 200과 예시 카드 표시를 모두 확인한다.
4. 장애 시 빌드 로그의 실행 명령과 출력 폴더, 라우팅, 브라우저 오류를 확인한다.
   필요하면 마지막으로 동작을 확인한 배포로 임시 복구하고 수정 PR을 올린다.
   롤백 후에는 자동 도메인 할당이 다시 활성화됐는지 확인한다.
