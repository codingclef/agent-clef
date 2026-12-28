// Release notes shown from the version next to the product name, newest first.
// The first entry is the current version and must match "version" in package.json.
// type: add | improve | fix. Every note needs ko, ja and en.
window.AGENTCLEF_CHANGELOG = [
  {
    version: '0.4.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '화면 상단에 버전을 표시하고, 상세에서 변경 내역 확인',
        ja: '画面上部にバージョンを表示し、詳細から変更履歴を確認',
        en: 'Show the version at the top, with release notes under Details',
      },
    ],
  },
  {
    version: '0.3.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '설치된 Codex·Claude에서 쓸 수 있는 모델과 추론 단계를 목록으로 표시',
        ja: 'インストール済みのCodex・Claudeで使えるモデルと推論レベルを一覧表示',
        en: 'List the models and reasoning levels available in the installed Codex and Claude',
      },
      {
        type: 'improve',
        ko: '세션 상태를 실제 작업 신호로 판단하고 Claude 토큰 합계 표시',
        ja: 'セッションの状態を実際の作業シグナルで判定し、Claudeのトークン合計を表示',
        en: 'Base session status on real activity signals and show total Claude tokens',
      },
      {
        type: 'fix',
        ko: '저장 파일이 손상돼도 백업에서 복구',
        ja: '保存ファイルが破損してもバックアップから復元',
        en: 'Recover from the backup when the saved data file is damaged',
      },
    ],
  },
  {
    version: '0.2.0',
    date: '2026-12-27',
    changes: [
      {
        type: 'add',
        ko: 'AgentClef에서 시작한 Claude·Codex 세션을 이어서 사용하고 승인 요청에 응답',
        ja: 'AgentClefで開始したClaude・Codexセッションを継続し、承認リクエストに応答',
        en: 'Continue Claude and Codex sessions started in AgentClef and answer approval requests',
      },
      {
        type: 'add',
        ko: '내 차례 카드에 대기 버튼 추가',
        ja: '「自分の番」カードに待機ボタンを追加',
        en: 'Add a Waiting button to Your Turn cards',
      },
      {
        type: 'fix',
        ko: '하위 에이전트를 기다리는 세션을 진행 중으로 유지',
        ja: 'サブエージェントを待つセッションを進行中のまま維持',
        en: 'Keep sessions waiting on subagents in Running',
      },
    ],
  },
  {
    version: '0.1.0',
    date: '2026-12-25',
    changes: [
      {
        type: 'add',
        ko: 'Codex·Claude·Gemini 세션을 한 화면에서 보는 대시보드 첫 버전',
        ja: 'Codex・Claude・Geminiのセッションを1画面で見られるダッシュボードの初版',
        en: 'First version of the dashboard for Codex, Claude and Gemini sessions on one screen',
      },
    ],
  },
];
