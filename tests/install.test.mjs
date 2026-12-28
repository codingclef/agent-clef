// Runs the real installer against a throwaway HOME. launchctl and open are fakes that only log.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRegistration } from '../scripts/autostart.mjs';
import { RULE_BLOCKS } from '../src/setup.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const mac = process.platform === 'darwin';
const which = (name) => spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
const noPty = !which('python3') && 'python3 is needed to open a terminal';
const windows = process.platform === 'win32';
const MINE = '# My rules\n\n- keep this\n';

// Gives the command its own terminal and answers each [y/N] question in turn.
const PTY = `import os,pty,sys
answers=sys.argv[1].split(',')
pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[2],sys.argv[2:])
seen=b''
while True:
    try: data=os.read(fd,4096)
    except OSError: break
    if not data: break
    os.write(1,data)
    seen+=data
    while b'[y/N] ' in seen:
        seen=seen.split(b'[y/N] ',1)[1]
        os.write(fd,(answers.pop(0) if answers else '').encode()+b'\\n')
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))`;

function sandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "Agent Clef 설치's ")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const repo = path.join(base, 'repo');
  const app = path.join(home, '.agentclef', 'app');
  for (const dir of [bin, path.join(home, '.codex'), path.join(home, '.claude')]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['launchctl', 'open']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$HOME/calls.log"\n`, { mode: 0o755 });
  }
  for (const name of ['node', 'npm', 'git']) fs.symlinkSync(name === 'node' ? process.execPath : which(name), path.join(bin, name));
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), MINE);

  // Only what is listed here reaches the installer, so no real CODEX_HOME and the like.
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: 'en_US.UTF-8', AGENTCLEF_REPO_URL: repo, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['src', 'scripts', 'package.json']) fs.cpSync(path.join(ROOT, name), path.join(repo, name), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'test');

  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  return {
    base, home, repo, app, env,
    plist: path.join(home, 'Library', 'LaunchAgents', 'com.agentclef.dashboard.plist'),
    claude: () => read(path.join(home, '.claude', 'CLAUDE.md')),
    codex: () => read(path.join(home, '.codex', 'AGENTS.md')),
    calls: () => read(path.join(home, 'calls.log')) || '',
    // clone: run the file in an existing clone. Otherwise pipe it into bash like curl does.
    install({ answers, clone = false, vars = {} } = {}) {
      const script = path.join(repo, 'scripts', 'install.sh');
      const command = clone ? ['bash', script] : ['bash', '-c', 'cat "$0" | bash', script];
      return run(answers ? ['python3', '-c', PTY, answers.join(','), ...command] : command, { cwd: base, env: { ...env, ...vars } });
    },
    npm: (script, cwd) => run(['npm', 'run', script], { cwd, env }),
  };
}

// detached starts a new session, which has no terminal.
function run([file, ...args], options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out: out.replace(/\r\n/g, '\n') }));
  });
}

