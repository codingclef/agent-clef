// Release notes shown from the version next to the product name, newest first.
// The first entry is the current version and must match "version" in package.json.
// type: add | improve | fix. Every note needs ko, ja and en.
window.AGENTCLEF_CHANGELOG = [
  {
    version: '0.20.0',
    date: '2027-01-02',
    changes: [
      {
        type: 'improve',
        ko: 'Claude나 Codex를 업데이트해도 예약 실행이 버전 번호 때문에 막히지 않음. Codex는 새 버전마다 쓰기 차단이 작동하는지 자동으로 검사함',
        ja: 'ClaudeやCodexを更新しても、予約実行がバージョン番号を理由に止まらないように変更。Codexは新しいバージョンごとに書き込み制限が機能するかを自動で検査します',
        en: 'Updating Claude or Codex no longer blocks scheduled runs because of the version number. Each new Codex version is tested automatically to see that it refuses writes',
      },
      {
        type: 'add',
        ko: 'Codex의 쓰기 차단을 확인하지 못했고 ‘항상 허용’ 규칙이 있으면 예약 화면과 실행 기록에 경고 표시',
        ja: 'Codexの書き込み制限を確認できず「常に許可」ルールがある場合、予約画面と実行履歴に警告を表示',
        en: 'The schedule screens and history show a warning when write protection could not be confirmed for Codex and “always allow” rules exist',
      },
    ],
  },
  {
    version: '0.19.0',
    date: '2027-01-02',
    changes: [
      {
        type: 'add',
        ko: '상세 화면의 ‘현재 요약’ 위에 진행 단계 목록 표시. 끝난 단계, 지금 단계, 남은 단계를 확인할 수 있음 (단계를 기록하는 에이전트의 작업)',
        ja: '詳細画面の「現在の要約」の上に進行ステップの一覧を表示。完了、進行中、残りのステップを確認できます（エージェントがステップを記録している作業）',
        en: 'The details now list the steps above Current Summary: what is done, what is in progress and what is left (for tasks whose agent records its steps)',
      },
      {
        type: 'add',
        ko: '클로드 데스크톱 앱에서 진행한 작업의 단계 표시',
        ja: 'Claudeデスクトップアプリで進めた作業のステップを表示',
        en: 'Tasks from the Claude desktop app now show their steps',
      },
      {
        type: 'improve',
        ko: '카드의 단계 표시를 ‘2/4 단계’에서 ‘2/4 완료’로 바꿔 끝난 단계 수임을 분명하게 함',
        ja: 'カードのステップ表示を「2/4 ステップ」から「2/4 完了」に変え、完了した数であることを明確に',
        en: 'The count on a card now reads “2/4 done” instead of “2/4 steps”, so it is clear what it counts',
      },
    ],
  },
  {
    version: '0.18.7',
    date: '2027-01-01',
    changes: [
      {
        type: 'fix',
        ko: '같은 글을 두 탭에서 열고 한쪽에서 모델이나 권한을 바꾸면, 다른 쪽에서 고른 더 엄격한 권한이 덮이던 문제 수정. 이제 마지막에 고른 값이 두 탭에 적용됨 (코덱스·클로드)',
        ja: '同じ文章を2つのタブで開いて片方でモデルや権限を変えると、もう片方で選んだより厳しい権限が上書きされる問題を修正。最後に選んだ内容が両方のタブに反映されます（Codex・Claude）',
        en: 'With the same message open in two tabs, changing the model or permission in one no longer overwrites a stricter permission picked in the other. Your last choice now applies in both tabs (Codex and Claude)',
      },
      {
        type: 'fix',
        ko: '전송 결과를 받지 못해 이미지를 더하며 여러 번 보낸 뒤, 이미 보낸 이미지가 입력창에 남던 문제 수정 (코덱스·클로드)',
        ja: '送信結果を受け取れず、画像を追加しながら何度か送信したあと、送信済みの画像が入力欄に残る問題を修正（Codex・Claude）',
        en: 'Images that were already sent no longer stay in the box after you add images and send several times because the result never came back (Codex and Claude)',
      },
      {
        type: 'fix',
        ko: '일부 Codex 세션의 대화 내용을 읽지 못하던 문제 수정',
        ja: '一部のCodexセッションの会話内容を読み込めない問題を修正',
        en: 'The conversation of some Codex sessions can be read again',
      },
    ],
  },
  {
    version: '0.18.6',
    date: '2027-01-01',
    changes: [
      {
        type: 'fix',
        ko: '같은 글을 두 탭에서 열어 보내면 지시가 두 번 전달될 수 있던 문제 수정. 같은 내용을 새로 써서 다시 보내는 것은 전처럼 가능함 (코덱스·클로드·안티그래비티 CLI)',
        ja: '同じ文章を2つのタブで開いて送信すると、指示が二重に届くことがある問題を修正。同じ内容を新しく書いて送り直すことは、これまでどおりできます（Codex・Claude・Antigravity CLI）',
        en: 'A message open in two tabs no longer reaches the session twice when you send it from both. You can still write the same message again and send it (Codex, Claude and Antigravity CLI)',
      },
    ],
  },
  {
    version: '0.18.5',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: '세션에 쓰던 글이 새로고침하면 사라지던 문제 수정. 쓰던 글은 이 브라우저에 남고 카드에 ‘쓰던 글’로 표시되며, 세션에 보낼 수 없게 되면 대기 메시지와 함께 복사하거나 삭제할 수 있음. 한 세션에 쓰던 글이 여러 개면 ‘다른 글 보기’로 넘겨 볼 수 있음 (코덱스·클로드·안티그래비티 CLI)',
        ja: 'セッションに書きかけの文章が再読み込みで消える問題を修正。文章はこのブラウザに残り、カードに「下書き」と表示されます。セッションに送れなくなると、待機メッセージと一緒にコピーまたは削除できます。1つのセッションに書きかけの文章が複数あるときは「別の文章を表示」で切り替えられます（Codex・Claude・Antigravity CLI）',
        en: 'What you were writing to a session no longer disappears when you reload. It stays in this browser, and the card is marked “Draft”. Once it can no longer be sent, you can copy or delete it together with the waiting messages. If a session has more than one draft, “Show another” goes through them (Codex, Claude and Antigravity CLI)',
      },
      {
        type: 'fix',
        ko: '대화 기록이 사라졌거나 오래된 세션의 대기 메시지를 볼 수 없던 문제 수정. 직접 보내거나 지울 때까지 카드가 남고, 첨부한 이미지도 볼 수 있음. 자동으로 전송되지 않음 (코덱스·클로드·안티그래비티 CLI)',
        ja: '会話の記録がなくなったセッションや古いセッションの待機メッセージが見られない問題を修正。送信または削除するまでカードが残り、添付した画像も確認できます。自動では送信されません（Codex・Claude・Antigravity CLI）',
        en: 'Waiting messages of a session that is old or has lost its conversation record can be seen again. The card stays until you send or delete them, and shows the attached images too. Nothing is sent by itself (Codex, Claude and Antigravity CLI)',
      },
    ],
  },
  {
    version: '0.18.4',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: '터미널에서 작업 중 끊긴 Antigravity CLI 대화를 다시 연결한 뒤에도 카드가 계속 진행 중으로 남아, 다른 에이전트에게 넘길 수 없던 문제 수정',
        ja: 'ターミナルで作業の途中に切れたAntigravity CLIの会話を再接続しても、カードが進行中のまま残り、別のエージェントに引き継げない問題を修正',
        en: 'An Antigravity CLI conversation that broke off mid-task in a terminal no longer stays in progress after you reconnect it, so you can hand it off to another agent',
      },
    ],
  },
  {
    version: '0.18.3',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: 'Claude 앱에서 보낸 메시지를 고쳐 보내 새 ID로 이어진 대화의 누적 토큰이 실제보다 적게 나오던 문제 수정. 이전 기록의 사용량까지 더하며, 이전 기록을 읽을 수 없으면 -로 표시',
        ja: 'Claudeアプリで送信済みのメッセージを編集して送り直し、新しいIDで続いた会話の累計トークンが実際より少なく表示される問題を修正。以前の記録の使用量も加え、以前の記録を読めないときは「-」と表示します',
        en: 'Total tokens are no longer too low for a conversation that the Claude app continued under a new ID after you edited a sent message; the earlier records now count too, and - is shown when one of them cannot be read',
      },
    ],
  },
  {
    version: '0.18.2',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: '새 작업 창과 Epic 창에서 내용을 입력하거나 바꾼 뒤 창 바깥을 누르면 그 내용이 사라지던 문제 수정. 바꾼 내용이 있으면 창이 닫히지 않음',
        ja: '新しいタスクの画面とEpicの画面で、内容を入力・変更した後に画面の外側を押すとその内容が消える問題を修正。変更した内容があるときは閉じません',
        en: 'Clicking beside the new task window or the Epic window no longer drops what you entered; with changes in it, the window stays open',
      },
      {
        type: 'fix',
        ko: '예약을 만들거나 고치다가 Esc를 누르면 바꾼 내용이 사라지던 문제 수정. 바꾼 내용이 있으면 편집 화면에 그대로 머무름 (코덱스·클로드)',
        ja: '予約の作成中や編集中にEscを押すと変更した内容が消える問題を修正。変更した内容があるときは編集画面に留まります（Codex・Claude）',
        en: 'Pressing Esc while you create or edit a schedule no longer drops your changes; with changes in it, the editor stays open (Codex and Claude)',
      },
    ],
  },
  {
    version: '0.18.1',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: '넘기기 창과 PR 내용을 보내는 창에서 글을 고친 뒤 창 바깥을 누르면 고친 내용이 사라지던 문제 수정. 고친 내용이 있으면 창이 닫히지 않음',
        ja: '引き継ぎの画面とPRの内容を送る画面で、文章を編集した後に画面の外側を押すと編集内容が消える問題を修正。編集した内容があるときは閉じません',
        en: 'Clicking beside the hand-off window or the window that sends pull request items no longer drops what you wrote; with changes in it, the window stays open',
      },
      {
        type: 'fix',
        ko: '전송 대기 메시지를 수정하는 사이 대화 기록이 사라지거나 원본이 삭제되면 고친 글이 보이지 않게 되던 문제 수정. 고친 글은 대기 목록의 제자리로 돌아가 복사하거나 삭제할 수 있고, 자동으로 전송되지 않음 (코덱스·클로드·안티그래비티 CLI)',
        ja: '待機メッセージの編集中に会話の記録がなくなったり元のセッションが削除されたりすると、編集した文章が見えなくなる問題を修正。文章は待機リストの元の位置に戻り、コピーまたは削除できます。自動では送信されません（Codex・Claude・Antigravity CLI）',
        en: 'A waiting message you are editing no longer goes out of sight when its conversation record is gone or its original is deleted. It returns to its place in the waiting list with your changes, to be copied or deleted, and is never sent by itself (Codex, Claude and Antigravity CLI)',
      },
    ],
  },
  {
    version: '0.18.0',
    date: '2026-12-31',
    changes: [
      {
        type: 'add',
        ko: 'PR 탭에서 새 리뷰 코멘트·충돌·CI 실패를 한 메시지로 묶어 그 브랜치의 세션이나 새 세션에 보내는 기능 추가. 보낼 내용을 먼저 확인하고 고칠 수 있으며, 실행 중인 세션에는 끝난 뒤 한 번 전송 (코덱스·클로드·안티그래비티 CLI)',
        ja: 'PRタブから、新しいレビューコメント・競合・CI失敗を1つのメッセージにまとめ、そのブランチのセッションまたは新しいセッションに送る機能を追加。送る内容は事前に確認・編集でき、実行中のセッションには終わった後に1回だけ送信（Codex・Claude・Antigravity CLI）',
        en: 'The PR tab can now send new review comments, conflicts and failed checks as one message to the session on that branch or to a new one. You check and edit the message first, and a busy session gets it once, after its run (Codex, Claude and Antigravity CLI)',
      },
      {
        type: 'add',
        ko: 'PR 내용을 보낼 때 맡길 범위 선택 추가. 기본은 수정과 보고까지이며, 고르면 세션이 커밋·푸시하고 내 GitHub 계정으로 코멘트에 답장까지 등록',
        ja: 'PRの内容を送るとき、任せる範囲を選べるように。既定は修正と報告までで、選ぶとセッションがコミット・プッシュし、自分のGitHubアカウントでコメントへの返信まで投稿',
        en: 'Choose how far a session goes with what you send from a pull request: it fixes and reports by default, or also commits, pushes and replies to the comments with your GitHub account',
      },
    ],
  },
  {
    version: '0.17.2',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: 'AgentClef에서 끝난 작업을 터미널이나 앱에서 이어 가도 ‘다른 곳에서 실행 중’으로 늦게 바뀌어, 그 사이 후속 지시가 확인 없이 전송될 수 있던 문제 수정. 코덱스와 클로드에서 바로 알아채려면 README의 훅 설정에 UserPromptSubmit을 추가해야 함',
        ja: 'AgentClefで終わったタスクをターミナルやアプリで続けても「別の場所で実行中」への切り替わりが遅れ、その間に追加の指示が確認なしで送信されることがある問題を修正。CodexとClaudeですぐに検知するには、READMEのフック設定にUserPromptSubmitを追加してください',
        en: 'A finished task that goes on in a terminal or an app is now recognized sooner as running elsewhere, so a follow-up is no longer sent without asking in the meantime. For Codex and Claude to be recognized at once, add UserPromptSubmit to your hooks as shown in the README',
      },
      {
        type: 'fix',
        ko: '터미널에서 이어 간 안티그래비티 CLI 작업에 후속 지시가 확인 없이 전송되던 문제 수정',
        ja: 'ターミナルで続けているAntigravity CLIのタスクに、追加の指示が確認なしで送信される問題を修正',
        en: 'A follow-up to an Antigravity CLI task that goes on in a terminal is no longer sent without asking',
      },
    ],
  },
  {
    version: '0.17.1',
    date: '2026-12-31',
    changes: [
      {
        type: 'improve',
        ko: '권한이 달라 ‘지금 전달’을 쓸 수 없는 대기 메시지에 고른 권한과 이유를 바로 표시. 마우스를 올리지 않아도 확인 가능 (코덱스·클로드)',
        ja: '権限が異なるため「今すぐ渡す」を使えない待機メッセージに、選んだ権限と理由をそのまま表示。マウスを重ねなくても確認できます（Codex・Claude）',
        en: 'A waiting message that cannot be delivered now because its permission differs shows that permission and the reason, without hovering (Codex and Claude)',
      },
      {
        type: 'fix',
        ko: '대화 기록이 없어 재개할 수 없는 카드와 ‘원본 삭제됨’ 카드에 전송 대기 메시지가 보이지 않던 문제 수정. 내용을 확인해 복사하거나 삭제할 수 있음 (코덱스·클로드·안티그래비티)',
        ja: '会話の記録がなく再開できないカードと、元のセッションが削除されたカードに、待機メッセージが表示されない問題を修正。内容を確認し、コピーまたは削除できます（Codex・Claude・Antigravity）',
        en: 'Cards that cannot resume because the conversation record is gone, and cards whose original was deleted, now show their waiting messages; they can be read, copied and deleted (Codex, Claude and Antigravity)',
      },
      {
        type: 'fix',
        ko: '대기 메시지의 ‘삭제’를 두 번 연달아 누르면 옆 메시지까지 지워지던 문제 수정 (코덱스·클로드·안티그래비티)',
        ja: '待機メッセージの「削除」を続けて2回押すと、隣のメッセージまで削除される問題を修正（Codex・Claude・Antigravity）',
        en: 'Double-clicking “Delete” on a waiting message no longer deletes its neighbour too (Codex, Claude and Antigravity)',
      },
    ],
  },
  {
    version: '0.17.0',
    date: '2026-12-31',
    changes: [
      {
        type: 'add',
        ko: '전송 대기 메시지를 작업을 멈추지 않고 실행 중인 작업에 바로 넣는 ‘지금 전달’ 추가 (코덱스·클로드·안티그래비티)',
        ja: '待機中のメッセージを、作業を止めずに実行中の作業へ渡せる「今すぐ渡す」を追加（Codex・Claude・Antigravity）',
        en: 'Added “Deliver now”, which hands a waiting message to the run in progress without stopping it (Codex, Claude and Antigravity)',
      },
    ],
  },
  {
    version: '0.16.0',
    date: '2026-12-31',
    changes: [
      {
        type: 'add',
        ko: 'PR 탭 추가: 내가 작성한 열린 PR을 대응 필요·머지 가능·리뷰 대기로 모아 보고, 머지 가능·새 리뷰 코멘트·충돌·CI 실패를 macOS 알림으로 받음. gh 로그인이 필요하며 직접 켜야 동작하고 읽기만 함',
        ja: 'PRタブを追加: 自分が作成したオープンなPRを「対応が必要・マージ可能・レビュー待ち」にまとめ、マージ可能・新しいレビューコメント・競合・CI失敗をmacOS通知で受け取れます。ghのログインが必要で、オンにしたときだけ動作し、読み取りのみです',
        en: 'New PR tab: your open pull requests grouped by what needs you, what is ready to merge and what waits for review, with macOS notifications for ready to merge, new review comments, conflicts and failed CI. Needs a gh login, is off until you turn it on, and only reads',
      },
    ],
  },
  {
    version: '0.15.9',
    date: '2026-12-31',
    changes: [
      {
        type: 'fix',
        ko: '작업 상세 창에서 긴 작업 폴더 경로가 잘리던 문제 수정. 칸을 가로 전체로 넓혀 끝까지 표시',
        ja: 'タスク詳細で長い作業フォルダのパスが途切れる問題を修正。欄を横幅いっぱいに広げ、最後まで表示します',
        en: 'A long working folder path is no longer cut off in the task details; it now uses the full width and shows in full',
      },
    ],
  },
  {
    version: '0.15.8',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: '컴퓨터가 바쁠 때 코덱스와 안티그래비티가 오류나 미지원으로 표시되거나 클로드의 승인 대기를 놓치던 문제 수정',
        ja: 'Macの負荷が高いとき、CodexやAntigravityがエラーや未対応と表示されたり、Claudeの承認待ちを見落としたりする問題を修正',
        en: 'On a busy Mac, Codex and Antigravity no longer show as failed or unsupported, and Claude sessions waiting for approval are no longer missed',
      },
      {
        type: 'fix',
        ko: '컴퓨터가 바쁠 때 기록 수집이 겹쳐 쌓여 더 느려지던 문제와, 응답하지 않는 클로드 때문에 모든 갱신이 멈추던 문제 수정',
        ja: 'Macの負荷が高いときに記録の収集が重なってさらに遅くなる問題と、応答しないClaudeのためにすべての更新が止まる問題を修正',
        en: 'Collecting records no longer piles up and slows a busy Mac further, and a Claude CLI that hangs no longer stops all updates',
      },
    ],
  },
  {
    version: '0.15.7',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: 'Claude 앱에서 메시지를 고쳐 다시 보내면 같은 대화가 카드 두 개로 나뉘던 문제 수정. 메모와 이전 대화도 한 카드에 이어짐',
        ja: 'Claudeアプリでメッセージを編集して送り直すと、同じ会話が2枚のカードに分かれる問題を修正。メモと以前の会話も1枚のカードに引き継がれます',
        en: 'A conversation no longer splits into two cards when you edit and resend a message in the Claude app; your note and the earlier messages stay on one card',
      },
      {
        type: 'fix',
        ko: '다른 에이전트에게 넘길 때 고쳐 보내기 전의 메시지와 그 답이 들어가지 않도록 수정',
        ja: '他のエージェントに引き継ぐとき、編集前のメッセージとその回答が含まれないように修正',
        en: 'Handing a task to another agent no longer includes the version of a message that you edited and resent',
      },
    ],
  },
  {
    version: '0.15.6',
    date: '2026-12-30',
    changes: [
      {
        type: 'improve',
        ko: '승인 요청을 거절해 끝난 코덱스 작업의 안내가 AgentClef를 다시 켜도 남도록 개선',
        ja: '承認を拒否して終わったCodexのタスクの案内が、AgentClefを再起動しても残るように改善',
        en: 'A Codex task that ended because you declined its request still says so after AgentClef restarts',
      },
    ],
  },
  {
    version: '0.15.5',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: '최신 코덱스가 명령 실행 승인을 요청하면 승인 창 없이 오류로 끝나던 문제 수정',
        ja: '最新のCodexがコマンドの実行承認を求めると、承認画面が出ずにエラーで終わる問題を修正',
        en: 'Command approval requests from the latest Codex now appear for you to answer instead of ending the run with an error',
      },
      {
        type: 'improve',
        ko: '승인 요청을 거절해 끝난 코덱스 작업을 안티그래비티처럼 ‘내 차례’에 남기고 거절했다고 표시',
        ja: '承認を拒否して終わったCodexのタスクを、Antigravityと同じく「自分の番」に残し、拒否したことを表示',
        en: 'A Codex task that ended because you declined its request stays in your turn and says so, as Antigravity tasks do',
      },
    ],
  },
  {
    version: '0.15.4',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: '코덱스 앱에서 보관한 세션을 여기서 복원하면 답을 기다리는 질문이 있어도 ‘완료’로 나오던 문제 수정',
        ja: 'Codexアプリでアーカイブしたセッションをここで復元すると、回答待ちの質問があっても完了と表示される問題を修正',
        en: 'A session archived in the Codex app no longer shows as done when you restore it here while a question is still open',
      },
      {
        type: 'fix',
        ko: '코덱스 앱에서 보관을 해제하면 지난 질문에 ‘내 차례’ 알림이 울리고, 이미 확인한 결과가 다시 나타나던 문제 수정',
        ja: 'Codexアプリでアーカイブを解除すると、以前の質問で通知が届き、確認済みの結果が再び表示される問題を修正',
        en: 'Unarchiving a session in the Codex app no longer notifies you about an old question or brings back results you had confirmed',
      },
    ],
  },
  {
    version: '0.15.3',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: '코덱스와 클로드에서 열기만 하고 쓰지 않은 사이드 채팅이 하위 세션으로 나오고, 복사된 질문이 ‘결정 필요’로 표시되던 문제 수정',
        ja: 'CodexとClaudeで、開いただけのサイドチャットが子セッションとして表示され、コピーされた質問が判断待ちになる問題を修正',
        en: 'Codex and Claude side chats that were only opened no longer appear as subsessions, nor do the questions copied into them ask for a decision',
      },
      {
        type: 'improve',
        ko: '대화한 사이드 채팅은 코덱스·클로드·안티그래비티 모두 원래 세션의 카드 아래에 표시',
        ja: '会話したサイドチャットは、Codex・Claude・Antigravityのいずれも元のセッションのカードの下に表示',
        en: 'Side chats you used appear under the card of their original session, for Codex, Claude and Antigravity',
      },
      {
        type: 'improve',
        ko: '클로드와 안티그래비티 앱에서 보관하거나 보관을 해제한 세션을 여기에도 반영. 보관 정보를 읽지 못하면 안내',
        ja: 'ClaudeとAntigravityのアプリでアーカイブまたは解除したセッションを、ここにも反映。アーカイブ情報を読み取れないときは通知',
        en: 'Sessions you archive or unarchive in the Claude and Antigravity apps follow here. A notice tells you when that state cannot be read',
      },
    ],
  },
  {
    version: '0.15.2',
    date: '2026-12-30',
    changes: [
      {
        type: 'fix',
        ko: '옆 카드가 길 때 코덱스·클로드·안티그래비티 카드의 하위 목록이 카드 중간으로 내려가던 문제 수정',
        ja: '隣のカードが長いと、Codex・Claude・Antigravity のカードの子一覧がカードの中ほどに下がる問題を修正',
        en: 'The sub-list of a Codex, Claude or Antigravity card no longer drifts to the middle when the card beside it is taller',
      },
    ],
  },
  {
    version: '0.15.1',
    date: '2026-12-30',
    changes: [
      {
        type: 'improve',
        ko: '개발 규칙에 코덱스·클로드·안티그래비티 모두를 확인하고 실제로 검증하는 기준 추가',
        ja: '開発ルールに、Codex・Claude・Antigravity のすべてを確認し、実際に検証する基準を追加',
        en: 'Development rules now require covering Codex, Claude and Antigravity and verifying for real',
      },
    ],
  },
  {
    version: '0.15.0',
    date: '2026-12-30',
    changes: [
      {
        type: 'add',
        ko: 'AgentClef에서 지시한 Codex·Claude·Antigravity CLI 작업이 중단되면 카드에 표시. ‘재개 필요’ 카드에서 ‘재개’를 누르면 같은 대화에서 남은 작업을 이어갑니다.',
        ja: 'AgentClef から指示した Codex・Claude・Antigravity CLI の作業が中断するとカードに表示。「再開が必要」のカードで「再開」を押すと、同じ会話で残りの作業を続けられます。',
        en: 'Cards flag interrupted Codex, Claude and Antigravity CLI tasks you directed through AgentClef. On a “Resume needed” card, select “Resume” to continue in the same conversation.',
      },
      {
        type: 'improve',
        ko: '중복 실행을 막기 위해 명령과 실행 결과를 대조합니다. 배포 등 이미 실행됐을 수 있는 작업의 결과가 불분명하면 ‘결과 확인 필요’로 표시합니다.',
        ja: '重複実行を防ぐため、コマンドと実行結果を照合します。デプロイなど、すでに実行された可能性のある操作の結果が不明な場合は「結果の確認が必要」と表示します。',
        en: 'AgentClef checks commands against their results to prevent duplicate runs. “Check outcome” flags actions such as deployments that may have run without a confirmed result.',
      },
      {
        type: 'improve',
        ko: '갑작스러운 전원 차단에 대비해 작업 중 대화 기록을 주기적으로 디스크에 동기화합니다.',
        ja: '突然の電源断に備え、作業中の会話記録を定期的にディスクに同期します。',
        en: 'AgentClef periodically syncs active conversation logs to disk to reduce data loss during a power outage.',
      },
    ],
  },
  {
    version: '0.14.1',
    date: '2026-12-29',
    changes: [
      {
        type: 'improve',
        ko: '카드에서 하위 세션과 하위 에이전트를 구분해 개수, 종류와 필요한 결정을 표시. 열 수 있는 세션에는 › 표시',
        ja: 'カードで子セッションとサブエージェントを区別し、件数、種類、必要な判断を表示。開けるセッションには › を表示',
        en: 'Cards tell subsessions and subagents apart in their counts, labels and needed decisions. A › marks the sessions you can open',
      },
      {
        type: 'fix',
        ko: '펼친 목록에서 하위 에이전트의 확인 버튼이 일반 글자처럼 보이던 문제 수정',
        ja: '展開した一覧で、サブエージェントの確認ボタンが通常の文字のように見える問題を修正',
        en: 'The acknowledge button of a subagent in the open list looks like a button again',
      },
    ],
  },
  {
    version: '0.14.0',
    date: '2026-12-29',
    changes: [
      {
        type: 'add',
        ko: '답장의 표·목록·제목·코드를 기호 대신 서식대로 표시. 긴 요약은 더 높은 상자에 표시',
        ja: '返信の表・リスト・見出し・コードを、記号ではなく書式どおりに表示。長い要約はより大きな枠で表示',
        en: 'Tables, lists, headings and code in answers appear formatted, not as symbols. Long summaries get a taller box',
      },
      {
        type: 'add',
        ko: '에이전트가 답장에서 보여준 사진을 미리보기로 표시하고, 누르면 크게 보기. 이 컴퓨터의 PNG·JPG·WebP·GIF만 해당',
        ja: 'エージェントが返信で示した画像をプレビュー表示し、クリックで拡大。対象はこのパソコンのPNG・JPG・WebP・GIFのみ',
        en: 'Pictures an agent shows in an answer appear as previews. Click one to enlarge it. PNG, JPG, WebP and GIF files on your computer only',
      },
      {
        type: 'add',
        ko: 'Antigravity가 따로 쓴 문서를 ‘대화 크게 보기’에서 열어 보기. HTML 문서는 이름만 표시',
        ja: 'Antigravityが別に作成した文書を、「会話を大きく表示」から閲覧。HTML文書は名前のみ表示',
        en: 'Open the documents Antigravity writes beside its answers, from “Full Conversation”. HTML documents show their name only',
      },
    ],
  },
  {
    version: '0.13.1',
    date: '2026-12-29',
    changes: [
      {
        type: 'improve',
        ko: '작업 폴더가 없어진 세션은 전송하기 전에 이유와 경로를 안내. 입력한 내용은 새 Task로 옮겨 시작 가능',
        ja: '作業フォルダがなくなったセッションでは、送信前に理由とパスを案内。入力した内容は新しいタスクに引き継いで開始可能',
        en: 'A session whose working folder is gone says so, with its path, before you send. Your text can move to a new task',
      },
    ],
  },
  {
    version: '0.13.0',
    date: '2026-12-29',
    changes: [
      {
        type: 'add',
        ko: '앱이나 터미널에서 시작한 Claude·Codex 작업의 질문과 선택지를 카드와 상세 화면에 표시. 답은 그 앱이나 터미널에서',
        ja: 'アプリやターミナルで開始したClaude・Codexタスクの質問と選択肢を、カードと詳細画面に表示。回答はそのアプリやターミナルで',
        en: 'Cards and details show the questions and options of Claude and Codex tasks started in an app or terminal. Answer them there',
      },
      {
        type: 'add',
        ko: '에이전트가 추천한 다음 메시지를 누르면 입력창에 넣기. 자동으로 보내지 않음. 전에 전역 규칙을 설치했다면 setup:remove와 setup을 한 번 다시 실행',
        ja: 'エージェントのおすすめの次のメッセージを、クリックで入力欄に追加。自動送信はなし。以前にグローバルルールを導入した場合は、setup:removeとsetupの再実行が一度必要',
        en: 'Click the next message an agent suggests to put it into the box. It is never sent for you. If you installed the global rules before, run setup:remove and setup once more',
      },
      {
        type: 'improve',
        ko: '전에 쓰던 권한을 알 수 없는 Codex·Claude 세션은 기본 권한으로 보내지 않고 먼저 고르도록 안내',
        ja: '以前の権限が分からないCodex・Claudeセッションでは、既定の権限で送らず、先に選ぶよう案内',
        en: 'If the permission a Codex or Claude session used is unknown, you are asked to choose one instead of it being sent with the default',
      },
      {
        type: 'fix',
        ko: '같은 Claude 세션이 카드 두 장으로 나오고 알림이 반복되던 문제 수정',
        ja: '同じClaudeセッションがカード2枚で表示され、通知が繰り返される問題を修正',
        en: 'A Claude session that moved to another folder no longer shows two cards and repeats its notification',
      },
      {
        type: 'fix',
        ko: 'Codex가 압축한 오래된 세션의 내용이 사라지던 문제 수정 (Node.js 22.15 이상)',
        ja: 'Codexが圧縮した古いセッションの内容が消える問題を修正 (Node.js 22.15以上)',
        en: 'Older sessions that Codex compressed no longer lose their content (Node.js 22.15 or later)',
      },
      {
        type: 'fix',
        ko: 'Claude의 스킬·명령 지시가 태그로 보이거나 빠지던 문제 수정. 입력한 모습 그대로 표시',
        ja: 'Claudeのスキル・コマンドの指示がタグで表示されたり抜けたりする問題を修正。入力したとおりに表示',
        en: 'Skills and commands sent to Claude no longer show as tags or go missing. They appear as you typed them',
      },
    ],
  },
  {
    version: '0.12.0',
    date: '2026-12-29',
    changes: [
      {
        type: 'add',
        ko: '하던 작업을 다른 에이전트에게 넘기기. 보낼 내용을 미리 보고 같은 폴더에서 새 세션으로 이어감',
        ja: '作業中のタスクを別のエージェントに引き継ぎ。送信内容を事前に確認し、同じフォルダの新しいセッションで続行',
        en: 'Hand a task off to another agent. Preview what is sent, and carry on in a new session in the same folder',
      },
      {
        type: 'add',
        ko: '넘긴 세션과 넘겨받은 세션을 서로 연결. 한쪽이 작업 중이면 다른 쪽에 지시하기 전에 확인',
        ja: '引き継ぎ元と引き継ぎ先のセッションを相互にリンク。片方の作業中は、もう片方に指示する前に確認',
        en: 'Both sessions of a hand-off link to each other. While one works, you are asked before prompting the other',
      },
    ],
  },
  {
    version: '0.11.0',
    date: '2026-12-29',
    changes: [
      {
        type: 'add',
        ko: '새 작업의 작업 폴더를 Finder에서 선택 (macOS)',
        ja: '新しいタスクの作業フォルダをFinderで選択 (macOS)',
        en: 'Pick the working folder of a new task in Finder (macOS)',
      },
      {
        type: 'add',
        ko: 'CLI의 기록 형식이 바뀐 것 같으면 카드에 ‘상태 불확실’을 표시하고 상단에 안내',
        ja: 'CLIの記録形式が変わった可能性がある場合、カードに「状態が不確か」と表示し、上部でも案内',
        en: 'When a CLI seems to have changed its record format, the card says Status uncertain and a banner explains it',
      },
      {
        type: 'add',
        ko: '한 줄 설치가 전역 규칙과 로그인 자동 실행을 바꾸기 전에 내용을 보여주고 각각 확인. 되돌리는 명령(npm run teardown) 추가',
        ja: 'ワンライナーでのインストール時、グローバルルールとログイン時の自動起動を変更する前に内容を表示し、それぞれ確認。元に戻すコマンド(npm run teardown)を追加',
        en: 'The one-line installer shows what it would change and asks before adding global rules or login startup. npm run teardown undoes both',
      },
      {
        type: 'add',
        ko: '다른 곳에서 열어 둔 Codex 대화에는 지시를 보내지 않고 이유와 해결 방법을 안내. 입력한 내용은 유지',
        ja: '別の場所で開いているCodexの会話には指示を送らず、理由と解決方法を案内。入力内容はそのまま保持',
        en: 'If a Codex conversation is open elsewhere, the prompt is held with the reason and what to do, and your text is kept',
      },
      {
        type: 'add',
        ko: '알림 메시지를 바로 닫는 X 버튼 추가',
        ja: '通知メッセージをすぐに閉じるXボタンを追加',
        en: 'Messages have an X to close them right away',
      },
      {
        type: 'improve',
        ko: '작업이 없을 때 CPU 사용을 크게 줄임. 승인 알림이 오는 시간은 그대로',
        ja: 'タスクがないときのCPU使用を大幅に削減。承認通知の速さはそのまま',
        en: 'Uses much less CPU while nothing is running. Approval alerts arrive as fast as before',
      },
      {
        type: 'fix',
        ko: '서버를 다시 시작한 뒤 열려 있던 화면의 갱신이 멈출 수 있던 문제 수정',
        ja: 'サーバーの再起動後、開いていた画面の更新が止まることがある問題を修正',
        en: 'An open page no longer stops updating after the server restarts',
      },
      {
        type: 'fix',
        ko: 'npm start로 켠 서버를 Ctrl+C로 끌 때 진행 중인 저장이 끊기던 문제 수정',
        ja: 'npm startで起動したサーバーをCtrl+Cで止めると、進行中の保存が途切れる問題を修正',
        en: 'Pressing Ctrl+C under npm start no longer cuts off a save in progress',
      },
      {
        type: 'fix',
        ko: '지시를 보내는 동안 새로 첨부한 이미지가 사라지던 문제 수정',
        ja: '指示の送信中に新しく添付した画像が消える問題を修正',
        en: 'Images attached while a prompt is being sent are no longer lost',
      },
    ],
  },
  {
    version: '0.10.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: 'Antigravity CLI(agy) 작업을 대시보드에서 시작하고 이어서 지시, 승인·거절, 중지, 터미널로 넘기기',
        ja: 'Antigravity CLI(agy)のタスクをダッシュボードから開始し、追加指示、承認・拒否、停止、ターミナルへの引き継ぎに対応',
        en: 'Start Antigravity CLI (agy) tasks from the dashboard, then follow up, approve or decline, stop, or hand them to Terminal',
      },
      {
        type: 'add',
        ko: '터미널에서 직접 시작한 Antigravity CLI 대화도 조회 전용 카드로 표시',
        ja: 'ターミナルで直接始めたAntigravity CLIの会話も閲覧専用カードで表示',
        en: 'Antigravity CLI conversations started in a terminal also appear, as view-only cards',
      },
    ],
  },
  {
    version: '0.9.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '최근 대화에 ‘크게 보기’를 추가해, 최근 50개 메시지를 줄바꿈까지 살린 전문으로 표시',
        ja: '最近の会話に「大きく表示」を追加し、直近50件のメッセージを改行もそのまま全文で表示',
        en: 'Recent Conversation has an Expand button that shows up to 50 recent messages in full, with line breaks',
      },
      {
        type: 'add',
        ko: '후속 지시에서 작업이 쓰던 모델과 추론을 이어 사용. 권한은 읽기 전용만 자동으로 이어받고, 더 넓은 권한은 직접 고를 때만 적용',
        ja: '追加指示で、作業が使っていたモデルと推論を引き継ぎ。権限は読み取り専用のみ自動で引き継ぎ、より広い権限は自分で選んだときだけ適用',
        en: 'Follow-ups keep the model and effort a task was using. Only read-only permission carries over by itself; wider permissions apply only when you pick them',
      },
    ],
  },
  {
    version: '0.8.2',
    date: '2026-12-28',
    changes: [
      {
        type: 'fix',
        ko: '30분 시간 초과나 승인 만료로 중지된 예약을 완료 대신 내 차례에 이유와 함께 표시',
        ja: '30分の時間超過や承認期限切れで停止した予約を、完了ではなく「自分の番」に理由付きで表示',
        en: 'A schedule stopped by the 30-minute limit or an expired approval now asks for your look and says why, instead of showing as done',
      },
      {
        type: 'fix',
        ko: '저장에 실패하면 알려 주고 버튼을 다시 켜며, 이미 시작된 작업을 시작 실패로 안내하지 않게 수정',
        ja: '保存に失敗したら知らせてボタンを再び有効にし、開始済みのタスクを開始失敗と表示しないように修正',
        en: 'Changes that are not saved now say so and can be tried again, and a started task is no longer reported as failed',
      },
      {
        type: 'improve',
        ko: '예약 상세에 직접 실행 표시, 아카이브에서 적용되지 않는 상태 필터 숨김, 영어·일본어 화면에 남은 한국어 문구 번역',
        ja: '予約の詳細に手動実行を表示、アーカイブで適用されない状態フィルターを非表示、英語・日本語画面に残っていた韓国語を翻訳',
        en: 'Schedule details show runs started by you, the archive hides the status filter it ignores, and leftover Korean text is translated',
      },
    ],
  },
  {
    version: '0.8.1',
    date: '2026-12-28',
    changes: [
      {
        type: 'fix',
        ko: '작업을 빠르게 옮겨 다녀도 메모가 사라지거나 이미지가 다른 작업에 붙지 않게 수정',
        ja: 'タスクを素早く切り替えても、メモが消えたり画像が別のタスクに付いたりしないように修正',
        en: 'Moving quickly between tasks no longer loses a note or attaches an image to another task',
      },
      {
        type: 'fix',
        ko: '전송 중 같은 지시를 다시 보낼 수 있던 문제와, 첫 연결 실패 후 다시 연결하지 않던 문제 수정',
        ja: '送信中に同じ指示を再送できた問題と、最初の接続に失敗すると再接続しなかった問題を修正',
        en: 'A follow-up can no longer be sent twice while sending, and the dashboard retries when its first load fails',
      },
    ],
  },
  {
    version: '0.8.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '예약 봇: 건너뛴 예약이나 원하는 예약을 지금 실행 버튼으로 바로 한 번 실행',
        ja: '予約ボット：スキップされた予約や任意の予約を「今すぐ実行」で一度だけ実行',
        en: 'Scheduled bots: run a missed schedule, or any other, once right away with Run now',
      },
    ],
  },
  {
    version: '0.7.1',
    date: '2026-12-28',
    changes: [
      {
        type: 'improve',
        ko: '하위 세션의 질문 때문에 내 차례에 오른 카드에 이유를 먼저 표시하고, 카드에서 바로 질문을 확인 처리',
        ja: '子セッションの質問で自分の番になったカードは理由を先に表示し、カード上で質問を確認済みに',
        en: 'When a subsession’s question puts a card under Your Turn, show that first and let you mark it seen on the card',
      },
    ],
  },
  {
    version: '0.7.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '예약 봇: Claude·Codex 작업을 정한 시간에 실행하고 목록과 실행 기록에서 관리 (macOS)',
        ja: '予約ボット：Claude・Codexのタスクを指定時刻に実行し、一覧と実行履歴で管理（macOS）',
        en: 'Scheduled bots: run Claude and Codex tasks at set times and manage them with a list and run history (macOS)',
      },
      {
        type: 'add',
        ko: '예약 실행은 읽기 전용이 기본이며, Claude 편집은 별도 worktree에서 쓰기마다 승인',
        ja: '予約実行は読み取り専用が既定。Claudeの編集は専用worktreeで書き込みごとに承認',
        en: 'Scheduled runs are read-only by default, and Claude edits need approval for each write in a separate worktree',
      },
    ],
  },
  {
    version: '0.6.1',
    date: '2026-12-28',
    changes: [
      {
        type: 'improve',
        ko: '상태별 보기의 진행 중·대기 중 카드를 내 차례처럼 한 줄에 2개씩 넓게 표시',
        ja: 'ステータス別表示の進行中・待機中のカードも、自分の番と同じく1行2枚の幅で表示',
        en: 'Show running and waiting cards two per row in the status view, as wide as the cards that need you',
      },
    ],
  },
  {
    version: '0.6.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: '하위 세션과 에이전트를 부모 카드 아래에 묶어 상태, 진행 단계와 필요한 결정을 표시',
        ja: '子セッションとエージェントを親カードの下にまとめ、状態・進行ステップ・必要な判断を表示',
        en: 'Group subsessions and agents under their parent card with their status, progress and needed decisions',
      },
      {
        type: 'add',
        ko: '묶음에 있는 결과를 한 번에 확인 처리하고 실행 취소',
        ja: 'まとめられた結果を一括で確認済みにし、元に戻すことも可能',
        en: 'Acknowledge all results in a group at once, with undo',
      },
      {
        type: 'improve',
        ko: '상태별 목록과 상단 집계를 묶음 단위로 표시',
        ja: '状態別リストと上部の集計をグループ単位で表示',
        en: 'Count groups instead of single sessions in the status list and the totals',
      },
      {
        type: 'improve',
        ko: '세션에 저장된 제목을 우선 사용하고, 최근 지시에서 시스템 알림 제외',
        ja: 'セッションに保存されたタイトルを優先し、最近の指示からシステム通知を除外',
        en: 'Prefer the title saved in the session and leave system notifications out of the latest prompt',
      },
    ],
  },
  {
    version: '0.5.1',
    date: '2026-12-28',
    changes: [
      {
        type: 'fix',
        ko: 'Codex 읽기 전용 작업에서 ‘항상 허용’한 명령이 파일을 바꿀 수 있던 문제 수정',
        ja: 'Codexの読み取り専用タスクで「常に許可」したコマンドがファイルを変更できた問題を修正',
        en: 'Fix commands marked “always allow” being able to change files in read-only Codex tasks',
      },
    ],
  },
  {
    version: '0.5.0',
    date: '2026-12-28',
    changes: [
      {
        type: 'add',
        ko: 'Claude의 질문에 대시보드에서 선택하거나 직접 입력해 답변',
        ja: 'Claudeの質問にダッシュボードから選択または入力して回答',
        en: 'Answer Claude’s questions from the dashboard by choosing or typing',
      },
      {
        type: 'add',
        ko: 'Claude의 계획 전문을 읽고 승인, 의견 보내기, 계획만 받고 끝내기 중에서 선택',
        ja: 'Claudeの計画全文を読み、承認・意見の送信・計画のみで終了から選択',
        en: 'Read Claude’s full plan, then approve it, send feedback or finish with the plan only',
      },
      {
        type: 'improve',
        ko: '작성 중인 답을 새로고침이나 전송 실패 뒤에도 유지',
        ja: '入力中の回答を再読み込みや送信失敗の後も保持',
        en: 'Keep an unfinished answer after a reload or failed send',
      },
      {
        type: 'improve',
        ko: '변경 내역에 이전 버전의 업데이트를 보충',
        ja: '変更履歴に以前のバージョンの更新内容を追記',
        en: 'Fill in earlier updates in the release notes',
      },
      {
        type: 'fix',
        ko: '새 작업을 시작한 직후 제목과 Epic이 잠깐 사라지던 문제 수정',
        ja: '新規タスクの開始直後にタイトルとEpicが一時的に消える問題を修正',
        en: 'Fix the title and Epic briefly disappearing just after a new task starts',
      },
    ],
  },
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
        type: 'add',
        ko: '다른 터미널이나 앱에서 실행 중인 세션에 지시를 보내기 전에 확인',
        ja: '他のターミナルやアプリで実行中のセッションに指示を送る前に確認',
        en: 'Ask before sending to a session that is running in another terminal or app',
      },
      {
        type: 'improve',
        ko: '세션 상태를 실제 작업 신호로 판단하고 Claude 토큰 합계 표시',
        ja: 'セッションの状態を実際の作業シグナルで判定し、Claudeのトークン合計を表示',
        en: 'Base session status on real activity signals and show total Claude tokens',
      },
      {
        type: 'improve',
        ko: '기록을 읽지 못한 경우를 미설치와 구분하고 원인 표시',
        ja: '記録を読み取れない場合を未インストールと区別し、原因を表示',
        en: 'Tell unreadable records apart from tools that are not installed, and show the cause',
      },
      {
        type: 'fix',
        ko: '저장 파일이 손상돼도 백업에서 복구',
        ja: '保存ファイルが破損してもバックアップから復元',
        en: 'Recover from the backup when the saved data file is damaged',
      },
      {
        type: 'fix',
        ko: '읽기 전용 작업에서 Haiku를 골라도 Sonnet으로 실행되던 문제 수정',
        ja: '読み取り専用タスクでHaikuを選んでもSonnetで実行される問題を修正',
        en: 'Fix read-only tasks running Sonnet when Haiku was chosen',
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
        en: 'Add a Wait button to Your Turn cards',
      },
      {
        type: 'fix',
        ko: '하위 에이전트를 기다리는 세션을 진행 중으로 유지',
        ja: 'サブエージェントを待つセッションを実行中のまま維持',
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
      {
        type: 'add',
        ko: '대시보드에서 새 작업을 시작하고 후속 지시 전송, 실행 중단',
        ja: 'ダッシュボードから新規タスクの開始、追加指示の送信、実行の停止',
        en: 'Start new tasks, send follow-ups and stop runs from the dashboard',
      },
      {
        type: 'add',
        ko: '작업을 별도 Git worktree에서 실행하고 끝나면 정리',
        ja: 'タスクを別のGit worktreeで実行し、終了後に削除',
        en: 'Run a task in its own Git worktree and clean it up afterwards',
      },
      {
        type: 'add',
        ko: '작업 상세에서 변경된 파일과 최근 대화 확인',
        ja: 'タスクの詳細で変更ファイルと最近のやり取りを確認',
        en: 'See changed files and recent turns in the task details',
      },
      {
        type: 'add',
        ko: '지시에 이미지 첨부, 카드 제목 직접 수정',
        ja: '指示への画像添付、カードのタイトル編集',
        en: 'Attach images to prompts and edit card titles',
      },
      {
        type: 'add',
        ko: 'CI나 리뷰를 기다리는 세션을 위한 대기 중 상태와 조회 기간 선택',
        ja: 'CIやレビューを待つセッション用の待機中ステータスと表示期間の選択',
        en: 'A Waiting status for sessions held by CI or review, and a choice of lookback period',
      },
      {
        type: 'add',
        ko: '한국어·일본어·영어 화면과 강조색 5종',
        ja: '韓国語・日本語・英語の画面と5種類のアクセントカラー',
        en: 'Korean, Japanese and English, with five accent colors',
      },
      {
        type: 'add',
        ko: 'CPU·RAM 사용량 표시, 한 줄 설치와 macOS 자동 실행',
        ja: 'CPU・RAM使用量の表示、1コマンドのインストール、macOSでの自動起動',
        en: 'CPU and RAM usage, one-command install and automatic start on macOS',
      },
      {
        type: 'fix',
        ko: '동시에 실행한 도구 중 하나가 승인을 기다려도 놓치던 문제 수정',
        ja: '並行実行したツールの1つが承認待ちでも検出されない問題を修正',
        en: 'Fix missed approval requests when several tools run at once',
      },
    ],
  },
];
