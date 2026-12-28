# 결정 기록

## 2026-12-28 · GitHub 수동 승인 절차 제거 · AgentClef

- 보호 파일이 바뀔 때마다 GitHub Actions에서 소유자가 직접 승인하던 `Principles approval` 검사와 `principles-owner` 환경을 없앤다.
- 이유: 새 커밋마다 승인을 반복해야 해서 손이 너무 많이 간다. 보호 파일만 남기는 범위 축소안 대신 완전 제거를 선택했다.
- PR #11에서 도입한 내용 중 수동 승인 검사만 대체한다. 여덟 가지 원칙, 소유자의 사전 승인 규칙, PR을 통한 main 반영, 필수 검사 `AgentClef tests`는 유지한다.
