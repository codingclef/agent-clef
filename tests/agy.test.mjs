import test from 'node:test';
import assert from 'node:assert/strict';
import { agyTransport, readAgyFrames } from '../src/agy.mjs';
import { mergeAgyTasks } from '../src/adapters/index.mjs';
import { startNewTask, startFollowUp } from '../src/runner.mjs';
import { PassThrough } from 'node:stream';

function fixture(rawId, resume = true) {
  const sent = [], events = [];
  const io = {
    cwd:'/tmp', write:msg=>sent.push(msg), bind:id=>events.push(id),
    chunk:s=>events.push(s), started(){}, sent(){}, log(){},
    finish:(err,status)=>events.push(err || status),
    ask(...a){ this.permission=a; },
  };
  const acp=agyTransport(io);
  const read=obj=>acp.receive({jsonrpc:'2.0',...obj});
  acp.init({cwd:io.cwd,rawId,text:'Hello'});
  read({id:1,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:resume?{resume:{}}:{}}}});
  return {read,events,sent,io,acp};
}

test('ACP loads without replay, resets mode before sending, excludes thought chunks and stale IDs',()=>{
  const {read,events,sent,acp}=fixture('abc',false);
  assert.equal(sent.at(-1).method,'session/load');
  const update=(type,sessionId='abc')=>read({method:'session/update',params:{sessionId,update:{
    sessionUpdate:type,content:{type:'text',text:'reply'}}}});
  update('agent_message_chunk');
  read({id:2,result:{modes:{currentModeId:'auto'}}});
  assert.equal(sent.at(-1).method,'session/set_mode');
  assert.deepEqual(events,[]);
  read({id:3,result:{}});
  assert.equal(sent.at(-1).method,'session/prompt');
  update('agent_thought_chunk');
  update('agent_message_chunk','other');
  update('agent_message_chunk');
  read({id:4,result:{stopReason:'end_turn'}});
  assert.deepEqual(events,['abc','reply','done']);
  acp.start({text:'again'});
  assert.equal(acp.interrupt(),true);
  assert.equal(sent.at(-1).method,'session/cancel');
  read({id:5,result:{stopReason:'cancelled'}});
  assert.equal(events.at(-1),'stopped');
});

test('ACP accepts once, rejects once and cancels without persistent grants',()=>{
  const {read,sent,io}=fixture();
  read({id:2,result:{sessionId:'abc',modes:{currentModeId:'default'}}});
  const options=['allow_always','allow_once','reject_once'].map((kind,i)=>({kind,optionId:String(i)}));
  const ask=id=>read({id,method:'session/request_permission',params:{sessionId:'abc',options,
    toolCall:{title:'Shell',rawInput:{command:'echo test'}}}});
  ask(9);
  io.permission[4](true);
  assert.equal(sent.at(-1).result.outcome.optionId,'1');
  ask(10);
  io.permission[4](false);
  assert.equal(sent.at(-1).result.outcome.optionId,'2');
  ask(11);
  io.permission[5]();
  assert.equal(sent.at(-1).result.outcome.outcome,'cancelled');
});

