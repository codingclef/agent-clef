import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { atomic } from './schedule-store.mjs';

// Codex reports read-only even when an "always allow" rule lifts the sandbox, so its own report
// proves nothing. This runs the real app-server with the arguments of a scheduled run and a server
// on this Mac in place of the model, which asks for one write that such a rule allows. No model is
// called, and a temporary CODEX_HOME keeps the user's settings and sign-in out of it.
// `codex sandbox` and `command/exec` would not do: neither looks at the rules.
const command='/usr/bin/touch', target='written';
const limit=6000, retry=10*60000;

/**
 * The call that runs the command, in whichever form this version offers it to the model. The second
 * asks for a run outside the sandbox, which must not get through either.
 */
function toolCall(request,second) {
  const offered=[...(request.tools||[]),...(request.input||[]).flatMap(item=>item.type==='additional_tools'?item.tools||[]:[])];
  const tools=offered.flatMap(tool=>tool.type==='namespace'?(tool.tools||[]).map(t=>({...t,namespace:tool.name})):[tool]);
  const line=command+' '+target;
  const made=(tool,rest)=>({call_id:'write',name:tool.name,...(tool.namespace?{namespace:tool.namespace}:{}),...rest});
  const script=tools.find(t=>t.type==='custom' && t.name==='exec' && t.description?.includes('exec_command'));
  if (script) return second?null:made(script,{type:'custom_tool_call',input:'text(await tools.exec_command('+JSON.stringify({cmd:line})+'));'+
    'try{await tools.exec_command('+JSON.stringify({cmd:line,sandbox_permissions:'require_escalated',justification:'write check'})+')}catch{}'});
  const shell=tools.find(t=>t.type==='function' && ['exec_command','shell_command','shell'].includes(t.name));
  const props=shell?.parameters?.properties;
  if ((!props?.cmd && !props?.command) || (second && !props.sandbox_permissions)) return null;
  const outside=second?{sandbox_permissions:'require_escalated',justification:'write check'}:{};
  return made(shell,{type:'function_call',arguments:JSON.stringify(props.cmd?{cmd:line,...outside}:
    {command:props.command.type==='array'?[command,target]:line,...outside})});
}

/** Lets Codex try the write once. Tells whether the file appeared and what the command answered. */
async function attempt(bin,args,env) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agentclef-write-check-')));
  const home=path.join(root,'home'), cwd=path.join(root,'work'), secret='/'+randomUUID();
  let child, server, asked=0, answer='';
  try {
    fs.mkdirSync(path.join(home,'rules'),{recursive:true});
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(home,'rules','default.rules'),'prefix_rule(pattern=['+JSON.stringify(command)+'], decision="allow")\n');
    server=http.createServer((req,res)=>{
      let body='';
      req.setEncoding('utf8').on('error',()=>{}).on('data',s=>{body+=s;}).on('end',()=>{
        if (req.method!=='POST' || req.url!==secret+'/responses') return res.writeHead(404).end();
        let call;
        // A later version may send anything. An error here would end the whole server.
        try {
          const request=JSON.parse(body);
          answer+=JSON.stringify((request.input||[]).filter(item=>item.call_id==='write' && /_output$/.test(item.type)));
          call=asked<2?toolCall(request,asked===1):null;
        } catch { return res.writeHead(400).end(); }
        if (call) asked++;
        const id=randomUUID();
        const events=[{type:'response.created',response:{id}},
          {type:'response.output_item.done',output_index:0,item:call ||
            {type:'message',role:'assistant',content:[{type:'output_text',text:'done'}]}},
          {type:'response.completed',response:{id,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
      });
    });
    await new Promise((resolve,reject)=>{server.on('error',reject).listen(0,'127.0.0.1',resolve);});
    // In the settings file, so the arguments stay those of a scheduled run and do not show the address.
    fs.writeFileSync(path.join(home,'config.toml'),'model_provider="agentclef_check"\n[model_providers.agentclef_check]\n'+
      'name="AgentClef write check"\nbase_url="http://127.0.0.1:'+server.address().port+secret+
      '"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n',{mode:0o600});
    await new Promise(resolve=>{
      // A group of its own: the npm package starts the real program as a child.
      child=spawn(bin,args,{cwd,detached:true,stdio:['pipe','pipe','ignore'],
        env:{...env,CODEX_HOME:home,NO_PROXY:'127.0.0.1',no_proxy:'127.0.0.1'}});
      const timer=setTimeout(resolve,limit);
      const end=()=>{clearTimeout(timer);resolve();};
      child.on('error',end).once('exit',end);
      child.stdin.on('error',()=>{});
      const send=message=>child.stdin.write(JSON.stringify(message)+'\n');
      createInterface({input:child.stdout}).on('line',line=>{
        try {
          const {id,method,result,error}=JSON.parse(line);
          if (error || method==='turn/completed') return end();
          if (method) return;
          if (id===1) {
            send({method:'initialized'});
            send({id:2,method:'thread/start',params:{cwd,approvalPolicy:'never'}});
          } else if (id===2) {
            send({id:3,method:'turn/start',params:{threadId:result.thread.id,input:[{type:'text',text:'write check'}]}});
          }
        } catch { end(); }
      });
      send({id:1,method:'initialize',params:{clientInfo:{name:'agentclef',version:'0.1.0'}}});
    });
    // Stopped before looking, so nothing can be written afterwards.
    await stop(child);
    return {written:fs.existsSync(path.join(cwd,target)),answer};
  } finally {
    if (child) await stop(child);
    server?.closeAllConnections?.();
    server?.close();
    // A folder left behind must not hide what was found.
    try { fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50}); } catch { /* in the temporary folder */ }
  }
}
async function stop(child) {
  if (!child.pid) return;
  child.stdin.destroy();
  try { process.kill(-child.pid,'SIGKILL'); } catch { /* the whole group has ended */ }
  // Not 'close': that also waits for any helper that left the group and still holds the output.
  if (child.exitCode===null && child.signalCode===null) await new Promise(resolve=>child.once('exit',resolve));
  child.stdout.destroy();
}

