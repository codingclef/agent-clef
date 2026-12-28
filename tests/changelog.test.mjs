import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { openPage } from './helpers/page.mjs';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const context = { window: {} };
vm.runInNewContext(read('public/changelog.js'), context);
const releases = context.window.AGENTCLEF_CHANGELOG;
const { version } = JSON.parse(read('package.json'));

test('release notes start at the package version, go newest first and cover every language', () => {
  assert.equal(releases[0].version, version, 'package.json and public/changelog.js name the same version');
  const rank = (v) => v.split('.').reduce((sum, n) => sum * 1000 + Number(n), 0);
  releases.forEach((release, i) => {
    assert.match(release.version, /^\d+\.\d+\.\d+$/);
    assert.match(release.date, /^\d{4}-\d{2}-\d{2}$/);
    if (i > 0) {
      assert.ok(rank(release.version) < rank(releases[i - 1].version), `${release.version} is in order`);
      assert.ok(release.date <= releases[i - 1].date, `${release.version} date is in order`);
    }
    assert.ok(release.changes.length > 0, `${release.version} has notes`);
    for (const change of release.changes) {
      assert.ok(['add', 'improve', 'fix'].includes(change.type), `${release.version} type`);
      for (const lang of ['ko', 'ja', 'en']) assert.ok(change[lang]?.trim(), `${release.version} has ${lang}`);
    }
  });
});

test('the version opens release notes in the chosen language and closes again', async (t) => {
  const page = await openPage(t, {
    snapshot: { tasks: [], epics: [], knownRepos: [], adapters: {}, system: null, setup: { missing: [] }, settings: {} },
  });
  assert.equal(page.text('#version-number'), `v${version}`);
  assert.equal(page.isVisible('#version-modal'), false);

  const labels = { ko: '변경 내역', ja: '変更履歴', en: 'Release Notes' };
  for (const [lang, title] of Object.entries(labels)) {
    await page.choose('#lang-select', lang);
    await page.click('#btn-version');
    assert.equal(page.text('#version-title'), title);
    const shown = page.text('#release-list');
    for (const release of releases) {
      assert.ok(shown.includes(`v${release.version}`));
      for (const change of release.changes) assert.ok(shown.includes(change[lang]), `${lang}: ${change[lang]}`);
    }
    if (lang === 'en') assert.doesNotMatch(page.text('#version-modal'), /[가-힣ぁ-んァ-ヶ一-龠]/);
    await page.click(lang === 'ja' ? '#version-backdrop' : '#btn-close-version');
    assert.equal(page.isVisible('#version-modal'), false);
  }
});
