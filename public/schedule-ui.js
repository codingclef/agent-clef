import { nextTimes } from './schedule-clock.js';
import { state } from './app/state.js';
import { api, escapeHtml, fieldValues, showToast, t } from './app/common.js';
import {
  effortLabel, FALLBACK_MODELS, findListedModel, getModelCatalog, getModelEfforts, loadModelCatalog,
} from './app/controls.js';
import { openDrawer } from './app/drawer.js';

const pane=document.getElementById('schedules');
const trigger=document.getElementById('btn-schedules');
const base='/api/schedules';
const esc=escapeHtml;
const tr=(ko,en,ja)=>({ko,en,ja}[state.lang]||en);
const label=()=>tr('예약 봇','Scheduled bots','予約ボット');
const copy=()=>({
  list:tr('예약 목록','Schedules','予約一覧'), history:tr('실행 기록','History','実行履歴'),
  all:tr('전체 기록','All runs','すべての履歴'),new:tr('새 예약','New schedule','新規予約'),
  edit:tr('수정','Edit','編集'), duplicate:tr('복제','Duplicate','複製'),pause:tr('일시정지','Pause','一時停止'),
  resume:tr('재개','Resume','再開'),active:tr('활성','Active','有効'),inactive:tr('일시정지','Paused','停止中'),
  next:tr('다음','Next','次回'),recent:tr('최근','Last','前回'),detail:tr('상세','Details','詳細'),
  once:tr('한 번','Once','一度'),weekly:tr('매주','Weekly','毎週'),monthly:tr('매월','Monthly','毎月'),
  daily:tr('매일','Daily','毎日'),weekdays:tr('평일','Weekdays','平日'),
  preparing:tr('준비 중','Preparing','準備中'),sending:tr('전송 중','Sending','送信中'),
  running:tr('실행 중','Running','実行中'),approval:tr('승인 대기','Awaiting approval','承認待ち'),
  stopping:tr('중지 중','Stopping','中止処理中'),stopped:tr('중지됨','Stopped','中止'),
  done:tr('응답 완료','Response received','応答完了'),unknown:tr('결과 미확인','Outcome unknown','結果不明'),
  skipped:tr('건너뜀','Skipped','スキップ'),failed:tr('실패','Failed','失敗'),checked:tr('확인 완료','Reviewed','確認済み'),
  readonly:tr('읽기 전용','Read only','読み取り専用'),editMode:tr('격리 worktree에서 편집','Edit in isolated worktree','専用 worktree で編集'),
  close:tr('닫기','Close','閉じる'),cancel:tr('취소','Cancel','キャンセル'),delete:tr('삭제','Delete','削除'),
  save:tr('예약 저장','Save schedule','予約を保存'),environment:tr('실행 환경 확인','Environment','実行環境を確認'),
  unsupported:tr('권한 제한을 확인할 수 없습니다.','Permission controls unavailable.','権限制限を確認できません。'),
  missing:tr('CLI 설치 필요','CLI missing','CLI 未導入'),auth:tr('로그인 필요','Sign in required','ログインが必要'),
  policy:tr('정책 또는 외부 도구 설정 확인 필요','Check policy or external tools','ポリシー・外部ツールの確認が必要'),
  writes:tr('쓰기 차단이 작동하지 않아 실행할 수 없습니다.','Blocked: this version let a write through.','書き込み制限が機能しないため実行できません。'),
  unproven:tr('이 버전의 쓰기 차단을 확인하지 못했습니다. ‘항상 허용’ 규칙의 명령은 파일을 바꿀 수 있습니다.',
    'Write protection is unconfirmed for this version. Commands with an “always allow” rule may change files.',
    'このバージョンの書き込み制限を確認できませんでした。「常に許可」ルールのコマンドはファイルを変更する可能性があります。'),
  version:tr('검증되지 않은 CLI 버전','Unverified CLI version','未検証の CLI バージョン'),
  platform:tr('현재 macOS만 지원합니다.','Requires macOS.','macOS のみ対応しています。'),
  changed:tr('폴더 또는 브랜치가 변경됐습니다.','Folder or branch changed.','フォルダまたはブランチが変更されました。'),
  moved:tr('기기가 변경되었습니다. 프로젝트를 다시 선택하세요.','New installation. Reselect the project.','別の環境です。プロジェクトを再選択してください。'),
  folder:tr('Git 저장소 루트를 선택하세요.','Choose a Git root.','Git ルートを選択してください。'),
  git:tr('Git과 브랜치를 확인하세요.','Check Git and branch.','Git とブランチを確認してください。'),
  filter:tr('외부 Git 필터 등으로 편집 제한','Git filters prevent safe checkout','Git フィルター等により編集不可'),
  conflict:tr('상태가 변경됐습니다. 다시 열어 주세요.','State changed. Reopen to refresh.','状態が変更されました。開き直してください。'),
  storage:tr('예약 저장소 오류 · 실행 중단','Schedule storage error · halted','予約ストレージエラー・停止中'),
  locked:tr('다른 서버에서 관리 중 · 읽기 전용','Managed by another server · read only','別サーバーが管理中・閲覧専用'),
  past:tr('유효한 미래 시각을 선택하세요.','Choose a future time.','未来の時刻を指定してください。'),
  invalid:tr('입력값을 확인하세요.','Check entered values.','入力内容を確認してください。'),
  capacity:tr('상주 슬롯 없음','No resident slots','空きスロットなし'),busy:tr('동시 실행 대기 초과','Busy until deadline','同時実行の待機期限超過'),
  limit:tr('24시간 실행 한도','24-hour run limit','24 時間の実行上限'),late:tr('실행 가능 시간 경과','Missed start window','開始期限超過'),
  restart:tr('서버 재시작','Server restarted','サーバー再起動'),user:tr('사용자 중지','Stopped by user','手動停止'),
  shutdown:tr('서버 종료','Server shutdown','サーバー停止'),disconnected:tr('CLI 연결 끊김','CLI disconnected','CLI 切断'),
  unresolved:tr('이전 실행 확인 필요','Review previous run','前回の実行を確認してください'),
  occupied:tr('실행 중인 예약이 있습니다. 끝난 뒤 다시 실행하세요.','A scheduled run is in progress. Try again when it ends.','実行中の予約があります。終了後にもう一度実行してください。'),
  run:tr('▶ 지금 실행','▶ Run now','▶ 今すぐ実行'),manual:tr('직접 실행','Started by you','手動実行'),
  timeout:tr('30분 시간 초과','30 minute timeout','30 分経過'),expired:tr('승인 만료','Approval expired','承認期限切れ'),
});
const word=k=>copy()[k]||k||'—';
const row=(...a)=>'<div class="row">'+a.join('')+'</div>';
const group=(...a)=>'<div class="group">'+a.join('')+'</div>';
const box=(...a)=>'<section class="box">'+a.join('')+'</section>';
const hint=s=>'<small>'+s+'</small>';
const warning=s=>'<small class="warn">'+s+'</small>';
const bold=s=>'<strong>'+s+'</strong>';
const btn=(id,text,style='ghost',off=false)=>'<button type="button" class="btn btn-sm btn-'+style+'" data-action="'+esc(id)+'" '+(off?'disabled':'')+'>'+esc(text)+'</button>';
const option=(val,text,selected)=>'<option value="'+esc(val)+'" '+(selected?'selected':'')+'>'+esc(text)+'</option>';
const select=(name,options,value)=>'<select class="select-input" name="'+name+'">'+options.map(([v,n])=>option(v,n,String(v)===String(value))).join('')+'</select>';
const input=(name,v,attrs='')=>'<input class="text-input" name="'+name+'" value="'+esc(v)+'" '+attrs+'>';
const field=(title,content)=>'<label class="drawer-section"><span class="field-label">'+esc(title)+'</span>'+content+'</label>';
const pair=(a,b)=>'<div class="modal-two-col">'+a+b+'</div>';
const tone=s=>['active','done','checked'].includes(s)?'ok':['unknown','approval'].includes(s)?'warn':s==='failed'?'bad':'quiet';
const status=s=>'<span class="'+tone(s)+'">'+esc(word(s))+'</span>';
const date=(ts,zone)=>new Intl.DateTimeFormat(state.lang,{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(ts);
const weekdays=()=>Array.from({length:7},(_,i)=>[i,new Date(2023,0,1+i).toLocaleDateString(state.lang,{weekday:'short'})]);
const rep=j=>word(j.repeat)+(j.repeat==='weekly'?' '+weekdays()[j.weekday][1]:j.repeat==='monthly'?' '+j.monthday:j.repeat==='once'?' '+j.date:'')+' '+j.time;
const post=(path,data={},method='POST')=>api(base+path,{method,body:JSON.stringify(data)});
let data,env,view='list',jobId='',filter='',offset=0,history=[],epoch=0,busy=false;
function error(e) {
  const el=pane.querySelector('.notice');
  if (el) el.textContent=word(e.message); else showToast(word(e.message));
}
function display(title,body,editor=false) {
  const prev=pane.querySelector('.modal-body');
  const key=document.activeElement?.dataset?.action;
  const scroll=prev?.scrollTop||0;
  pane.classList.toggle('editor',editor);
  pane.innerHTML='<div class="modal-header"><h2 id="schedule-heading">'+esc(title)+'</h2>'+btn('close',word('close'))+
    '</div><div class="modal-body">'+body+'</div><div class="notice" role="alert"></div>';
  if(!pane.open) pane.showModal();
  if (!editor) {
    pane.querySelector('.modal-body').scrollTop=scroll;
    if(key) [...pane.querySelectorAll('button')].find(b=>b.dataset.action===key)?.focus({preventScroll:true});
  }
}
function current() {return data.jobs.find(j=>j.id===jobId);}
function tabs() {
  return row('<div class="view-tabs">'+['list','history'].map(k=>'<button class="view-tab '+(k===view?'active':'')+
    '" data-action="'+k+'">'+word(k)+'</button>').join('')+'</div>',btn('new','+ '+word('new'),'primary',!!data.problem));
}
const runButton=(j,strong)=>btn('run:'+j.id,word('run'),strong?'primary':'ghost',!!data.problem||j.moved);
function list() {
  const count=data.jobs.filter(j=>j.enabled).length;
  const cards=data.jobs.map(j=>box(
    row(bold(esc(j.name)),status(j.enabled?'active':'inactive')),
    hint(esc(j.agent+'　·　'+j.cwd.split('/').pop()+'　·　'+rep(j)+' · '+j.zone)),
    row(j.nextAt?word('next')+' '+esc(date(j.nextAt,j.zone)):'—',hint(word('recent')+'　'+status(j.last?.status))),
    row(btn('runs:'+j.id,word('history')),group(runButton(j,j.last?.status==='skipped'),btn('duplicate:'+j.id,word('duplicate'),'ghost',!!data.problem),
      btn('edit:'+j.id,word('edit'),'ghost',!!data.problem),btn((j.enabled?'pause:':'resume:')+j.id,
      word(j.enabled?'pause':'resume'),'ghost',!!data.problem||j.moved))),
    j.moved?hint(word('moved')):'')).join('');
  return tabs()+row(hint(word('active')+' '+count+'　·　'+word('inactive')+' '+(data.jobs.length-count)+'　·　'+esc(data.zone)),btn('environment',word('environment')))+
    hint(word('limit')+'　'+data.used+' / '+data.limit)+
    (cards||box(bold(tr('등록된 예약이 없습니다.','No schedules yet.','予約はありません。')),
      hint(tr('새 예약에서 프로젝트와 실행 시간을 선택하세요.','Choose a project and time in New schedule.','新規予約でプロジェクトと時刻を選択してください。'))))+
    hint(tr('컴퓨터와 서버가 켜져 있을 때 실행합니다. 놓친 예약은 건너뜁니다.','Keep your computer and server on. Missed runs are skipped.','PC とサーバーの起動中に実行します。過去の予約はスキップします。'));
}
function runs(more) {
  const j=current();
  const head=j?row(bold(esc(j.name)),btn('history',word('all')))+hint(esc([j.agent,rep(j),j.zone].join(' · '))):bold(word('all'));
  const filters=['','done','running','approval','skipped','stopped','failed','unknown','preparing','stopping','sending'];
  return tabs()+head+row(select('filter',filters.map(k=>[k,k?word(k):tr('전체 상태','All statuses','全状態')]),filter),
    group(offset?btn('prev','← 30'):'',more?btn('next','30 →'):''))+
    history.map(r=>{
      const task=r.taskId||r.tempId;
      const remaining=r.approveBy?Math.max(0,Math.ceil((r.approveBy-data.now)/1000)):0;
      const stop=!r.end?btn('stop:'+r.id,tr('이번 실행 중지','Stop this run','今回の実行を中止'),'danger',!!data.problem):'';
      // Only the latest missed run, so one that was made up for no longer asks for it.
      const missed=r.status==='skipped' && data.jobs.find(j=>j.last?.id===r.id);
      return '<section class="entry">'+row(bold(esc(r.name)),status(r.checked?'checked':r.status))+
        hint(esc(date(r.due,r.zone)+' · '+r.zone+' · '+r.agent+(r.count>1?' × '+r.count:'')))+
        (r.reason?hint(esc(word(r.reason))):'')+(r.manual?hint(word('manual')):'')+(r.unproven?warning(word('unproven')):'')+
        (r.approveBy?hint(tr('승인까지 ','Approval expires in ','承認期限まで ')+Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')):'')+
        row(group(btn('detail:'+r.id,word('detail')),stop,missed?runButton(missed,true):''),task && state.tasks.some(t=>t.id===task)?
          btn('task:'+task,tr('Task 열기','Open Task','Task を開く'),remaining?'primary':'ghost'):'')+'</section>';
    }).join('')+hint(tr('응답 완료는 에이전트가 답변을 마쳤다는 뜻입니다. 결과는 Task에서 확인하세요.','Review completed responses in the Task.','応答完了後は Task で結果を確認してください。'));
}
// An automatic refresh replaces the content only, so a notice stays and is not read out again.
// With `keep`, for Esc, whatever the user does while the answer is on its way comes first.
async function refresh(auto=false,keep=false) {
  const n=keep?epoch:++epoch;
  const [d,h]=await Promise.all([api(base),view==='history'?api(base+'/history?'+new URLSearchParams({job:jobId,status:filter,offset})):null]);
  if(n!==epoch || (keep && edited())) return;
  data=d;history=h?.rows||[];
  const body=(data.problem?status(data.problem):'')+(view==='list'?list():runs(h.more));
  if(!auto) return display(label(),body);
  const el=pane.querySelector('.modal-body'),scroll=el.scrollTop,key=document.activeElement?.dataset?.action;
  el.innerHTML=body;el.scrollTop=scroll;
  if(key) [...pane.querySelectorAll('button')].find(b=>b.dataset.action===key)?.focus({preventScroll:true});
}
async function environment() {
  const n=++epoch;
  env=await api(base+'/environment');
  if(n!==epoch) return;
  display(word('environment'),box(row('Git',status(env.git?'active':'missing')),row('Python 3',status(env.python?'active':'missing')),
    ...env.caps.map(c=>row(esc(c.agent+' '+(c.version||'')),status(c.reason||'readonly')+(c.edit?' · '+word('editMode'):''))+(c.unproven&&c.rules?warning(word('unproven')):'')),
    hint(esc(env.zone)+' · '+(env.capacity||word('capacity'))))+(data.jobs.some(j=>j.moved)?hint(word('moved')):''),true);
}

let original,projectInfo;
let opened; // the fields as the editor filled them in
const el=name=>pane.querySelector('[name="'+name+'"]');
const info=id=>pane.querySelector('#schedule-'+id);
const edited=()=>Boolean(info('form')) && JSON.stringify(fieldValues(info('form')))!==JSON.stringify(opened);
const nameLabel=()=>tr('예약 이름','Schedule name','予約名');
const folderLabel=()=>tr('프로젝트 · 브랜치','Project · branch','プロジェクト・ブランチ');
const zoneLabel=()=>tr('시간대','Time zone','タイムゾーン');
const modeLabel=()=>tr('실행 권한','Permissions','実行権限');
const editWarning=()=>tr('매번 새 브랜치와 worktree를 만듭니다. 쓰기 승인 대기 5분 후 중지합니다. 생성된 폴더와 브랜치는 자동 삭제하지 않습니다.',
  'Each run creates a worktree and branch. Write approval expires after 5 minutes. Clean up folders and branches manually.',
  '毎回新しいブランチと worktree を作ります。書き込み承認は 5 分で失効します。フォルダとブランチは手動で削除してください。');
const nextLabel=()=>tr('다음 3회','Next 3 runs','次の 3 回');
const periods=['once','daily','weekdays','weekly','monthly'];
const modes=()=>[['readonly',word('readonly')],['edit',word('editMode')]];
function timeFields() {
  return {time:el('time').value,zone:el('zone').value.trim(),repeat:el('repeat').value,
    date:el('date').value,weekday:Number(el('weekday').value),monthday:Number(el('monthday').value)};
}
function preview() {
  const j=timeFields();
  for (const [name,kind] of [['date','once'],['weekday','weekly'],['monthday','monthly']]) {
    el(name).parentElement.classList.toggle('hidden',j.repeat!==kind);
  }
  let times=[];
  try { times=nextTimes(j,Date.now()); } catch { /* incomplete date or time zone */ }
  const agent=el('agent').value;
  const cap=env.caps.find(c=>c.agent===agent);
  el('mode').options[1].disabled=!cap?.edit;
  const edit=el('mode').value==='edit';
  const unavailable=!cap?.available || !env.capacity || (edit && !cap.edit);
  el('enabled').disabled=unavailable;
  if(unavailable) el('enabled').checked=false;
  const provider=agent==='Claude'?'Anthropic':'OpenAI';
  const note=tr('매번 새 Task를 만듭니다. 지시와 읽은 자료가 '+provider+' 등 설정된 제공자에게 전송되고 사용량이 발생할 수 있습니다. CLI 기록은 기기에 남습니다.',
    'Each run creates a Task. Prompts and files read may reach '+provider+' or your configured provider and incur charges. CLI history stays on this device.',
    '毎回新しい Task を作成します。指示と読み取った資料は '+provider+' などの設定先へ送信され、料金が発生する場合があります。CLI 履歴は端末に残ります。');
  info('preview').innerHTML=bold('<span class="ok">'+nextLabel()+'</span>')+
    (times.length?esc(times.map(ts=>date(ts,j.zone)).join(' · ')):status('past'))+
    (edit?hint(editWarning()):'')+hint(note)+(cap?.unproven&&(cap.rules||projectInfo?.rules)?warning(word('unproven')):'')+(unavailable?'<span class="warn">'+word(cap?.reason||(!env.capacity?'capacity':'unsupported'))+'</span>':'');
}
let effortNotice='';
function modelOptions(wanted=el('reasoningEffort').value) {
  const agent=el('agent').value,model=el('model').value.trim();
  const {models}=getModelCatalog(agent);
  const listed=models.length?models:FALLBACK_MODELS[agent];
  info('models').innerHTML=listed.map(m=>option(m.value,m.label)).join('');
  const efforts=getModelEfforts(agent,model,wanted);
  const kept=!wanted||efforts.includes(wanted);
  el('reasoningEffort').innerHTML=option('',t('opt_cli_default'),!kept||!wanted)+
    efforts.map(e=>option(e,effortLabel(e),e===wanted)).join('');
  // Say so when the saved or chosen effort had to be dropped.
  const notice=pane.querySelector('.notice');
  if(!kept) notice.textContent=effortNotice=t(efforts.length?'model_note_effort_reset':'model_note_no_effort',
    {model:findListedModel(models,model)?.label||model||t('opt_cli_default'),effort:effortLabel(wanted)});
}
async function projectCheck() {
  const cwd=el('cwd').value.trim();
  const currentEpoch=epoch;
  projectInfo=null;
  info('branch').textContent='…';
  try {
    const p=await post('/project',{cwd});
    if (currentEpoch!==epoch || el('cwd')?.value.trim()!==cwd) return;
    projectInfo=p;
    info('branch').textContent=p.branch+' · '+p.head.slice(0,8);
    preview();
  } catch(e) {
    if (currentEpoch===epoch && info('branch')) {
      info('branch').textContent=word(e.message);
      preview();
    }
  }
}
async function editor(id,duplicate=false) {
  const generation=++epoch;
  const [j,environment]=await Promise.all([id?api(base+'/'+id):{},api(base+'/environment')]);
  if(generation!==epoch)return;
  env=environment;
  original=duplicate?{}:j;
  projectInfo=null;
  const zone=j.zone||env.zone;
  const cwd=j.moved?'':j.cwd||state.knownRepos[0]?.cwd||'';
  const zones=new Set([zone,'UTC',...(Intl.supportedValuesOf?.('timeZone')||[])]);
  const form=[
    field(nameLabel(),input('name',j.name||'','required maxlength="100"')),
    pair(field(tr('에이전트','Agent','エージェント'),select('agent',[['Codex','Codex'],['Claude','Claude']],j.agent)),
      field('Epic',select('epicId',[['','—'],...state.epics.map(e=>[e.id,e.name])],j.epicId))),
    j.moved?hint(word('moved')):'',
    field(folderLabel(),input('cwd',cwd,'list="schedule-repos" required placeholder="/path/to/repo"')+
      '<datalist id="schedule-repos">'+state.knownRepos.map(r=>option(r.cwd,r.repo+' · '+r.branch)).join('')+'</datalist>'+
      '<small id="schedule-branch"></small>'),
    pair(field(t('label_model'),input('model',j.model||'','list="schedule-models" placeholder="'+esc(t('opt_cli_default'))+'"')+
      '<datalist id="schedule-models"></datalist>'),field(t('label_effort'),select('reasoningEffort',[],''))),
    field(tr('지시 내용','Prompt','指示内容'),'<textarea required maxlength="32000" rows="2" name="prompt" class="textarea-input">'+esc(j.prompt)+'</textarea>'),
    pair(field(tr('반복','Repeat','繰り返し'),select('repeat',periods.map(k=>[k,word(k)]),j.repeat||'weekdays')),
      field(tr('시간','Time','時刻'),input('time',j.time||'09:00','type="time" required'))),
    field(tr('날짜','Date','日付'),input('date',j.date||'','type="date"')),
    field(tr('요일','Day','曜日'),select('weekday',weekdays(),j.weekday??1)),
    field(tr('매월 날짜','Day of month','日'),select('monthday',Array.from({length:31},(_,i)=>[i+1,i+1]),j.monthday||1)),
    pair(field(modeLabel(),select('mode',modes(),j.mode||'readonly')),
      field(zoneLabel(),input('zone',zone,'list="schedule-zones" required')+'<datalist id="schedule-zones">'+[...zones].map(z=>option(z,z)).join('')+'</datalist>')),
    '<div class="box" id="schedule-preview"></div>',
    row('<label><input type="checkbox" name="enabled" '+(j.enabled&&!duplicate&&!j.moved?'checked':'')+'> '+
      tr('저장 후 활성화','Activate on save','保存後に有効化')+'</label>',
      group(original.id?btn('remove',word('delete'),'danger'):'',btn('cancel',word('cancel')),
        '<button class="btn btn-primary" type="submit">'+word('save')+'</button>'))
  ].join('');
  display(original.id?tr('예약 수정','Edit schedule','予約を編集'):word('new'),'<form id="schedule-form">'+form+'</form>',true);
  modelOptions(j.reasoningEffort||''); preview();
  opened=fieldValues(info('form'));
  loadModelCatalog(el('agent').value);
  if(cwd) await projectCheck();
}
async function submit() {
  const previous=projectInfo;
  await projectCheck();
  if(!projectInfo) throw Error('folder');
  if(!previous || previous.branch!==projectInfo.branch || previous.cwd!==projectInfo.cwd) throw Error('changed');
  const body={...timeFields(),cwd:projectInfo.cwd,branch:projectInfo.branch,enabled:el('enabled').checked};
  for (const k of ['name','prompt','agent','model','reasoningEffort','mode','epicId']) body[k]=el(k).value.trim();
  if(original.id) {
    if (['cwd','branch','mode','agent'].some(k=>body[k]!==original[k]) &&
        !confirm([body.agent,body.cwd,body.branch,word(body.mode==='edit'?'editMode':'readonly')].join('\n'))) return;
    body.version=original.version;
  }
  await post(original.id?'/'+original.id:'',body,original.id?'PUT':'POST');
  await navigate('list');
}
function details(r) {
  const fmt=value=>value?date(value,r.zone):'—';
  const unavailable=r.taskId && !state.tasks.some(t=>t.id===r.taskId);
  const check=r.status==='unknown'&&!r.checked;
  display(word('detail'),box(row(bold(esc(r.name)),status(r.checked?'checked':r.status)),
    hint(esc(r.agent+' '+(r.cli||'')+' · '+(r.model||t('opt_cli_default'))+' · '+(r.reasoningEffort||'—'))),
    esc(r.cwd)+' · '+esc(r.workBranch||r.branch),hint(word(r.mode==='edit'?'editMode':'readonly')+(r.manual?' · '+word('manual'):'')),
    hint(esc(r.zone)+' · '+fmt(r.due)),fmt(r.sent)+' → '+fmt(r.end),
    hint('Run ID　'+esc(r.id)),hint('Task　'+esc(r.taskId||r.tempId||'—')),r.reason?hint(esc(word(r.reason))):'',
    unavailable?hint(tr('조회 기간 밖이거나 CLI 기록을 찾지 못했습니다. 위 실행 정보는 보존됩니다.',
      'The Task is outside the lookback period or its CLI history is missing. Run information is retained.',
      '表示期間外または CLI 履歴が見つかりません。実行情報は保持されます。')):'',
    check?hint(tr('프로세스와 변경 사항을 확인한 뒤 예약 보류를 해제하세요.','Check processes and changes before unblocking this repository.','プロセスと変更内容を確認後に保留を解除してください。')):'',
    check?btn('check:'+r.id,word('checked'),'primary',!!data.problem):''),true);
}
async function navigate(dest,id) {
  view=dest;jobId=id||'';offset=0;filter='';
  await refresh();
}
async function handle(action) {
  const [key,...parts]=action.split(':'),id=parts.join(':');
  if (['list','history'].includes(key)) return navigate(key);
  if(key==='runs')return navigate('history',id);
  if(key==='environment')return environment();
  if(key==='detail')return details(history.find(r=>r.id===id));
  if(key==='next'||key==='prev'){offset+=key==='next'?30:-30;return refresh();}
  if(key==='cancel'||key==='close') {
    if(pane.classList.contains('editor'))return refresh();
    pane.close();return;
  }
  if(key==='new'||key==='edit'||key==='duplicate')return editor(id,key==='duplicate');
  if(key==='task') {pane.close();openDrawer(id);return;}
  if(key==='stop'||key==='check')await post('/runs/'+id+'/'+key);
  if(key==='run') {
    await post('/'+id+'/run',{version:data.jobs.find(j=>j.id===id).version});
    return navigate('history',view==='history'?jobId:'');
  }
  if(key==='pause'||key==='resume') {
    const j=data.jobs.find(j=>j.id===id);
    if(key==='resume' && !confirm([j.name,rep(j),j.zone,j.cwd,j.branch,word(j.mode==='edit'?'editMode':'readonly')].join('\n')))return;
    await post('/'+id+'/'+key,{version:j.version});
  }
  if(key==='remove') {
    if(!confirm(original.name+'\n'+tr('예약을 삭제할까요? 실행 중인 작업과 이전 기록은 보존됩니다.',
      'Delete this schedule? Active tasks and history are retained.','予約を削除しますか？実行中の作業と履歴は保持されます。')))return;
    await post('/'+original.id,{version:original.version},'DELETE');
  }
  await refresh();
}
async function guard(fn) {
  if(busy)return;
  busy=true;epoch++;
  try {await fn();}catch(e){error(e);}finally{busy=false;}
}

// Connects the button and the window. app.js calls it once.
export function initSchedules() {
  trigger.textContent='◷ '+label();
  document.getElementById('lang-select').addEventListener('change',()=>{trigger.textContent='◷ '+label();});
  trigger.onclick=()=>guard(()=>navigate('list'));
  pane.addEventListener('click',e=>{
    const action=e.target.closest('[data-action]')?.dataset.action;
    if(action)guard(()=>handle(action));
  });
  pane.addEventListener('submit',e=>{e.preventDefault();guard(submit);});
  pane.addEventListener('input',e=>{
    if(!info('form'))return;
    if(e.target.name==='agent') {el('model').value='';modelOptions('');el('mode').value='readonly';loadModelCatalog(e.target.value);}
    if(e.target.name==='cwd') {projectInfo=null;info('branch').textContent='';}
    preview();
  });
  pane.addEventListener('change',e=>{
    if(e.target.name==='cwd')projectCheck();
    if(['model','reasoningEffort'].includes(e.target.name)) {
      const notice=pane.querySelector('.notice');
      if(notice.textContent===effortNotice)notice.textContent='';
      if(e.target.name==='model')modelOptions();
    }
    if(e.target.name==='filter'){filter=e.target.value;offset=0;guard(refresh);}
  });
  pane.addEventListener('cancel',e=>{
    if(pane.classList.contains('editor')) {
      e.preventDefault();
      const n=epoch;
      if(!edited() && !busy)refresh(false,true).catch(err=>{if(n===epoch)error(err);});
    }
  });
  // After a few Esc, Chrome closes the window whatever `cancel` says, so the key itself is stopped.
  document.addEventListener('keydown',e=>{if(e.key==='Escape' && edited())e.preventDefault();});
  document.addEventListener('modelcatalog',()=>{
    if(!info('form'))return;
    // An effort that the new list drops is no change by the user.
    const untouched=el('reasoningEffort').value===opened.reasoningEffort;
    modelOptions();
    if(untouched)opened.reasoningEffort=el('reasoningEffort').value;
  });
  pane.addEventListener('close',()=>{epoch++;pane.replaceChildren();});
  let offline='';
  setInterval(()=>{
    if(!pane.open || pane.classList.contains('editor') || busy || document.activeElement?.tagName==='SELECT')return;
    const notice=pane.querySelector('.notice');
    refresh(true).then(()=>{
      // Only a failed refresh clears by itself. The answer to a click stays.
      if(offline && notice.textContent===offline)notice.textContent='';
      offline='';
    }).catch(e=>{if(!notice.textContent){error(e);offline=notice.textContent;}});
  },5000);
}
