import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { allowRules, codexWrites } from './codex-write-check.mjs';

const exec=promisify(execFile);
export const readProfile='agentclef-scheduled';
const disabled=['hooks','plugins','apps','multi_agent','multi_agent_v2','in_app_browser','shell_snapshot',
  'skill_mcp_dependency_install','remote_plugin','web_search_request','mcp_connection_sharing'];
// An "always allow" rule in ~/.codex/rules or the repository runs its command outside a plain
// read-only sandbox. Codex keeps the sandbox when the profile also denies reads, so the denied
// paths below are what makes read-only hold. Codex does not report whether it does, so each
// installed version is tested with a real write: see `codexWrites`.
const codexHome=process.env.CODEX_HOME || path.join(os.homedir(),'.codex');
const denied=[path.join(codexHome,'auth.json'),path.join(os.homedir(),'.ssh')];
const access=paths=>'permissions.'+readProfile+'.filesystem={'+
  [':root',...paths].map((p,i)=>JSON.stringify(p)+'='+(i?'"deny"':'"read"')).join(',')+'}';
const shellPath='/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';
export const codexArgs=['app-server','--listen','stdio://','-c','web_search="disabled"','-c','notify=[]',
  '-c',access(denied),'-c','permissions.'+readProfile+'.network.enabled=false',
  '-c','default_permissions="'+readProfile+'"',
  '-c','shell_environment_policy.inherit="none"','-c','shell_environment_policy.set={PATH="'+shellPath+'"}',
  '-c','allow_login_shell=false',
  ...disabled.flatMap(key=>['--disable',key])];
// The same without the denied paths, where an allow rule does lift the sandbox.
export const plainArgs=codexArgs.map(arg=>arg===access(denied)?access([]):arg);
export const claudeArgs=['--safe-mode','--restricted','--disable-slash-commands','--strict-mcp-config',
  '--settings','{"disableAllHooks":true,"permissions":{"ask":["Edit","Write"]}}','--permission-mode','manual'];
export function reject(code) { throw Object.assign(new Error(code),{code,statusCode:409}); }
const safeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(GIT_|CODEX_EXEC_SERVER_|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|NODE_OPTIONS|BASH_ENV|ENV$|ZDOTDIR|CDPATH)/.test(key)));

