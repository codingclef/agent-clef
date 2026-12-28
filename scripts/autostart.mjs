#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

/**
 * Compares the registered plist with this folder. `current` means nothing about it would
 * need to change: same server file, a Node.js that still exists, and the requested port.
 */
export function readRegistration({ plistPath = PLIST_PATH, projectRoot = PROJECT_ROOT, port = process.env.PORT } = {}) {
  let xml;
  try {
    xml = fs.readFileSync(plistPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { state: 'none' };
    throw err;
  }
  const args = xml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] || '';
  const [node, server] = [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  const registeredPort = xml.match(/<key>PORT<\/key>\s*<string>(\d+)<\/string>/)?.[1];
  const current = server === path.join(projectRoot, 'src', 'server.mjs')
    && Boolean(node) && fs.existsSync(node)
    && Boolean(registeredPort) && (!port || String(port) === registeredPort);
  return { state: current ? 'current' : 'different', server, port: registeredPort };
}

function preview() {
  const { state, server, port } = readRegistration();
  console.log(state === 'none' ? '\n  This file would be created:' : '\n  This file would be replaced:');
  console.log(`     - ${PLIST_PATH}`);
  if (state !== 'none') console.log(`       (now starts ${server || 'an unknown program'}, port ${port || 'unknown'})`);
  console.log('\n  macOS would start the dashboard now, at every login, and again if it stops.');
  console.log(`  Log file: ${LOG_PATH}`);
  console.log('\n  Contents:\n');
  console.log(`${buildLaunchAgentPlist().trimEnd().split('\n').map((line) => `     | ${line}`).join('\n')}\n`);
}

function runLaunchctl(args) {
  try {
    return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return String(err.stderr || err.message || '');
  }
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('macOS(darwin) 환경에서만 launchd 자동 실행을 지원합니다.');
    process.exit(1);
  }

  const action = (process.argv[2] || 'status').toLowerCase();

  // For install.sh: "none", "different", or "current <port>".
  if (action === 'check') {
    const { state, port } = readRegistration();
    console.log(state === 'current' ? `${state} ${port}` : state);
    return;
  }

  if (action === 'preview') {
    preview();
    return;
  }

  // Runs updated code without touching the registration. No -w: a disabled one stays disabled.
  if (action === 'restart') {
    runLaunchctl(['unload', PLIST_PATH]);
    runLaunchctl(['load', PLIST_PATH]);
    return;
  }

  if (action === 'install') {
    fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    // Unload existing if present
    if (fs.existsSync(PLIST_PATH)) {
      runLaunchctl(['unload', PLIST_PATH]);
    }
    fs.writeFileSync(PLIST_PATH, buildLaunchAgentPlist(), 'utf8');
    runLaunchctl(['load', '-w', PLIST_PATH]);
    console.log(`\n  ✅ AgentClef 로그인 시 자동 실행이 등록되었습니다.`);
    console.log(`     - Plist: ${PLIST_PATH}`);
    console.log(`     - Log:   ${LOG_PATH}`);
    console.log(`     - URL:   http://localhost:${process.env.PORT || 4173}\n`);
    return;
  }

  if (action === 'uninstall') {
    if (fs.existsSync(PLIST_PATH)) {
      runLaunchctl(['unload', '-w', PLIST_PATH]);
      fs.unlinkSync(PLIST_PATH);
      console.log(`\n  🗑️ AgentClef 자동 실행 등록을 해제했습니다 (${PLIST_PATH}).\n`);
    } else {
      console.log('\n  ℹ️ 등록된 AgentClef 자동 실행 설정이 없습니다.\n');
    }
    return;
  }

  // status
  const installed = fs.existsSync(PLIST_PATH);
  const loaded = runLaunchctl(['list']).includes(LABEL);
  console.log(`\n  🎼 AgentClef 자동 실행 상태`);
  console.log(`     - 등록 파일: ${installed ? `있음 (${PLIST_PATH})` : '없음'}`);
  console.log(`     - 실행 상태: ${loaded ? '활성 (launchd 로드됨)' : '비활성'}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