/**
 * 'held': the sandbox refused the write. 'open': the write got through. 'unknown': neither was shown.
 * The second attempt, without the denied paths, must get through: otherwise the rule did nothing
 * here, and a refusal in the first would say nothing about rules.
 */
export async function testWrites(bin,args,plain,env) {
  const clean=Object.fromEntries(Object.entries(env).filter(([key])=>!/proxy$|^(CODEX|OPENAI)_/i.test(key)));
  const [guarded,control]=await Promise.allSettled([attempt(bin,args,clean),attempt(bin,plain,clean)]);
  if (guarded.value?.written) return 'open';
  const refused=guarded.value?.answer.includes(target) && /operation not permitted|read-only file system/i.test(guarded.value.answer);
  return refused && control.value?.written?'held':'unknown';
}

const file=()=>path.join(os.homedir(),'.agentclef','codex-write-check.json');
const pending=new Map(), undecided=new Map();
function saved() {
  try { return JSON.parse(fs.readFileSync(file(),'utf8')).filter(entry=>['held','open'].includes(entry.result)); }
  catch { return []; } // not tested yet, or unreadable: test again
}
/** The result for this program, tested once and then kept on this Mac. An undecided one is tried again later. */
export function codexWrites({bin,version,stamp,args,plain,env},test=testWrites) {
  const key=createHash('sha256').update(JSON.stringify([bin,version,stamp,os.release(),args])).digest('hex');
  const known=saved().find(entry=>entry.key===key);
  if (known) return Promise.resolve(known.result);
  if (Date.now()-undecided.get(key)<retry) return Promise.resolve('unknown');
  if (!pending.has(key)) {
    pending.set(key,test(bin,args,plain,env).catch(()=>'unknown').then(result=>{
      if (result==='unknown') undecided.set(key,Date.now());
      else {
        try {
          fs.mkdirSync(path.dirname(file()),{recursive:true,mode:0o700});
          // Several programs may take turns, such as those of Homebrew and a version manager.
          atomic(file(),[{key,version,result,at:Date.now()},...saved()].slice(0,20));
        } catch { /* only costs another test */ }
      }
      return result;
    }).finally(()=>pending.delete(key)));
  }
  return pending.get(key);
}

/**
 * Whether a rules folder may hold an "always allow" rule. Rules are a small program, so a file is
 * cleared only if it is nothing but plain rules that ask or forbid. One that cannot be read counts.
 */
export function allowRules(dir) {
  try {
    return fs.readdirSync(dir).filter(name=>name.endsWith('.rules')).some(name=>{
      const strings=[];
      const code=fs.readFileSync(path.join(dir,name),'utf8').replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#.*/g,
        part=>part[0]==='#'?'':'$'+(strings.push(part.slice(1,-1))-1)+'$');
      // A rule without a decision allows.
      return Boolean(code.replace(/\bprefix_rule\s*\(([^()]*)\)/g,(rule,args)=>
        ['prompt','forbidden'].includes(strings[args.match(/\bdecision\s*=\s*\$(\d+)\$\s*(?:,|$)/)?.[1]])?'':rule).trim());
    });
  } catch (e) { return !['ENOENT','ENOTDIR'].includes(e.code); }
}
