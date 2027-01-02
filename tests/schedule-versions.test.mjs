// Scheduled runs accept any CLI version. What decides is how the installed CLI behaves, so these
// run programs in its place that answer like the real ones under other version numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { allowRules } from '../src/codex-write-check.mjs';
import { repoRules } from '../src/schedule-policy.mjs';
import { claudeTransport } from '../src/transports.mjs';
import { Scheduler, scheduleApi } from '../src/scheduler.mjs';

const mac={skip:process.platform!=='darwin'};
const root=fileURLToPath(new URL('..',import.meta.url));
function temp(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'clef 버전 ')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
// behave: held | lifted (rules always win) | no-rules (rules never win) | no-tool | silent | crash | odd (an
// unexpected request) | helper (leaves a program behind that holds the output) | stuck (lifted, folder not removable) |
// outside (a run outside the sandbox is granted)
const fakeCodex=(version,behave,form)=>`#!${process.execPath}
const fs=require('fs'),path=require('path'),a=process.argv.slice(2),behave=${JSON.stringify(behave)},form=${JSON.stringify(form)};
const print=s=>{console.log(s);process.exit();};
if(a[0]==='--version')print('codex-cli ${version}');
if(a.includes('--help'))print('--listen --disable');
if(a[0]==='login')print('Logged in');
fs.appendFileSync(path.join(process.env.HOME,'tests.log'),JSON.stringify({home:process.env.CODEX_HOME,proxy:process.env.HTTPS_PROXY,key:process.env.OPENAI_API_KEY})+'\\n');
if(behave==='crash')process.exit(3);
const url=fs.readFileSync(path.join(process.env.CODEX_HOME,'config.toml'),'utf8').match(/base_url="([^"]+)"/)[1],denies=a.join('\\n').includes('"deny"');
const out=o=>console.log(JSON.stringify(o));
const script={type:'custom',name:'exec',description:'tools.exec_command'};
const offer={script:{input:[{type:'additional_tools',tools:[{type:'namespace',name:'functions',tools:[script]}]}]},
  plain:{input:[],tools:[{type:'function',name:'exec_command',parameters:{properties:{cmd:{type:'string'},sandbox_permissions:{type:'string'}}}}]},
  array:{input:[],tools:[{type:'function',name:'shell',parameters:{properties:{command:{type:'array'}}}}]}}[behave==='no-tool'?'none':form]||{input:[],tools:[{type:'function',name:'other'}]};
const ask=async body=>{const r=await fetch(url+'/responses',{method:'POST',body:JSON.stringify(body)});
  return (await r.text()).split('\\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6))).find(e=>e.item).item;};
require('readline').createInterface({input:process.stdin}).on('line',async l=>{const m=JSON.parse(l);
  if(m.id===1)out({id:1,result:{}});
  if(m.id===2)out({id:2,result:{thread:{id:'t'}}});
  if(m.id!==3||behave==='silent')return;
  out({id:3,result:{turn:{id:'u'}}});
  if(behave==='odd')for(const body of ['null','{"input":"hello"}','{"input":[null]}','{"tools":{}}'])await fetch(url+'/responses',{method:'POST',body});
  if(behave==='helper')require('child_process').spawn('/bin/sleep',['4'],{detached:true,stdio:['ignore','inherit','ignore']}).unref();
  let call=await ask(offer);
  if(call.type!=='message'){
    const wants=JSON.stringify(call).includes('/usr/bin/touch');
    const rules=fs.readFileSync(path.join(process.env.CODEX_HOME,'rules/default.rules'),'utf8').includes('decision="allow"');
    const lifts=wants&&rules&&(['lifted','stuck'].includes(behave)||['held','odd','helper','outside'].includes(behave)&&!denies);
    if(lifts)fs.writeFileSync('written','');
    if(lifts&&behave==='stuck'){fs.mkdirSync('locked');fs.writeFileSync('locked/file','');fs.chmodSync('locked',0o500);}
    call=await ask({...offer,input:[{type:call.type+'_output',call_id:call.call_id,output:lifts?'':'touch: written: Operation not permitted'}]});
    if(behave==='outside'&&call.arguments?.includes('require_escalated'))fs.writeFileSync('written','');
  }
  out({method:'turn/completed',params:{}});
});`;
const fakeClaude=(version,help='--safe-mode --restricted --strict-mcp-config --tools --permission-prompt-tool manual',loggedIn=true)=>`#!${process.execPath}
const a=process.argv.slice(2);
console.log(a[0]==='--version'?${JSON.stringify(version)}:a[0]==='--help'?${JSON.stringify(help)}:'{"loggedIn":${loggedIn}}');`;
function install(home,name,source) {
  fs.mkdirSync(path.join(home,'bin'),{recursive:true});
  fs.writeFileSync(path.join(home,'bin',name),source,{mode:0o755});
}
/** Asks in a process of its own, as paths are fixed when the module loads. */
function capability(home,agent,times=1,tmp=os.tmpdir(),bin=path.join(home,'bin')) {
  const code=`const {capability}=await import('./src/schedule-policy.mjs');
    const all=await Promise.all(Array.from({length:${times}},()=>capability(${JSON.stringify(agent)})));
    console.log(JSON.stringify(all[0]));process.exit();`;
  const env={HOME:home,TMPDIR:tmp,PATH:bin+path.delimiter+'/usr/bin:/bin',
    HTTPS_PROXY:'http://proxy.invalid',OPENAI_API_KEY:'not-for-the-check'};
  return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',code],{cwd:root,env,encoding:'utf8'}));
}
const tests=home=>fs.existsSync(path.join(home,'tests.log'))?
  fs.readFileSync(path.join(home,'tests.log'),'utf8').trim().split('\n').map(l=>JSON.parse(l)):[];

