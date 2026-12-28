#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareReplace, replaceFile } from '../src/setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const LABEL = 'com.agentclef.dashboard';
const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const LOG_PATH = path.join(os.homedir(), 'Library', 'Logs', 'agentclef.log');

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildLaunchAgentPlist({
  nodePath = process.execPath,
  projectRoot = PROJECT_ROOT,
  port = Number(process.env.PORT || 4173),
  envPath = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  env = process.env,
  logPath = LOG_PATH,
} = {}) {
  const serverScript = path.join(projectRoot, 'src', 'server.mjs');
  const extra = ['CODEX_HOME', 'CLAUDE_HOME', 'CLAUDE_CONFIG_DIR', 'ANTIGRAVITY_HOME',
    'AGENTCLEF_SCHEDULE_LIMIT', 'AGENTCLEF_LOOKBACK_DAYS', 'AGENTCLEF_RESIDENT_MAX', 'AGENTCLEF_RESIDENT_IDLE_MINUTES']
    .filter(key => env[key])
    .map(key => `    <key>${key}</key>\n    <string>${xmlEscape(env[key])}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(serverScript)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>${port}</string>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
${extra}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

const xmlUnescape = (str) => str.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
};

/**
 * Compares the registered plist with this folder. `own` means it starts this folder's server.
 * `current` means nothing about it would need to change either: a Node.js that still exists
 * and the requested port. `error` says why it is unknown what the file starts.
 */
export function readRegistration({ plistPath = PLIST_PATH, projectRoot = PROJECT_ROOT, port = process.env.PORT } = {}) {
  let xml;
  let error;
  try {
    xml = fs.readFileSync(plistPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'none', own: false };
    throw err;
  }
  if (xml.startsWith('bplist')) { // the same settings, saved by another tool
    const result = spawnSync('plutil', ['-convert', 'xml1', '-o', '-', plistPath], { encoding: 'utf8' });
    xml = result.stdout || '';
    if (result.status !== 0) error = `plutil: ${result.error?.message || result.stderr.trim() || `exit code ${result.status}`}`;
  }
  const args = xml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] || '';
  const [node, server] = [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  const registeredPort = xml.match(/<key>PORT<\/key>\s*<string>(\d+)<\/string>/)?.[1];
  const own = Boolean(server) && real(server) === real(path.join(projectRoot, 'src', 'server.mjs'));
  const current = own && Boolean(node) && fs.existsSync(node)
    && Boolean(registeredPort) && (!port || String(port) === registeredPort);
  if (!server) error ||= 'no server is named in it';
  return { state: current ? 'current' : 'different', own, server, port: registeredPort, ...(error && { error }) };
}

function preview() {
  const { state, server, port, error } = readRegistration();
  console.log(state === 'none' ? '\n  This file would be created:' : '\n  This file would be replaced:');
  console.log(`     - ${PLIST_PATH}`);
  if (error) console.log(`       (what it starts now could not be read: ${error})`);
  else if (state !== 'none') console.log(`       (now starts ${server}, port ${port || 'unknown'})`);
  console.log('\n  macOS would start the dashboard now, at every login, and again if it stops.');
  console.log(`  Log file: ${LOG_PATH}`);
  console.log('\n  Contents:\n');
  console.log(`${buildLaunchAgentPlist().trimEnd().split('\n').map((line) => `     | ${line}`).join('\n')}\n`);
}

function launchctl(...args) {
  const { status, stdout, stderr, error } = spawnSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { status, stdout, error: error?.message || stderr.trim() };
}

// The running service, or null if launchd does not know it. Looked up in the full list,
// because how `launchctl list <label>` reports a missing service is not documented.
function service() {
  const result = launchctl('list');
  if (result.status !== 0) throw new Error(`launchctl list: ${result.error || `exit code ${result.status}`}`);
  const rows = result.stdout.split('\n').map((line) => line.split('\t')).filter((cells) => cells.length > 2 && cells[2] !== 'Label');
  // macOS always runs services of its own, so an empty list says nothing about this one.
  if (rows.length === 0) throw new Error('launchctl list: no services were listed');
  const row = rows.find((cells) => cells[2] === LABEL);
  return row ? { pid: /^\d+$/.test(row[0]) ? row[0] : null } : null;
}

const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Asks launchd after a change: { loaded: true | false }, or { unknown: why } after a second.
function isLoaded() {
  for (let tries = 1; ; tries += 1) {
    try {
      return { loaded: Boolean(service()) };
    } catch (err) {
      if (tries === 5) return { unknown: err.message };
      wait(200);
    }
  }
}

// load and unload can exit with 0 even though they failed, so launchd is asked afterwards.
// `problem` is why the service may not run, with `absent` if launchd says that it is not loaded.
// `error` is what load reported, which an earlier server that is still listed can hide.
function start(...flags) {
  const result = launchctl('load', ...flags, PLIST_PATH);
  const { loaded, unknown } = isLoaded();
  const failure = result.error || (result.status !== 0 && `exit code ${result.status}`);
  const error = failure && `launchctl load: ${failure}`;
  if (loaded) return { error };
  const listed = unknown || 'launchctl list does not show the dashboard';
  return { error, problem: error ? `${error} (${listed})` : listed, absent: !unknown };
}

const startCommand = () => `launchctl load -w '${PLIST_PATH.replace(/'/g, "'\\''")}'`;