function find(name) {
  for (const dir of [...(process.env.PATH||'').split(path.delimiter),path.join(os.homedir(),'.local','bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin']) {
    if (!path.isAbsolute(dir)) continue;
    const f=path.join(dir,name);
    try {
      fs.accessSync(f,fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch { /* try the next absolute location */ }
  }
  return null;
}
function stamp(file) {
  const stat=fs.statSync(file);
  if (stat.isDirectory()) return stat.dev+':'+stat.ino;
  return [stat.dev,stat.ino,stat.mtimeMs,stat.size].join(':');
}
// No version numbers are listed here. Claude reports its effective mode, permissions, hooks, MCP
// servers and tools, and every run checks them before the prompt is sent. Codex is tested instead.
export async function capability(agent) {
  const bin=find(agent.toLowerCase());
  const result={agent,available:false,edit:false};
  if (process.platform!=='darwin') return {...result,reason:'platform'};
  if (!bin) return {...result,reason:'missing'};
  const opts={cwd:os.homedir(),timeout:6000,killSignal:'SIGKILL',maxBuffer:262144,env:safeEnv()};
  try {
    const claude=agent==='Claude';
    const mark=stamp(bin);
    const {stdout}=await exec(bin,['--version'],opts);
    result.version=stdout.match(/\d+\.\d+\.\d+[-+.\w]*/)?.[0];
    // Without it, the version that Claude reports at the start of a run has nothing to match.
    if (!result.version) return {...result,reason:'unsupported'};
    const help=await exec(bin,claude?['--help']:['app-server','--help'],opts);
    const flags=claude?['--safe-mode','--restricted','--strict-mcp-config','--tools','--permission-prompt-tool','manual']:['--listen','--disable'];
    if (!flags.every(flag=>(help.stdout+help.stderr).includes(flag))) return {...result,reason:'unsupported'};
    if (claude && ['/Library/Application Support/ClaudeCode/managed-settings.json',
        '/Library/Application Support/ClaudeCode/managed-settings.d','/Library/Managed Preferences/com.anthropic.claudecode.plist'].some(f=>fs.existsSync(f))) {
      return {...result,reason:'policy'};
    }
    try {
      const auth=await exec(bin,claude?['auth','status','--json']:['login','status'],opts);
      if (claude && !JSON.parse(auth.stdout).loggedIn) return {...result,reason:'auth'};
    } catch { return {...result,reason:'auth'}; }
    if (!claude) {
      const writes=await codexWrites({bin,version:result.version,stamp:mark,args:codexArgs,plain:plainArgs,env:opts.env});
      if (writes==='open') return {...result,reason:'writes'};
      // Only a warning, and only where a rule could make use of it.
      if (writes!=='held') Object.assign(result,{unproven:true,rules:[codexHome,'/etc/codex'].some(dir=>allowRules(path.join(dir,'rules')))});
    }
    return {...result,available:true,edit:claude,bin,stamp:mark};
  } catch { return {...result,reason:'unsupported'}; }
}
export function installed() {
  return {git:!!find('git'),python:!!find('python3'),zone:Intl.DateTimeFormat().resolvedOptions().timeZone};
}

async function git(cwd,...args) {
  try {
    return (await exec('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
      '-c','submodule.recurse=false',...args],{cwd,env:{...safeEnv(),GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'},
      encoding:'utf8',timeout:15000,killSignal:'SIGKILL',maxBuffer:64*1024*1024})).stdout.trim();
  } catch { reject('git'); }
}
export async function project(folder) {
  if (typeof folder!=='string' || !path.isAbsolute(folder) || /[\r\n\0]/.test(folder)) reject('folder');
  try {
    const cwd=fs.realpathSync(folder);
    const [top,common,branch,head,gitDir] = await Promise.all([
      git(cwd,'rev-parse','--show-toplevel'),git(cwd,'rev-parse','--git-common-dir'),
      git(cwd,'symbolic-ref','--short','HEAD'),git(cwd,'rev-parse','--verify','HEAD^{commit}'),
      git(cwd,'rev-parse','--absolute-git-dir'),
    ]);
    if (cwd!==fs.realpathSync(top)) reject('folder');
    const root=fs.realpathSync(path.resolve(cwd,common));
    const st=fs.statSync(root);
    return {cwd,root,branch,head,gitDir,identity:st.dev+':'+st.ino};
  } catch (err) { reject(err.statusCode ? err.code : 'folder'); }
}
// Codex can be set to look for a project above the Git root, so the parent folders count too.
export const repoRules=cwd=>allowRules(path.join(cwd,'.codex','rules')) || (path.dirname(cwd)!==cwd && repoRules(path.dirname(cwd)));
export async function verifyProject(job) {
  const p=await project(job.cwd);
  if (['cwd','root','branch','identity'].some(k=>job[k]!==p[k])) reject('changed');
  return p;
}
export function treePlan(id) {
  return {cwd:path.join(os.homedir(),'.agentclef','worktrees','scheduled',id),branch:'agentclef/schedule-'+id};
}
// A checkout must not start external filter programs. Configured filters (git-lfs is often global)
// only matter when this commit uses them; the returned options switch the unused ones off.
export async function editable(cwd,commit) {
  const keys=(await git(cwd,'config','--name-only','--list')).split('\n');
  if (keys.some(k=>/^(core\.(attributesfile|sparsecheckout)|submodule\..+\.|extensions\.partialclone)/i.test(k))) reject('filter');
  const filters=[...new Set(keys.map(k=>k.match(/^filter\.(.+)\.[^.]+$/i)?.[1]).filter(Boolean))];
  if (!filters.length) return [];
  if (filters.some(name=>name.includes('='))) reject('filter');
  const info=path.resolve(cwd,await git(cwd,'rev-parse','--git-path','info/attributes'));
  const shared=path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(),'.config'),'git','attributes');
  if ([info,shared].some(f=>fs.existsSync(f) && /\bfilter\b/.test(fs.readFileSync(f,'utf8')))) reject('filter');
  const files=(await git(cwd,'ls-tree','-r','-z','--name-only',commit)).split('\0')
    .filter(f=>path.posix.basename(f)==='.gitattributes');
  for (const f of files) if (/\bfilter\b/.test(await git(cwd,'cat-file','blob',commit+':'+f))) reject('filter');
  return filters.flatMap(name=>['smudge=','clean=','process=','required=false'].flatMap(v=>['-c','filter.'+name+'.'+v]));
}
export async function worktree(job,run,guard) {
  const p=await verifyProject(job);
  if (p.head!==run.commit) reject('changed');
  const off=await editable(job.cwd,run.commit);
  const dir=path.join(os.homedir(),'.agentclef','worktrees','scheduled');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const {cwd,branch}=treePlan(run.id);
  if (fs.existsSync(cwd) || fs.realpathSync(dir)!==dir) reject('changed');
  guard();
  await git(job.cwd,...off,'worktree','add','-b',branch,cwd,run.commit);
  return {cwd,branch};
}
export function safeEdit(cwd,file) {
  if (!file || typeof file!=='string' || !path.isAbsolute(file)) return false;
  if (file.split(path.sep).includes('..') || path.normalize(file)!==file || !fs.existsSync(cwd) ||
      fs.realpathSync(cwd)!==cwd || !fs.statSync(cwd).isDirectory()) return false;
  const rel=path.relative(cwd,file);
  if (!rel || rel.startsWith('..') || /[\0\r\n]/.test(file)) return false;
  let at=cwd;
  for (const part of rel.split(path.sep)) {
    if (/^\.(git|claude|codex|mcp\.json|agentclef)$/i.test(part)) return false;
    at=path.join(at,part);
    const st=fs.lstatSync(at,{throwIfNoEntry:false});
    if (st && (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink!==1)))) return false;
  }
  return true;
}