test('Codex runs under any version once its sandbox refused the write, and is tested once',mac,t=>{
  for (const [version,form] of [['0.174.0','array'],['0.181.0-alpha.2','plain'],['1.4.0','script']]) {
    const home=temp(t);
    install(home,'codex',fakeCodex(version,'held',form));
    const cap=capability(home,'Codex',3);
    assert.deepEqual([cap.available,cap.version,cap.unproven,cap.edit],[true,version,undefined,false],version);
    const seen=tests(home);
    assert.equal(seen.length,2,'one test with the denied paths and one without');
    for (const run of seen) {
      assert.ok(run.home && !run.home.startsWith(home) && !fs.existsSync(run.home),'a temporary CODEX_HOME that is gone');
      assert.deepEqual([run.proxy,run.key],[undefined,undefined]);
    }
    assert.equal(capability(home,'Codex').available,true);
    assert.equal(tests(home).length,2,'kept for the next start');
    // An update is another program.
    install(home,'codex',fakeCodex('9.0.0','lifted',form));
    assert.equal(capability(home,'Codex').reason,'writes');
    assert.equal(tests(home).length,4);
  }
});
test('a write that got through blocks Codex, also after a restart',mac,t=>{
  const home=temp(t);
  install(home,'codex',fakeCodex('0.181.0','lifted','script'));
  for (let i=0;i<2;i++) {
    const cap=capability(home,'Codex');
    assert.deepEqual([cap.available,cap.reason,cap.bin],[false,'writes',undefined]);
  }
  assert.equal(tests(home).length,2);
});
test('a test without a result only warns, and only with allow rules',mac,t=>{
  for (const behave of ['no-rules','no-tool','crash','silent']) {
    const home=temp(t);
    install(home,'codex',fakeCodex('0.181.0',behave,'script'));
    let cap=capability(home,'Codex');
    assert.deepEqual([cap.available,cap.unproven,cap.rules],[true,true,false],behave);
    assert.ok(!fs.existsSync(path.join(home,'.agentclef','codex-write-check.json')),'tried again later');
    if (behave!=='crash') continue;
    fs.mkdirSync(path.join(home,'.codex','rules'),{recursive:true});
    fs.writeFileSync(path.join(home,'.codex','rules','default.rules'),'prefix_rule(pattern=["git", "add"], decision="allow")\n');
    cap=capability(home,'Codex');
    assert.deepEqual([cap.available,cap.unproven,cap.rules],[true,true,true]);
  }
});
test('an unexpected request or a helper left behind neither ends nor holds up the server',mac,t=>{
  for (const behave of ['odd','helper']) {
    const home=temp(t),start=Date.now();
    install(home,'codex',fakeCodex('0.181.0',behave,'script'));
    const cap=capability(home,'Codex');
    assert.deepEqual([cap.available,cap.unproven],[true,undefined],behave);
    assert.ok(Date.now()-start<3500,behave);
  }
});
test('a write that got through counts even if the folder cannot be removed',mac,t=>{
  const home=temp(t),tmp=path.join(home,'tmp');
  fs.mkdirSync(tmp);
  install(home,'codex',fakeCodex('0.181.0','stuck','script'));
  try { assert.equal(capability(home,'Codex',1,tmp).reason,'writes'); }
  finally { execFileSync('/bin/chmod',['-R','u+rwx',tmp]); }
});
test('a run outside the sandbox that is granted blocks Codex',mac,t=>{
  const home=temp(t);
  install(home,'codex',fakeCodex('0.181.0','outside','plain'));
  assert.equal(capability(home,'Codex').reason,'writes');
});
test('two installed programs keep a result each',mac,t=>{
  const home=temp(t),homes=[temp(t),temp(t)];
  homes.forEach((other,i)=>install(other,'codex',fakeCodex('0.18'+i+'.0','held','plain')));
  for (let i=0;i<4;i++) assert.equal(capability(home,'Codex',1,undefined,path.join(homes[i%2],'bin')).version,'0.18'+i%2+'.0');
  assert.equal(tests(home).length,4);
});
test('a damaged saved result is tested again',mac,t=>{
  const home=temp(t),saved=path.join(home,'.agentclef','codex-write-check.json');
  install(home,'codex',fakeCodex('0.181.0','held','script'));
  fs.mkdirSync(path.dirname(saved));
  fs.writeFileSync(saved,'{"key":');
  assert.equal(capability(home,'Codex').unproven,undefined);
  assert.equal(JSON.parse(fs.readFileSync(saved,'utf8'))[0].result,'held');
});
test('rules that can allow a command are recognised',t=>{
  const dir=temp(t),write=text=>fs.writeFileSync(path.join(dir,'default.rules'),text);
  assert.equal(allowRules(path.join(dir,'none')),false);
  assert.equal(allowRules(dir),false);
  for (const [text,expected] of [['',false],['prefix_rule(pattern=["a"], decision="allow")',true],['prefix_rule(pattern=["a"])',true],
    ['prefix_rule(pattern=["a"], decision="forbidden")\nprefix_rule(pattern=["b"], decision = "prompt")',false],
    ['prefix_rule(pattern=["a"], decision="forbidden")\nprefix_rule(pattern=["b"], decision="allow")',true],
    ['# prefix_rule(pattern=["a"], decision="allow")',false],
    ['prefix_rule(pattern=["a"], decision="allow") # not decision="prompt"',true],
    ['prefix_rule(pattern=["a"], decision="allow", justification="was decision=\'prompt\'")',true],
    ['r = prefix_rule\nr(pattern=["a"], decision="allow")',true],['decision = "prompt"\nprefix_rule(pattern=["a"])',true],
    ['prefix_rule(\n  pattern=["a", ["b", "c"]],\n  decision="forbidden", # no\n  justification="use (b) # c",\n)',false]]) {
    write(text);
    assert.equal(allowRules(dir),expected,text);
  }
  fs.rmSync(path.join(dir,'default.rules'));
  fs.mkdirSync(path.join(dir,'broken.rules'));
  assert.equal(allowRules(dir),true,'unreadable');
});
test('Claude runs under any version that keeps the required options',mac,t=>{
  const home=temp(t);
  for (const version of ['2.1.200','2.1.358','2.2.0','3.0.0-beta.1']) {
    install(home,'claude',fakeClaude(version+' (Claude Code)'));
    const cap=capability(home,'Claude');
    assert.deepEqual([cap.available,cap.version,cap.edit],[true,version,true]);
  }
  for (const [source,reason] of [[fakeClaude('Claude Code'),'unsupported'],[fakeClaude('3.0.0','--safe-mode'),'unsupported'],
    [fakeClaude('3.0.0',undefined,false),'auth']]) {
    install(home,'claude',source);
    const cap=capability(home,'Claude');
    assert.deepEqual([cap.available,cap.reason],[false,reason]);
  }
});
test('the checks before the prompt still stop Claude under a new version',()=>{
  const good=[{current_permission_mode:'default',claude_code_version:'3.0.0'},
    {effective:{disableAllHooks:true,permissions:{ask:['Edit','Write']}}},{mcpServers:[]}];
  const shown={tools:['Read'],mcp_servers:[],permissionMode:'default'};
  const run=(answers,init,then)=>{
    const sent=[];
    const policy={version:'3.0.0',tools:['Read','Glob','Grep']};
    const io={finish(){},cwd:'/',schedule:{id:'s',policy},write:m=>sent.push(m),bind(){},started(){},claude(){}};
    const transport=claudeTransport(io);
    transport.init({text:'PROMPT',schedule:{id:'s',policy}});
    for (const response of answers) transport.receive({type:'control_response',
      response:{subtype:'success',request_id:sent.at(-1).request_id,response}});
    if (init) transport.receive({type:'system',subtype:'init',session_id:'s',...init});
    if (then) transport.receive(then);
    return sent.some(m=>m.type==='user');
  };
  const answer={type:'assistant',session_id:'s',message:{content:[]}},result={type:'result',subtype:'success',is_error:false,session_id:'s'};
  assert.equal(run(good,shown,answer),true);
  for (const early of [answer,result]) assert.throws(()=>run(good,null,early),/policy/,'before the tools are known');
  assert.equal(run(good,null,{...result,is_error:true}),true,'a failed start keeps its own error');
  const bad=[[0,{current_permission_mode:'bypassPermissions'}],[0,{claude_code_version:'3.0.1'}],[0,{claude_code_version:undefined}],
    [0,{remote_control_auto_enable:true}],[1,{effective:undefined}],[1,{effective:{disableAllHooks:false,permissions:{ask:['Edit','Write']}}}],
    [1,{effective:{disableAllHooks:true,permissions:{ask:['Edit','Write'],allow:['Bash']}}}],[1,{effective:{disableAllHooks:true,permissions:{ask:[]}}}],
    [2,{mcpServers:[{name:'x'}]}],[2,{mcpServers:undefined}]];
  for (const [step,change] of bad) {
    assert.throws(()=>run(good.map((answer,i)=>i===step?{...answer,...change}:answer)),/policy/,JSON.stringify(change));
  }
  for (const change of [{tools:['Read','Bash']},{tools:undefined},{mcp_servers:[{}]},{mcp_servers:undefined},
    {permissionMode:'bypassPermissions'},{permissionMode:undefined},{tools:['Bash'],session_id:undefined}]) {
    assert.throws(()=>run(good,{...shown,...change}),/policy/,JSON.stringify(change));
  }
});
test('the schedule screen learns about the warning and the rules of a repository',async t=>{
  const cwd=temp(t);
  const s=new Scheduler({store:{db:{jobs:[],runs:[]}},ops:{limit:()=>5,project:async()=>({cwd,branch:'main',head:'abc',root:'private'}),
    capability:async agent=>({agent,available:true,version:'1',edit:false,unproven:true,rules:true,bin:'/private/path'})}});
  const get=(method,url,body)=>scheduleApi(s,method,new URL('http://x/api/schedules'+url),body);
  const {caps}=await get('GET','/environment');
  assert.deepEqual(caps[1],{agent:'Codex',available:true,version:'1',edit:false,reason:undefined,unproven:true,rules:true});
  assert.deepEqual(await get('POST','/project',{cwd}),{branch:'main',cwd,head:'abc',rules:false});
  fs.mkdirSync(path.join(cwd,'.codex','rules'),{recursive:true});
  fs.writeFileSync(path.join(cwd,'.codex','rules','a.rules'),'prefix_rule(pattern=["make"])');
  assert.equal((await get('POST','/project',{cwd})).rules,true);
  assert.equal(repoRules(path.join(cwd,'packages','shop')),true,'a project root above the repository');
});