// Stands in for the dashboard that launchd would have started.
async function dashboard(t) {
  const server = http.createServer((req, res) => res.end('<title>AgentClef</title>'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return String(server.address().port);
}

// Every test has its own HOME and repository, so they can run side by side.
describe('install.sh', { concurrency: 4 }, () => {
  test('piped install without a terminal changes nothing global and says how to continue', { skip: windows }, async (t) => {
    const box = sandbox(t);
    const { code, out } = await box.install();
    assert.equal(code, 0, out);
    assert.ok(fs.existsSync(path.join(box.app, 'src', 'server.mjs')));
    assert.equal(box.claude(), MINE);
    assert.equal(box.codex(), null);
    assert.equal(fs.existsSync(box.plist), false);
    assert.equal(box.calls(), '');
    assert.doesNotMatch(out, /is running/);
    assert.match(out, /No terminal to ask on/);
    assert.ok(out.includes(path.join(box.home, '.claude', 'CLAUDE.md')));
    assert.ok(out.includes('| ## AgentClef Status Reporting'));
    for (const command of ['npm run setup', 'npm start', ...(mac ? ['npm run autostart:install'] : [])]) assert.ok(out.includes(`&& ${command}`), command);
    // The printed command survives the space, Korean and quote in the path.
    const cd = out.match(/^ +(cd '.*') && npm start$/m)[1];
    assert.equal(execFileSync('bash', ['-c', `${cd} && pwd`], { encoding: 'utf8' }).trim(), box.app);
  });

  test('declining both questions still finishes the install', { skip: windows || noPty }, async (t) => {
    for (const clone of [false, true]) {
      const box = sandbox(t);
      const { code, out } = await box.install({ answers: ['n', ''], clone });
      assert.equal(code, 0, out);
      assert.equal(out.match(/\[y\/N\]/g).length, mac ? 2 : 1);
      assert.equal(box.claude(), MINE);
      assert.equal(box.codex(), null);
      assert.equal(fs.existsSync(box.plist), false);
      assert.equal(box.calls(), '');
      assert.equal(fs.existsSync(box.app), !clone);
      assert.match(out, /To start the dashboard/);
      assert.doesNotMatch(out, /is running/);
    }
  });

  test('agreeing sets up both, a second run asks nothing, teardown restores everything', { skip: windows || noPty }, async (t) => {
    for (const clone of [false, true]) {
      const box = sandbox(t);
      const PORT = await dashboard(t);
      const first = await box.install({ answers: ['y', 'yes'], clone, vars: { PORT } });
      assert.equal(first.code, 0, first.out);
      assert.equal(box.claude(), `${MINE}\n${RULE_BLOCKS.en}`);
      assert.equal(box.codex(), RULE_BLOCKS.en);
      const app = clone ? box.repo : box.app;
      if (mac) {
        const shown = first.out.match(/Contents:\n\n([\s\S]*?)\n\n/)[1].replace(/^ {5}\| /gm, '');
      assert.equal(`${shown}\n`, fs.readFileSync(box.plist, 'utf8'), 'the preview is what gets written');
      assert.match(first.out, new RegExp(`is running at http://localhost:${PORT}`));
        assert.deepEqual(readRegistration({ plistPath: box.plist, projectRoot: app, port: '' }),
          { state: 'current', server: path.join(app, 'src', 'server.mjs'), port: PORT });
      }

      // No PORT this time: the registered one is kept.
      const plist = mac && fs.readFileSync(box.plist, 'utf8');
      const second = await box.install({ answers: [], clone });
      assert.equal(second.code, 0, second.out);
      assert.doesNotMatch(second.out, /\[y\/N\]/);
      assert.match(second.out, /Already configured/);
      assert.equal(box.claude(), `${MINE}\n${RULE_BLOCKS.en}`);
      if (mac) {
        assert.equal(fs.readFileSync(box.plist, 'utf8'), plist);
        assert.match(second.out, new RegExp(`is running at http://localhost:${PORT}`));
      }

      fs.mkdirSync(path.join(app, 'data'), { recursive: true });
      fs.writeFileSync(path.join(app, 'data', 'store.json'), '{}');
      const down = await box.npm('teardown', app);
      assert.equal(down.code, 0, down.out);
      assert.equal(box.claude(), MINE);
      assert.equal(box.codex(), '');
      assert.equal(fs.existsSync(box.plist), false);
      assert.equal(fs.readFileSync(path.join(app, 'data', 'store.json'), 'utf8'), '{}');
      assert.ok(down.out.includes(path.join(app, 'data')));
    }
  });

  test('variables answer each question separately without a terminal', { skip: windows }, async (t) => {
    const box = sandbox(t);
    const { code, out } = await box.install({ vars: { AGENTCLEF_RULES: 'yes', AGENTCLEF_AUTOSTART: 'no' } });
    assert.equal(code, 0, out);
    assert.match(box.claude(), /AgentClef Status Reporting/);
    assert.equal(fs.existsSync(box.plist), false);
    assert.equal(box.calls(), '');

    const unclear = sandbox(t);
    await unclear.install({ vars: { AGENTCLEF_RULES: 'maybe' } });
    assert.equal(unclear.claude(), MINE);
  });

  test('a rule file that cannot be read does not stop the install', { skip: windows }, async (t) => {
    const box = sandbox(t);
    fs.mkdirSync(path.join(box.home, '.codex', 'AGENTS.md'));
    const { code, out } = await box.install({ vars: { AGENTCLEF_RULES: 'yes' } });
    assert.equal(code, 0, out);
    assert.match(out, /Could not read or write/);
    assert.match(box.claude(), /AgentClef Status Reporting/);
  });

  test('registering without a responding server is not reported as running', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const closed = http.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const PORT = String(closed.address().port);
    await new Promise((resolve) => closed.close(resolve));
    const { code, out } = await box.install({ vars: { AGENTCLEF_AUTOSTART: 'yes', PORT } });
    assert.equal(code, 0, out);
    assert.match(out, /does not respond yet/);
    assert.doesNotMatch(out, /is running/);
    assert.match(box.calls(), /launchctl load/);
    assert.doesNotMatch(box.calls(), /open /);
  });

  test('a registration for another folder is shown and kept unless replaced on purpose', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const PORT = await dashboard(t);
    await box.install({ clone: true, vars: { AGENTCLEF_AUTOSTART: 'yes', PORT } });
    const before = fs.readFileSync(box.plist, 'utf8');
    const calls = box.calls();
    const { code, out } = await box.install();
    assert.equal(code, 0, out);
    assert.match(out, /This file would be replaced/);
    assert.ok(out.includes(path.join(box.repo, 'src', 'server.mjs')));
    assert.equal(fs.readFileSync(box.plist, 'utf8'), before);
    assert.equal(box.calls(), calls);
  });

  test('teardown reports an edited rule, keeps it and still removes the rest', { skip: windows }, async (t) => {
    const box = sandbox(t);
    await box.install({ vars: { AGENTCLEF_RULES: 'yes' } });
    const file = path.join(box.home, '.claude', 'CLAUDE.md');
    const edited = box.claude().replace('preferred language', 'own language');
    fs.writeFileSync(file, edited);
    const { code, out } = await box.npm('teardown', box.app);
    assert.notEqual(code, 0);
    assert.ok(out.includes(`${file} (line 5)`), out);
    assert.equal(box.claude(), edited);
    assert.equal(box.codex(), '');
  });
});