// The one thing to say whenever it is not certain that the dashboard runs as registered.
const unsure = (why) => `${why}
     The dashboard may be stopped or stop soon, or run with other settings.
     To check: npm run autostart:status
     To start it: ${startCommand()}`;

// Starts the registered server again after a failure, and says how that went. Unless the earlier
// one is known to be gone (`stopped`), a service in the list may just be that one, stopping.
function startAgain(stopped, ...flags) {
  const { error, problem } = start(...flags);
  if (stopped && !error && !problem) return 'The dashboard was started again.';
  return unsure(problem || error || 'Whether it was started again could not be confirmed.');
}

// Returns once the service is gone, otherwise throws and says what may have become of it.
// Stopping may take a while, as the server ends its own processes first.
function stop(...flags) {
  const wasLoaded = Boolean(service()); // throws before anything changes if launchd cannot be asked
  const result = launchctl('unload', ...flags, PLIST_PATH);
  const deadline = Date.now() + (result.error ? 0 : 25000);
  while (true) {
    const { loaded, unknown } = isLoaded();
    if (unknown) throw new Error(`${unknown}${wasLoaded ? `\n     ${startAgain(false, ...flags)}` : ''}`);
    if (!loaded) return;
    if (Date.now() >= deadline) throw new Error(unsure(`launchctl unload: ${result.error || 'the service is still loaded'}`));
    wait(200);
  }
}

const orphan = () => new Error(`${PLIST_PATH} is missing, but the service is still loaded. To stop it: launchctl remove ${LABEL}`);

function install() {
  const prev = fs.existsSync(PLIST_PATH) ? fs.readFileSync(PLIST_PATH) : null; // bytes: it may be a binary plist
  const next = buildLaunchAgentPlist();
  const wasLoaded = Boolean(service());
  if (prev === null && wasLoaded) throw orphan();
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  // Throws while the server still runs if the file cannot be replaced.
  const replacement = prepareReplace(PLIST_PATH, prev, next);
  if (prev !== null) {
    try {
      stop();
    } catch (err) {
      replacement.discard();
      throw err;
    }
  }
  try {
    replacement.commit();
  } catch (err) {
    throw new Error(`${err.message}${wasLoaded ? `\n     ${startAgain(true)}` : ''}`);
  }
  const { error, problem, absent } = start('-w');
  if (error && problem) throw new Error(`${problem}\n     ${undoInstall({ prev, next, wasLoaded, absent })}`);
  if (problem) {
    console.log('\n  ⚠️ 자동 실행 등록 파일을 저장했지만, 대시보드가 실행 중인지는 확인하지 못했습니다.');
    console.log(`     - 이유:  ${problem}`);
    console.log('     - 확인:  npm run autostart:status');
    console.log(`     - 직접 시작:  ${startCommand()}`);
  } else {
    console.log(`\n  ✅ AgentClef 로그인 시 자동 실행이 등록되었습니다.`);
  }
  console.log(`     - Plist: ${PLIST_PATH}`);
  console.log(`     - Log:   ${LOG_PATH}`);
  console.log(`     - URL:   http://localhost:${process.env.PORT || 4173}\n`);
}

// Goes back to how it was, as a failed registration would still start at the next login.
// Returns what to tell. A new file is only deleted if launchd says that nothing runs from it.
function undoInstall({ prev, next, wasLoaded, absent }) {
  try {
    if (prev === null) {
      if (!absent) return `${unsure('The registration file was kept, because the dashboard may use it.')}\n     To remove it: npm run autostart:uninstall`;
      fs.rmSync(PLIST_PATH, { force: true });
      return 'The new registration file was removed.';
    }
    replaceFile(PLIST_PATH, next, prev);
  } catch (err) {
    return unsure(`The previous state could not be restored: ${err.message}`);
  }
  const restored = 'The previous registration file was restored.';
  if (wasLoaded) return `${restored}\n     ${startAgain(absent)}`;
  return absent ? restored : unsure(restored);
}