test('a declined request that ends without an answer is not a result',()=>{
  // [what comes after the request, how the turn ends, what the run becomes]
  for(const [after,reason,expected] of [
    [[false],'end_turn','declined'], [[false],'cancelled','declined'], [[false,'OK, I left it.'],'end_turn','done'],
    [[false,'\n'],'end_turn','declined'], [[false,true],'end_turn','done'], [[true],'end_turn','done'],
    // A status tag alone is no answer, in one piece or several.
    [[false,'<!-- clef:status=review -->'],'end_turn','declined'], [[false,'<!-- clef:sta','tus=review -->'],'end_turn','declined'],
    [[false,'<!-- kept -->'],'end_turn','done'],
    // A request too large to show is cancelled for the user, who has to hear about it.
    [['BIG'],'end_turn',/너무 커서/], [[false,'BIG'],'end_turn',/너무 커서/], [['BIG',false],'end_turn',/너무 커서/],
    [['BIG','I did it another way.'],'end_turn','done'], [['BIG'],'cancelled',/너무 커서/],
  ]){
    const {read,events,io,acp}=fixture('abc');
    read({id:2,result:{modes:{currentModeId:'default'}}});
    const say=text=>read({method:'session/update',params:{sessionId:'abc',update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    say('I will delete it.');
    for(const step of after){
      if(typeof step==='string' && step!=='BIG'){ say(step); continue; }
      read({id:'ask',method:'session/request_permission',params:{sessionId:'abc',toolCall:{title:'Shell',rawInput:{command:step==='BIG'?'x'.repeat(70000):'rm x'}},
        options:[{kind:'allow_once',optionId:'1'},{kind:'reject_once',optionId:'2'}]}});
      if(step!=='BIG') io.permission[4](step);
    }
    read({id:3,result:{stopReason:reason}});
    if(expected instanceof RegExp) assert.match(events.at(-1),expected,JSON.stringify(after));
    else assert.equal(events.at(-1),expected,JSON.stringify(after));
    // It says nothing about the next turn, and a stop by the user stays a stop.
    acp.start({text:'again'});
    read({id:4,result:{stopReason:'end_turn'}});
    assert.equal(events.at(-1),'done');
  }
  const {read,events,io,acp}=fixture('abc');
  read({id:2,result:{modes:{currentModeId:'default'}}});
  read({id:'ask',method:'session/request_permission',params:{sessionId:'abc',toolCall:{title:'Shell',rawInput:{command:'rm x'}},
    options:[{kind:'allow_once',optionId:'1'},{kind:'reject_once',optionId:'2'}]}});
  io.permission[4](false);
  acp.interrupt();
  read({id:3,result:{stopReason:'cancelled'}});
  assert.equal(events.at(-1),'stopped');
});

test('CLI failure on auth, missing session or quota does not replay or report success',()=>{
  for(const code of [-32000,-32002]){
    const {read,sent}=fixture('abc');
    assert.equal(sent.at(-1).method,'session/resume');
    assert.throws(()=>read({id:2,error:{code}}));
    assert.equal(sent.length,2);
  }
  const {read,events}=fixture('abc');
  read({id:2,result:{modes:{currentModeId:'default'}}});
  read({method:'session/update',params:{sessionId:'abc',update:{sessionUpdate:'agent_message_chunk',
    content:{type:'text',text:'\n⚠ Individual quota reached.'}}}});
  read({id:3,result:{stopReason:'end_turn'}});
  assert.match(events.at(-1),/한도/);
});

test('ACP frames preserve split UTF-8 and reject malformed or oversized messages',()=>{
  const stream = new PassThrough(), events=[];
  readAgyFrames(stream,msg=>events.push(msg),()=>events.push('error'));
  const data=Buffer.from('{"text":"한글"}\n');
  stream.write(data.subarray(0,10));
  stream.write(data.subarray(10));
  stream.write('invalid\n');
  stream.end('a'.repeat(4194305));
  assert.deepEqual(events,[{text:'한글'},'error','error']);
});

test('CLI metadata survives restart and never grants control of external sessions',()=>{
  const a={cwd:'/tmp',time:10,state:'running'};
  const store={taskMeta:{'agy:abc':{origin:'agent-clef',agy:a}}};
  const [ext,local]=mergeAgyTasks(store,[{rawId:'ext'}],14,20);
  assert.equal(local.actionType,'blocked');
  assert.equal(local.source,'agy');
  assert.equal(ext.source,'agy-external');
  assert.throws(()=>startFollowUp({...ext,agent:'Gemini'},'test'));
  assert.throws(()=>startFollowUp({agent:'Gemini',id:'antigravity:abc'},'test'));
});
test('Unsupported options rejected before creating worktree',async()=>{
  for(const opt of [{images:['a']},{permissionMode:'workspace_auto'},{model:'abc'},{reasoningEffort:'high'}]){
    await assert.rejects(startNewTask({agent:'Antigravity',...opt,useWorktree:true,prompt:'test'}),{statusCode:409});
  }
});

test('ACP cancels ambiguous permissions and rejects mode changes via config options', () => {
  const {read, sent, io} = fixture();
  read({id:2, result:{sessionId:'abc', modes:{currentModeId:'default'}}});
  const allow = {kind:'allow_once',optionId:'once'};
  for (const [rawInput, options] of [
    [{}, [allow]], [{command:' '}, [allow]],
    [{command:'echo hi'}, [allow, {...allow,kind:'allow_always'}]],
  ]) {
    read({id:7,method:'session/request_permission',params:{sessionId:'abc',options,
      toolCall:{title:'Shell',rawInput,locations:[],content:[]}}});
    assert.equal(sent.at(-1).result.outcome.outcome, 'cancelled');
    assert.equal(io.permission, undefined);
  }
  assert.throws(() => read({method:'session/update',params:{sessionId:'abc',update:{
    sessionUpdate:'config_option_update',configOptions:[{category:'mode',currentValue:'auto'}]}}}), /권한/);
});

test('long ACP output marks omitted text and preserves quota detection', () => {
  const {read,events} = fixture('abc');
  read({id:2,result:{modes:{currentModeId:'default'}}});
  for (const text of ['⚠ Individual quota reached.', 'x'.repeat(70000)]) {
    read({method:'session/update',params:{sessionId:'abc',update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
  }
  assert.ok(events.at(-1).startsWith('[…]\n'));
  assert.equal(events.at(-1).length,65536);
  read({id:3,result:{stopReason:'end_turn'}});
  assert.match(events.at(-1),/한도/);
});

test('ACP blocks a conflicting update during set_mode even if success arrives later', () => {
  for (const update of [
    {sessionUpdate:'current_mode_update', currentModeId:'auto'},
    {sessionUpdate:'config_option_update', configOptions:[{category:'mode',currentValue:'auto'}]},
  ]) {
    for (const rawId of [undefined, 'abc']) {
      const {read, sent, events} = fixture(rawId);
      read({id:2,result:{sessionId:'abc',modes:{currentModeId:'auto'}}});
      assert.equal(sent.at(-1).method, 'session/set_mode');
      assert.throws(() => read({method:'session/update',params:{sessionId:'abc',update}}), /권한/);
      read({id:3,result:{}});
      assert.deepEqual(events, []);
      assert.ok(!sent.some(m => m.method === 'session/prompt'));
    }
  }
});

test('ACP accepts default confirmation and ignores unrelated sessions while setting mode', () => {
  const {read, sent} = fixture('abc');
  read({id:2,result:{}});
  for (const [sessionId,currentModeId] of [['other','auto'],['abc','default']]) {
    read({method:'session/update',params:{sessionId,update:{sessionUpdate:'current_mode_update',currentModeId}}});
  }
  assert.equal(sent.at(-1).method, 'session/set_mode');
  read({id:3,result:{}});
  assert.equal(sent.filter(m => m.method === 'session/prompt').length, 1);
});

test('newer terminal results replace stale local status, summary and action together', () => {
  for (const state of ['error','stopped','running']) {
    const store = {taskMeta:{'agy:abc':{origin:'agent-clef',agy:{time:1000,state,handed:true,cwd:'/tmp'}}}};
    const record = {rawId:'abc',updatedAt:9000,status:'done',summary:'success',fullSummary:'full success',
      actionType:null,actionHighlight:'finished'};
    const [task] = mergeAgyTasks(store,[record],14,10000);
    for (const key of ['status','summary','fullSummary','actionType','actionHighlight']) {
      assert.equal(task[key],record[key],key);
    }
    assert.equal(task.handed,true);
    assert.equal(task.source,'agy');
    const [older] = mergeAgyTasks(store,[{...record,updatedAt:900}],14,10000);
    assert.notEqual(older.summary,record.summary);
    assert.notEqual(older.fullSummary,record.fullSummary);
  }
});

test('answers before and after a tool are separated, streamed parts are not', () => {
  const {read,events} = fixture('abc');
  read({id:2,result:{modes:{currentModeId:'default'}}});
  const update = u => read({method:'session/update',params:{sessionId:'abc',update:u}});
  const say = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
  update({sessionUpdate:'tool_call',title:'ls'});
  say('I will '); say('check.');
  update({sessionUpdate:'tool_call',title:'ls'});
  say('Do'); say('ne.');
  assert.equal(events.at(-1), 'I will check.\n\nDone.');
});

test('a request that cannot be judged is named when the turn ends with it, but not after a stop', () => {
  for (const stop of [false, true]) {
    const {read,events,acp} = fixture('abc');
    read({id:2,result:{modes:{currentModeId:'default'}}});
    read({id:7,method:'session/request_permission',params:{sessionId:'abc',options:[],toolCall:{title:'Shell',rawInput:{}}}});
    if (stop) acp.interrupt();
    read({id:3,result:{stopReason:'cancelled'}});
    assert.match(events.at(-1), stop ? /^stopped$/ : /확인할 수 없어/);
  }
});
