import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';
import { buildDemo } from '../scripts/build-demo.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agentclef-demo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, '.vercel-static');
  buildDemo(output);
  return output;
}

test('Vercel publishes the static landing page and current browser dashboard only', t => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)));
  assert.equal(config.framework, null);
  assert.equal(config.buildCommand, 'node scripts/build-demo.mjs');
  assert.equal(config.outputDirectory, '.vercel-static');
  for (const path of ['/demo', '/demo/']) {
    assert.equal(config.rewrites.find(r => r.source === path)?.destination, '/demo.html');
  }
  const output = fixture(t);
  const read = name => readFileSync(join(output, name), 'utf8');
  const landing = read('index.html');
  const demo = read('demo.html');
  assert.match(landing, /href="\/demo"/);
  assert.match(landing, /href="\/styles\/tokens.css"/);
  assert.match(demo, /type="module" src="\/demo-mock.js"[\s\S]+src="\/app.js"/);
  assert.doesNotMatch(readFileSync('public/index.html', 'utf8'), /demo-mock/);
  assert.equal(read('app.js'), readFileSync('public/app.js', 'utf8'));
  for (const [, file] of (landing + demo).matchAll(/(?:src|href)="\/([^"]+\.[a-z0-9]+)"/g)) {
    assert.ok(read(file).length, file);
  }
  for (const name of ['src', 'data', 'api', 'tests', 'scripts', '.git', 'package.json']) {
    assert.ok(!readdirSync(output).includes(name), name);
  }
});

test('demo entry handles state, stream, conversations, models, reviews and schedules offline', async t => {
  const output = fixture(t);
  // Load the actual browser modules in this test file's isolated Node process.
  writeFileSync(join(output, 'package.json'), '{"type":"module"}');
  globalThis.window = { location: { origin: 'https://demo.invalid' } };
  globalThis.document = { readyState: 'loading', addEventListener() {} };
  globalThis.localStorage = globalThis.sessionStorage = { getItem: () => null };
  globalThis.crypto ??= webcrypto;
  t.mock.method(globalThis, 'setInterval', () => {});
  await import(pathToFileURL(join(output, 'demo-mock.js')));
  async function api(path, data, method = data ? 'POST' : 'GET') {
    const response = await window.fetch('/api/' + path, { method, body: JSON.stringify(data) });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const { tasks, knownRepos } = await api('state');
  assert.ok(tasks.length);
  const id = encodeURIComponent(tasks[0].id);
  assert.ok((await api('tasks/' + id + '/conversation')).turns.length);
  assert.equal((await api('tasks/' + id + '/detail')).id, tasks[0].id);
  assert.ok((await api('models?agent=Codex')).models.length);
  assert.equal((await api('pick-folder', {})).path, knownRepos[0].cwd);
  const stream = new window.EventSource('/api/stream');
  let snapshot;
  stream.onmessage = event => { snapshot = JSON.parse(event.data); };
  const task = tasks.find(t => t.reviewKey);
  const { batch, count } = await api('reviews/ack', { rootId: task.id, keys: [task.reviewKey] });
  assert.equal(count, 1);
  assert.equal(snapshot.tasks.find(t => t.id === task.id).status, 'done');
  assert.equal((await api('reviews/undo', { batch })).count, 1);
  const from = tasks.find(t => t.status !== 'running' && t.agent === 'Claude');
  const handoff = 'tasks/' + encodeURIComponent(from.id) + '/handoff';
  const { intro, label, context, digest } = await api(handoff);
  assert.ok(intro && context && digest);
  const started = await window.fetch('/api/' + handoff, { method: 'POST', body: JSON.stringify({ agent: 'Codex', prompt: [intro, label + '\nEXTRA', context].join('\n\n'), digest }) });
  assert.equal(started.status, 201);
  const { run } = await started.json();
  assert.equal(snapshot.tasks.find(t => t.id === from.id).handoff.to.id, run.taskId);
  assert.equal(snapshot.tasks.find(t => t.id === run.taskId).handoff.from.id, from.id);
  // Handed on once more, it is still one text about the same conversation.
  const again = await api('tasks/' + encodeURIComponent(run.taskId) + '/handoff');
  assert.equal(again.context.split('[처음 지시]').length, 2);
  assert.ok(again.context.includes('사용자: EXTRA') && again.context.includes('Claude: '));
  const queue = 'tasks/' + encodeURIComponent(run.taskId) + '/queue';
  await api(queue, { prompt: 'one' });
  await api(queue, { prompt: 'two' });
  const waiting = () => snapshot.tasks.find(t => t.id === run.taskId).queue;
  assert.equal((await api(queue + '/' + waiting().items[0].id, undefined, 'DELETE')).item.prompt, 'one');
  await api('tasks/' + encodeURIComponent(run.taskId) + '/stop', {});
  assert.equal(waiting().held, 'stopped');
  await api(queue + '/resume', {});
  assert.equal(snapshot.tasks.find(t => t.id === run.taskId).liveRun.prompt, 'two');
  const pr = (branch) => snapshot.prs.items.find((item) => item.branch === branch);
  const { url } = pr('fix/settlement-index');
  const window_ = await api('prs/send?url=' + encodeURIComponent(url));
  assert.ok(window_.text.includes(window_.tasks.report));
  assert.equal(window_.to, pr('fix/settlement-index').send.to.id);
  await api('prs/send', { url, items: window_.ids, prompt: window_.text, taskId: window_.to });
  assert.ok(['waiting', 'sent'].includes(pr('fix/settlement-index').send.state));
  const lone = pr('feat/webhook-retry');
  const { prs } = await api('prs/send', { url: lone.url, items: ['demo'], prompt: 'fix it', start: { agent: 'Claude' } });
  const sent = prs.items.find((item) => item.url === lone.url).send;
  assert.equal(sent.state, 'sent');
  assert.equal(snapshot.tasks.find((t) => t.id === sent.to.id).liveRun.prompt, 'fix it');
  stream.close();
  await api('schedules', { name: 'sample', zone: 'UTC', repeat: 'daily', time: '09:00', enabled: true });
  const [job] = (await api('schedules')).jobs;
  assert.ok(job.nextAt > Date.now());
  await api('schedules/' + job.id + '/run', {});
  assert.equal((await api('schedules/history')).rows[0].jobId, job.id);
  assert.equal((await window.fetch('/api/unknown')).status, 404);
});