// Also releases a registration of another folder: that folder may be gone already, and this
// is then the only command left to do it. teardown passes --own and leaves such a one alone.
function uninstall({ ownOnly }) {
  const { state, own, server, error } = readRegistration();
  if (state === 'none') {
    if (service()) throw orphan();
    console.log('\n  ℹ️ 등록된 AgentClef 자동 실행 설정이 없습니다.\n');
    return;
  }
  if (ownOnly && error) {
    throw new Error(`Login autostart was left as it is, because it could not be checked whether it belongs to this folder.\n     - ${PLIST_PATH}\n     - ${error}\n     To remove it anyway: npm run autostart:uninstall`);
  }
  if (ownOnly && !own) {
    console.log('\n  ℹ️ Login autostart was left as it is, because it belongs to another folder:');
    console.log(`     - ${server}`);
    console.log('     To remove it anyway: npm run autostart:uninstall\n');
    return;
  }
  fs.accessSync(path.dirname(PLIST_PATH), fs.constants.W_OK); // or the file would outlive the server
  stop('-w'); // throws if it still runs, so that the file is not deleted under a running server
  fs.unlinkSync(PLIST_PATH);
  console.log(`\n  🗑️ AgentClef 자동 실행 등록을 해제했습니다 (${PLIST_PATH}).`);
  if (error) console.log(`     - 어느 폴더의 등록이었는지는 확인하지 못했습니다: ${error}`);
  else if (!own) console.log(`     - 다른 폴더의 등록이었습니다: ${server}`);
  console.log('');
}

// Whether the process that launchd started is the one listening on the port. Throws if lsof
// cannot tell: without a match it exits with 1 and prints nothing.
function serving(port) {
  const pid = service()?.pid;
  if (!pid) return false;
  const { status, stderr, error } = spawnSync('lsof', ['-nP', '-a', '-p', pid, `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
    { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', env: { ...process.env, PATH: `${process.env.PATH || ''}:/usr/sbin` } });
  if (status === 0) return true;
  if (status === 1 && !stderr.trim()) return false;
  throw new Error(`lsof: ${error?.message || stderr.trim() || `exit code ${status}`}`);
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('macOS(darwin) 환경에서만 launchd 자동 실행을 지원합니다.');
    process.exit(1);
  }

  const action = (process.argv[2] || 'status').toLowerCase();

  // For install.sh: "none", "orphan" (no file, but still loaded), "different", or "current <port>".
  if (action === 'check') {
    const { state, port } = readRegistration();
    if (state === 'none' && service()) console.log('orphan');
    else console.log(state === 'current' ? `${state} ${port}` : state);
  } else if (action === 'loaded' || action === 'serving') { // 0 yes, 1 no, 2 cannot tell
    // If launchd cannot be asked and there is no file either, there is no server to warn about.
    const cannotTell = action === 'loaded' && !fs.existsSync(PLIST_PATH) ? 1 : 2;
    try {
      process.exitCode = (action === 'loaded' ? service() : serving(process.argv[3])) ? 0 : 1;
    } catch {
      process.exitCode = cannotTell;
    }
  } else if (action === 'preview') {
    preview();
  } else if (action === 'restart') {
    // Runs updated code without touching the registration. No -w: a disabled one stays disabled.
    stop();
    const { error, problem, absent } = start();
    if (problem && (error || absent)) throw new Error(unsure(problem));
    if (problem) console.log(`  ⚠️ ${unsure(problem)}`);
  } else if (action === 'install') {
    install();
  } else if (action === 'uninstall') {
    uninstall({ ownOnly: process.argv.includes('--own') });
  } else {
    console.log(`\n  🎼 AgentClef 자동 실행 상태`);
    console.log(`     - 등록 파일: ${fs.existsSync(PLIST_PATH) ? `있음 (${PLIST_PATH})` : '없음'}`);
    console.log(`     - 실행 상태: ${service() ? '활성 (launchd 로드됨)' : '비활성'}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`\n  ❌ AgentClef autostart: ${err.message}\n`);
    process.exitCode = 1;
  }
}
