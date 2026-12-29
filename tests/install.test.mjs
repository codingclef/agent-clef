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
// Remembers whether the service is loaded. FAIL=load,unload makes those fail the way the real
// ones do: a message, but exit code 0. FAIL=list fails to list the services, FAIL=list-after-load
// (or -unload) only right after that. empty and empty-after-load print an empty list instead, and
// load-once fails only the first load. silent-load does nothing and says nothing, like a disabled
// service. slow keeps the service listed after unload until finishStop(), with load failing
// meanwhile; lists-while-stopping fails the first five lists of that time. PID stands for the process launchd started.
const LAUNCHCTL = `#!/bin/sh
state="$HOME/loaded"
if [ "$1" = list ]; then
  last=$(tail -n 1 "$HOME/calls.log" 2>/dev/null | cut -d ' ' -f 2)
  case ",$FAIL," in *,list,*|*",list-after-$last,"*) echo 'list failed' >&2; exit 1 ;; esac
  if [ -f "$HOME/stopping" ]; then
    case ",$FAIL," in *,lists-while-stopping,*)
      echo x >> "$HOME/stopping"
      [ "$(wc -l < "$HOME/stopping")" -gt 5 ] || { echo 'list failed' >&2; exit 1; } ;;
    esac
  fi
  case ",$FAIL," in *,empty,*|*",empty-after-$last,"*) exit 0 ;; esac
  if [ -n "$2" ]; then
    [ -f "$state" ] || { echo 'Could not find service' >&2; exit 113; }
    echo "\\"PID\\" = \${FAKE_PID:-1};"
    exit 0
  fi
  printf 'PID\\tStatus\\tLabel\\n-\\t0\\tcom.example.other\\n'
  [ ! -f "$state" ] || printf '%s\\t0\\tcom.agentclef.dashboard\\n' "\${FAKE_PID:-1}"
  exit 0
fi
echo "launchctl $*" >> "$HOME/calls.log"
case ",$FAIL," in *",$1,"*) echo "$1 failed: 5: Input/output error" >&2; exit 0 ;; esac
case ",$FAIL, $1" in
  *,slow,*" unload") : > "$HOME/stopping"; case ",$FAIL," in *,unload-error,*) echo 'unload failed: 5' >&2 ;; esac; exit 0 ;;
  *,silent-load,*" load") exit 0 ;;
esac
[ "$1" != load ] || [ ! -f "$HOME/stopping" ] || { echo 'load failed: 37: Operation already in progress' >&2; exit 0; }
case ",$FAIL, $1" in *,load-once,*" load") [ -f "$HOME/failed" ] || { touch "$HOME/failed"; echo "$1 failed: 37: Operation already in progress" >&2; exit 0; } ;; esac
case "$1" in
  load) touch "$state" ;;
  unload) [ -f "$state" ] || { echo 'Unload failed: 113' >&2; exit 113; }; rm "$state" ;;
esac
`;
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
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\necho "open $*" >> "$HOME/calls.log"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'launchctl'), LAUNCHCTL, { mode: 0o755 });
  for (const name of ['node', 'npm', 'git']) fs.symlinkSync(name === 'node' ? process.execPath : which(name), path.join(bin, name));
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), MINE);

  // Only what is listed here reaches the installer, so no real CODEX_HOME and the like.
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: 'en_US.UTF-8', AGENTCLEF_REPO_URL: repo, GIT_CONFIG_NOSYSTEM: '1', FAKE_PID: String(process.pid) };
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
    npm: (script, cwd, vars = {}) => run(['npm', 'run', script], { cwd, env: { ...env, PORT: '4998', ...vars } }), // never the real dashboard's port
    forgetCalls: () => fs.rmSync(path.join(home, 'calls.log'), { force: true }),
    finishStop() {
      for (const name of ['stopping', 'loaded']) fs.rmSync(path.join(home, name));
    },
    loaded: () => fs.existsSync(path.join(home, 'loaded')),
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
          { state: 'current', own: true, server: path.join(app, 'src', 'server.mjs'), port: PORT });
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
    assert.match(out, /does not respond at .* It may still be starting/);
    assert.doesNotMatch(out, /another program/i);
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

  test('another server on the port is not reported as the registered one', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const PORT = await dashboard(t);
    const { code, out } = await box.install({ clone: true, vars: { AGENTCLEF_AUTOSTART: 'yes', PORT, FAKE_PID: '1' } });
    assert.equal(code, 0, out);
    assert.match(out, /another program is using port/);
    assert.doesNotMatch(out, /is running/);
  });

  test('teardown in another copy leaves the registration, uninstall removes it on request', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    assert.equal((await box.npm('autostart:install', box.repo)).code, 0);
    const before = fs.readFileSync(box.plist, 'utf8');
    const copy = path.join(box.base, '다른 copy');
    fs.cpSync(box.repo, copy, { recursive: true });

    const down = await box.npm('teardown', copy);
    assert.equal(down.code, 0, down.out);
    assert.equal(fs.readFileSync(box.plist, 'utf8'), before);
    assert.ok(box.loaded());
    assert.ok(down.out.includes(path.join(box.repo, 'src', 'server.mjs')), down.out);

    const direct = await box.npm('autostart:uninstall', copy);
    assert.equal(direct.code, 0, direct.out);
    assert.ok(direct.out.includes(path.join(box.repo, 'src', 'server.mjs')), direct.out);
    assert.equal(fs.existsSync(box.plist), false);
    assert.equal(box.loaded(), false);
  });

  test('launchctl failures are reported and leave the registration as it was', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const failed = await box.npm('autostart:install', box.repo, { FAIL: 'load' });
    assert.notEqual(failed.code, 0);
    assert.match(failed.out, /load failed: 5/);
    assert.equal(fs.existsSync(box.plist), false);

    // The installer finishes, but does not claim that anything runs.
    const installer = await box.install({ clone: true, vars: { AGENTCLEF_AUTOSTART: 'yes', FAIL: 'load' } });
    assert.equal(installer.code, 0, installer.out);
    assert.match(installer.out, /could not be registered/);
    assert.match(installer.out, /To start the dashboard/);

    assert.equal((await box.npm('autostart:install', box.repo)).code, 0);
    const before = fs.readFileSync(box.plist, 'utf8');
    for (const script of ['autostart:uninstall', 'teardown', 'autostart:install']) {
      const { code, out } = await box.npm(script, box.repo, { FAIL: 'unload', PORT: '4999' });
      assert.notEqual(code, 0, script);
      assert.match(out, /unload failed: 5/);
      assert.equal(fs.readFileSync(box.plist, 'utf8'), before, script);
      assert.ok(box.loaded());
    }

    const restart = await box.install({ clone: true, vars: { FAIL: 'load' } });
    assert.equal(restart.code, 0, restart.out);
    assert.match(restart.out, /could not be restarted/);
    assert.doesNotMatch(restart.out, /is running/);

    // That left it unloaded. Unloading again is then no error, and the file can go.
    assert.equal(box.loaded(), false);
    const down = await box.npm('autostart:uninstall', box.repo);
    assert.equal(down.code, 0, down.out);
    assert.equal(fs.existsSync(box.plist), false);
  });

  test('when the services cannot be listed, nothing is stopped', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const before = fs.readFileSync(box.plist, 'utf8');
    const calls = box.calls();
    for (const script of ['autostart:uninstall', 'teardown', 'autostart:install']) {
      const { code, out } = await box.npm(script, box.repo, { FAIL: 'list' });
      assert.notEqual(code, 0, script);
      assert.match(out, /launchctl list: list failed/);
      assert.equal(box.calls(), calls, script);
    }
    const restart = await box.install({ clone: true, vars: { FAIL: 'list' } });
    assert.match(restart.out, /could not be restarted/);
    assert.match(restart.out, /may still be running/);
    assert.equal(box.calls(), calls);
    assert.ok(box.loaded());
    assert.equal(fs.readFileSync(box.plist, 'utf8'), before);
  });

  test('when the list fails only after stopping, the server is started again', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const before = fs.readFileSync(box.plist, 'utf8');
    for (const script of ['autostart:uninstall', 'autostart:install']) {
      const { code, out } = await box.npm(script, box.repo, { FAIL: 'list-after-unload', PORT: '4999' });
      assert.notEqual(code, 0, script);
      assert.match(out, /launchctl list: list failed/);
      assert.ok(box.loaded(), script);
      assert.equal(fs.readFileSync(box.plist, 'utf8'), before, script);
    }
    assert.equal(fs.readdirSync(path.dirname(box.plist)).length, 1);
  });

  test('a registration that cannot be confirmed keeps its file', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const { code, out } = await box.npm('autostart:install', box.repo, { FAIL: 'list-after-load' });
    assert.ok(box.loaded());
    assert.ok(fs.existsSync(box.plist), out);
    assert.equal(code, 0, out);
    assert.match(out, /확인하지 못했습니다/);
    assert.doesNotMatch(out, /✅|등록되었습니다/);

    // With an error from load as well it is no success, but the file still stays.
    const other = sandbox(t);
    const failed = await other.npm('autostart:install', other.repo, { FAIL: 'load,list-after-load' });
    assert.notEqual(failed.code, 0);
    assert.match(failed.out, /load failed: 5[\s\S]*autostart:uninstall/);
    assert.ok(fs.existsSync(other.plist));
  });

  test('an empty service list is not taken as proof that nothing runs', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const { code, out } = await box.npm('autostart:install', box.repo, { FAIL: 'empty-after-load' });
    assert.ok(box.loaded());
    assert.ok(fs.existsSync(box.plist), out);
    assert.equal(code, 0, out);
    assert.match(out, /확인하지 못했습니다/);

    const down = await box.npm('autostart:uninstall', box.repo, { FAIL: 'unload,empty' });
    assert.ok(box.loaded());
    assert.ok(fs.existsSync(box.plist), down.out);
    assert.notEqual(down.code, 0);
  });

  test('if the server may be left off, the reason and the command to start it are shown', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const before = fs.readFileSync(box.plist, 'utf8');
    for (const script of ['autostart:uninstall', 'autostart:install']) {
      box.forgetCalls();
      const { code, out } = await box.npm(script, box.repo, { FAIL: 'load,list-after-unload,list-after-load', PORT: '4999' });
      assert.notEqual(code, 0, script);
      assert.match(out, /may be stopped/, script);
      assert.match(out, /load failed: 5/);
      assert.equal(fs.readFileSync(box.plist, 'utf8'), before, script);
      // The printed command works, although the path has a quote in it.
      assert.equal(box.loaded(), false);
      const command = out.match(/To start it: (launchctl load .*)/)[1];
      execFileSync('bash', ['-c', command], { env: box.env });
      assert.ok(box.loaded(), command);
    }
  });

  test('a server that is still stopping is not said to be started again', { skip: !mac }, async (t) => {
    for (const [script, FAIL] of [
      ['autostart:uninstall', 'slow,lists-while-stopping'],
      ['autostart:install', 'slow,lists-while-stopping'],
      ['autostart:uninstall', 'slow,unload-error'],
      ['autostart:install', 'slow,unload-error'],
    ]) {
      const box = sandbox(t);
      await box.npm('autostart:install', box.repo);
      const before = fs.readFileSync(box.plist, 'utf8');
      const { code, out } = await box.npm(script, box.repo, { FAIL, PORT: '4999' });
      const name = `${script} ${FAIL}\n${out}`;
      assert.notEqual(code, 0, name);
      assert.doesNotMatch(out, /started again/, name);
      assert.match(out, /may be stopped or stop soon, or run with other settings/, name);
      assert.match(out, FAIL.includes('unload-error') ? /unload failed: 5/ : /load failed: 37/, name);
      assert.match(out, /To check: npm run autostart:status/, name);
      assert.equal(fs.readFileSync(box.plist, 'utf8'), before, name);
      // It does stop later. The printed command then starts it.
      box.finishStop();
      execFileSync('bash', ['-c', out.match(/To start it: (launchctl load .*)/)[1]], { env: box.env });
      assert.ok(box.loaded(), name);
    }
  });

  test('a load that silently does nothing is not a restart, and the command to start is shown', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const restart = await box.install({ clone: true, vars: { FAIL: 'silent-load' } });
    assert.equal(restart.code, 0, restart.out);
    assert.match(restart.out, /could not be restarted/);
    assert.match(restart.out, /To start it: launchctl load -w /);

    const { code, out } = await box.npm('autostart:install', box.repo, { FAIL: 'silent-load', PORT: '4999' });
    assert.equal(code, 0, out);
    assert.match(out, /확인하지 못했습니다/);
    assert.match(out, /launchctl load -w /);
    assert.ok(fs.existsSync(box.plist));
  });

  test('a registration that was off may run after a failed change, and that is said', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const before = fs.readFileSync(box.plist, 'utf8');
    fs.rmSync(path.join(box.home, 'loaded'));
    box.forgetCalls();
    const { code, out } = await box.npm('autostart:install', box.repo, { FAIL: 'load,list-after-load', PORT: '4999' });
    assert.notEqual(code, 0);
    assert.match(out, /or run with other settings/);
    assert.equal(fs.readFileSync(box.plist, 'utf8'), before);
  });

  test('a failed change of port brings the previous registration back, even if unconfirmed', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    const before = fs.readFileSync(box.plist, 'utf8');
    box.forgetCalls();
    const { code, out } = await box.npm('autostart:install', box.repo, { FAIL: 'load-once,list-after-load', PORT: '4999' });
    assert.notEqual(code, 0);
    assert.match(out, /load failed: 37/);
    assert.equal(fs.readFileSync(box.plist, 'utf8'), before);
    assert.ok(box.loaded());
  });

  test('without a registration, a failed list does not tell to stop a server', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const { code, out } = await box.install({ clone: true, vars: { FAIL: 'list', PORT: '4999' } });
    assert.equal(code, 0, out);
    assert.match(out, /Could not check the current registration/);
    assert.doesNotMatch(out, /Stop it first|may still be running/);
    assert.match(out, /npm start/);
  });

  test('a registration file that cannot be read is not said to belong to another folder', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    execFileSync('plutil', ['-convert', 'binary1', box.plist]);
    const binary = fs.readFileSync(box.plist);
    fs.writeFileSync(path.join(box.base, 'bin', 'plutil'), '#!/bin/sh\necho plutil broken >&2\nexit 1\n', { mode: 0o755 });

    const down = await box.npm('teardown', box.repo);
    assert.doesNotMatch(down.out, /another folder/);
    assert.match(down.out, /plutil broken/);
    assert.notEqual(down.code, 0);
    assert.ok(fs.readFileSync(box.plist).equals(binary));
    assert.ok(box.loaded());
    assert.match((await box.npm('autostart:preview', box.repo)).out, /plutil broken/);

    const direct = await box.npm('autostart:uninstall', box.repo);
    assert.equal(direct.code, 0, direct.out);
    assert.doesNotMatch(direct.out, /다른 폴더의 등록이었습니다/);
    assert.match(direct.out, /plutil broken/);
    assert.equal(fs.existsSync(box.plist), false);
  });

  test('a registration file that cannot be replaced is found out before the server stops', { skip: !mac || process.getuid() === 0 }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    fs.chmodSync(box.plist, 0o444);
    const before = fs.readFileSync(box.plist);
    const calls = box.calls();
    const { code, out } = await box.npm('autostart:install', box.repo, { PORT: '4999' });
    assert.notEqual(code, 0);
    assert.match(out, /EACCES/);
    assert.ok(box.loaded());
    assert.equal(box.calls(), calls);
    assert.ok(fs.readFileSync(box.plist).equals(before));
    assert.equal(fs.readdirSync(path.dirname(box.plist)).length, 1);
  });

  test('a binary registration file is understood, replaced, and restored byte for byte', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    execFileSync('plutil', ['-convert', 'binary1', box.plist]);
    const binary = fs.readFileSync(box.plist);
    assert.equal(readRegistration({ plistPath: box.plist, projectRoot: box.repo, port: '' }).state, 'current');

    const failed = await box.npm('autostart:install', box.repo, { FAIL: 'load' });
    assert.notEqual(failed.code, 0);
    assert.ok(fs.readFileSync(box.plist).equals(binary));

    const again = await box.npm('autostart:install', box.repo);
    assert.equal(again.code, 0, again.out);
    assert.match(fs.readFileSync(box.plist, 'utf8'), /^<\?xml/);
    assert.ok(box.loaded());
  });

  test('a service without its file is explained instead of started twice', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    await box.npm('autostart:install', box.repo);
    fs.unlinkSync(box.plist);
    const { code, out } = await box.install({ clone: true, vars: { AGENTCLEF_AUTOSTART: 'yes' } });
    assert.equal(code, 0, out);
    assert.match(out, /launchctl remove com\.agentclef\.dashboard/);
    assert.match(out, /Stop it first/);
    assert.equal(fs.existsSync(box.plist), false);
  });

  test('when lsof cannot tell, the installer says so at once', { skip: !mac }, async (t) => {
    const box = sandbox(t);
    const PORT = await dashboard(t);
    fs.writeFileSync(path.join(box.base, 'bin', 'lsof'), '#!/bin/sh\necho broken >&2\nexit 1\n', { mode: 0o755 });
    const { code, out } = await box.install({ clone: true, vars: { AGENTCLEF_AUTOSTART: 'yes', PORT } });
    assert.equal(code, 0, out);
    assert.match(out, /could not be checked/);
    assert.doesNotMatch(out, /does not respond|another program|is running/);
  });
});