// Inspect configuration only. No thread, tool invocation or prompt is created by this process.
async function codexServers(bin,cwd,env) {
  const child=spawn(bin,codexArgs,{cwd,env,stdio:['pipe','pipe','ignore']});
  let servers;
  const timeout=setTimeout(()=>child.kill('SIGKILL'),6000);
  await new Promise(resolve=>{
    child.on('error',resolve).once('exit',resolve);
    child.stdin.on('error',()=>{});
    const send=o=>child.stdin.write(JSON.stringify(o)+'\n');
    createInterface({input:child.stdout}).on('line',line=>{
      try {
        const {id,result,error}=JSON.parse(line);
        if (error) child.kill();
        else if (id===1) {
          send({method:'initialized'});
          send({id:2,method:'config/read',params:{cwd}});
        } else if (id===2) {
          servers=Object.keys(result.config.mcp_servers||{});
          child.kill();
        }
      } catch { child.kill(); }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'agentclef',version:'0.1.0'}}});
  });
  clearTimeout(timeout);
  child.stdin.destroy();
  child.stdout.destroy();
  if (!servers || servers.some(s=>!/^[-a-z0-9_]+$/i.test(s))) reject('policy');
  return servers;
}
export async function launchPolicy(job,run) {
  const cap=await capability(job.agent);
  if (!cap.available || (job.mode==='edit' && !cap.edit)) reject(cap.reason || 'unsupported');
  const env=safeEnv();
  const {bin,version}=cap;
  const tools=['Read','Glob','Grep',...(job.mode==='edit'?['Edit','Write']:[])];
  const args=job.agent==='Claude' ? [...claudeArgs,'--session-id',run.id,'--tools',tools.join(',')] :
    [...codexArgs,...(await codexServers(bin,run.cwd,env)).flatMap(s=>['-c','mcp_servers.'+s+'.enabled=false'])];
  let roots=[];
  return {bin,version,args,env,tools,unproven:Boolean(cap.unproven && (cap.rules || repoRules(run.cwd))),
    async capture() {
      const original=await verifyProject(job);
      const projects=[original];
      if (job.mode==='edit') {
        const p=await project(run.cwd);
        if (p.cwd!==run.cwd || p.branch!==run.workBranch || p.root!==job.root || p.head!==run.commit) reject('changed');
        projects.push(p);
      }
      roots=projects.map(p=>{
        const st=fs.statSync(p.cwd);
        return {...p,dev:st.dev,ino:st.ino,marker:stamp(path.join(p.cwd,'.git'))};
      });
    },
    verify(){
      if (!roots.length || stamp(bin)!==cap.stamp) reject('changed');
      for (const p of roots) {
        const st=fs.statSync(p.cwd);
        const root=fs.statSync(p.root);
        if (fs.realpathSync(p.cwd)!==p.cwd || st.dev!==p.dev || st.ino!==p.ino ||
            root.dev+':'+root.ino!==p.identity || stamp(path.join(p.cwd,'.git'))!==p.marker ||
            fs.readFileSync(path.join(p.gitDir,'HEAD'),'utf8').trim()!=='ref: refs/heads/'+p.branch) reject('changed');
      }
    }};
}
export function checkCodexConfig(config) {
  if (!config || disabled.some(key=>config.features?.[key]!==false) ||
      config.web_search!=='disabled' || config.notify?.length ||
      Object.values(config.mcp_servers||{}).some(s=>s.enabled!==false)) reject('policy');
}
