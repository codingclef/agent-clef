import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTaskMeta } from '../src/adapters/index.mjs';
import { reconcileSources } from '../src/source-history.mjs';
import { isBusy } from '../src/handoff.mjs';
import { markResults } from '../src/review-batch.mjs';
import { fileURLToPath } from 'node:url';

function fixture(prefix, rawId) {
  const id = prefix + ':' + rawId;
  const agent = { claude:'Claude', codex:'Codex' }[prefix] || 'Gemini';
  const dbPath = fileURLToPath(import.meta.url);
  const index = { dbPath, ids:new Set([rawId]), retained:new Set() };
  const meta = {note:'note', customTitle:'alias', epicId:'epic', statusOverride:'done'};
  const store = {taskMeta:{[id]:meta}, settings:{lookbackDays:14}};
  const raw = {id, rawId, agent, title:'name', status:'attention', actionType:'review', summary:'private',
    [Symbol.for('clef.transcript')]:dbPath, updatedAt:100};
  const scan = (now, input = raw, inventory = index) => {
    const tasks = input ? [applyTaskMeta(input, store)] : [];
    reconcileSources(tasks, {[prefix]:inventory}, store, {
      originals:new Map([[id,raw]]), now, save:operation=>operation(store),
    });
    return tasks[0];
  };
  return {id, rawId, meta, raw, scan, index};
}

for (const prefix of ['codex','claude','antigravity','agy']) {
  test(prefix + ' keeps the original through limits, read failures and a restart, then follows a new turn', () => {
    const {scan,raw,index,meta} = fixture(prefix,'session');
    scan(100);
    assert.ok(!JSON.stringify(meta.sourceRecord).includes('private'));
    scan(200,null);
    scan(300,{...raw,readFailed:true});
    index.ids.clear();
    assert.ok(!scan(400,null).sourceDeleted);
    scan(15000,null,null); // no trustworthy inventory breaks the confirmation sequence
    assert.ok(!scan(16000,null).sourceDeleted);
    assert.ok(scan(27000,null).sourceDeleted);
    meta.sourceRecord = JSON.parse(JSON.stringify(meta.sourceRecord));
    meta.statusOverride = null;
    meta.customTitle = null;
    const card = scan(28000,null,null);
    assert.deepEqual([card.title,card.status,card.archived,card.note,card.epicId],['name','attention',true,'note','epic']);
    assert.ok(!scan(29000,{...raw,updatedAt:200}).sourceDeleted);
    assert.ok(!scan(50000,raw).sourceUnavailable);
  });

  test(prefix + ' does not infer deletion from a replacement database, retained entry, or broken metadata', () => {
    const {scan,raw,index,meta,rawId} = fixture(prefix,'retained');
    scan(100);
    index.ids.clear();
    for (const now of [200,12000]) assert.ok(!scan(now,raw,{...index,dbPath:process.cwd()}).sourceUnavailable);
    index.retained.add(rawId);
    for (const now of [13000,24000]) assert.ok(!scan(now).sourceUnavailable);
    meta.sourceRecord = {deleted:true};
    assert.ok(!scan(30000).sourceUnavailable);
  });
}

test('a batch acknowledgement survives removal without the transcript', () => {
  const {scan,raw,meta,index} = fixture('codex','reviewed');
  meta.statusOverride = null;
  const copy = {...raw};
  markResults([copy],{taskMeta:{}});
  meta.reviewAck = {key:copy.reviewKey};
  scan(100);
  index.ids.clear();
  for (const now of [200,12000]) assert.equal(scan(now,null).status,'done');
});

test('deleted sessions cannot block linked sessions, and live Claude sessions return', () => {
  const {scan,raw,index,meta} = fixture('claude','live');
  raw.status = 'running';
  meta.statusOverride = null;
  scan(100);
  index.ids.clear();
  scan(200);
  const gone = scan(12000);
  assert.ok(gone.sourceDeleted);
  assert.equal(isBusy(gone),false);
  index.isLive = () => true;
  assert.ok(!scan(13000).sourceDeleted);
});

test('a deleted Claude card does not redirect edits to a separate earlier session', () => {
  const {raw,scan,meta,index,id} = fixture('claude','new');
  raw.formerIds = ['claude:old'];
  scan(100);
  index.ids.clear();
  const tasks = [{...raw,id:'claude:old',rawId:'old',formerIds:[]}];
  reconcileSources(tasks, {claude:index}, {taskMeta:{[id]:meta},settings:{lookbackDays:14}}, {now:200,persist:false});
  assert.deepEqual(tasks.find(t=>t.id===id).formerIds,[]);
});

test('an unavailable inventory cannot hide a demonstrably newer turn', () => {
  const {scan,raw,index} = fixture('agy','newer');
  scan(100);
  index.ids.clear();
  scan(200);
  assert.ok(scan(11000).sourceDeleted);
  assert.ok(!scan(12000,{...raw,updatedAt:12000},false).sourceDeleted);
});

test('losing the whole Antigravity conversation directory cannot confirm individual deletions', () => {
  const {scan,index} = fixture('antigravity','folder');
  index.conversations = process.cwd();
  scan(100);
  index.ids.clear();
  index.conversations = null;
  assert.ok(!scan(200).sourceUnavailable);
  assert.ok(!scan(15000).sourceDeleted);
});
