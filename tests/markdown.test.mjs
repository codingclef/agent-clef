import test from 'node:test';
import assert from 'node:assert/strict';
import { previewTurn } from '../src/adapters/utils.mjs';

globalThis.window ??= {};
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
globalThis.sessionStorage ??= { getItem: () => null, setItem() {} };
globalThis.document ??= { addEventListener() {} };
const { markdownHtml: md } = await import('../public/app/markdown.js');

test('a table keeps its alignment, bold cells and escaped bars', () => {
  assert.equal(md('| 구분 | 값 |\n|---|---:|\n| 여백 | **260px** |\n| a\\|b |'),
    '<div class="md-table"><table><thead><tr><th>구분</th><th class="md-right">값</th></tr></thead><tbody>' +
    '<tr><td>여백</td><td class="md-right"><strong>260px</strong></td></tr><tr><td>a|b</td><td class="md-right"></td></tr></tbody></table></div>');
  assert.equal(md('앞 문장\n| a | b |\n| - | :-: |\n뒤 문장'),
    '<p>앞 문장</p><div class="md-table"><table><thead><tr><th>a</th><th class="md-center">b</th></tr></thead><tbody></tbody></table></div><p>뒤 문장</p>');
});

test('what only looks like a table stays text', () => {
  for (const text of ['a | b', 'a | b\n---', '| a | b |\n|---|', 'x || y\nz']) assert.doesNotMatch(md(text), /<table/, text);
});

test('emphasis works next to Korean particles and quotes, and leaves names and sums alone', () => {
  assert.equal(md('**강조**입니다. **"인용"**은 *기울임*과 ~~취소~~'),
    '<p><strong>강조</strong>입니다. <strong>&quot;인용&quot;</strong>은 <em>기울임</em>과 <del>취소</del></p>');
  assert.equal(md('***둘 다***'), '<p><strong><em>둘 다</em></strong></p>');
  for (const text of ['snake_case_name', '2 * 3 * 4', '**끝이 없음', 'a_b __init__x', '~/a ~/b', '* ', '[x] 와 [y]', 'a ` b']) {
    assert.doesNotMatch(md(text), /<(strong|em|del|code|a)\b/, text);
  }
  assert.equal(md('\\*그대로\\*'), '<p>*그대로*</p>');
});

test('code is shown as written, also when its end is missing', () => {
  assert.equal(md('```js\nconst a = "**b**";\n\n  <b>\n```\n끝'), '<pre><code>const a = &quot;**b**&quot;;\n\n  &lt;b&gt;</code></pre><p>끝</p>');
  assert.equal(md('```\n| a | b |\n|---|---|'), '<pre><code>| a | b |\n|---|---|</code></pre>');
  assert.equal(md('````\n```\n````'), '<pre><code>```</code></pre>');
  assert.equal(md('`a*b*` ``x`y`` `` ` ``'), '<p><code>a*b*</code> <code>x`y</code> <code>`</code></p>');
});

test('lists nest, keep their numbers and continue on wrapped lines', () => {
  assert.equal(md('- 하나\n  - 둘\n- 셋'), '<ul><li>하나<ul><li>둘</li></ul></li><li>셋</li></ul>');
  assert.equal(md('1. 하나\n  - 둘\n2. 셋'), '<ol><li>하나<ul><li>둘</li></ul></li><li>셋</li></ol>');
  assert.equal(md('3) 셋\n이어짐\n4) 넷'), '<ol start="3"><li>셋\n이어짐</li><li>넷</li></ol>');
  assert.equal(md('- [x] 끝\n- [ ] 남음'), '<ul><li class="md-task">☑ 끝</li><li class="md-task">☐ 남음</li></ul>');
  assert.equal(md('- 하나\n\n  둘째 문단\n\n밖'), '<ul><li><p>하나</p><p>둘째 문단</p></li></ul><p>밖</p>');
  assert.equal(md('1. a\n   ```\n   code\n   ```'), '<ol><li>a<pre><code>code</code></pre></li></ol>');
  assert.equal(md('올해는\n2026. 끝'), '<p>올해는\n2026. 끝</p>');
});

test('headings, quotes, rules and line breaks', () => {
  assert.equal(md('# 제목 #\n## C#\n문단\n둘째 줄\n\n---\n> [!NOTE]\n> 인용 `a`'),
    '<h3>제목</h3><h4>C#</h4><p>문단\n둘째 줄</p><hr><blockquote><p><strong>NOTE</strong>\n인용 <code>a</code></p></blockquote>');
  assert.equal(md('#태그'), '<p>#태그</p>');
});

test('only web links can be opened, and nothing is loaded by itself', () => {
  const link = (url, text) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  assert.equal(md('[문서](https://a.example/x_(1)) 참고'), `<p>${link('https://a.example/x_(1)', '문서')} 참고</p>`);
  assert.equal(md('https://a.example/b_c?d=1&e=2를 (https://a.example/f).'),
    `<p>${link('https://a.example/b_c?d=1&amp;e=2', 'https://a.example/b_c?d=1&amp;e=2')}를 (${link('https://a.example/f', 'https://a.example/f')}).</p>`);
  assert.equal(md('![그림](https://a.example/p.png)'), `<p>${link('https://a.example/p.png', '그림 ↗')}</p>`);
  assert.equal(md('![그림](/tmp/a b.png)'), '<p>![그림](/tmp/a b.png)</p>');
  assert.equal(md('[파일](/tmp/a "b".md)'), '<p><span class="md-file" title="/tmp/a &quot;b&quot;.md">파일</span></p>');
  for (const target of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', ' javascript:x', '//evil.example', 'java\tscript:x']) {
    assert.doesNotMatch(md(`[x](${target}) [x](<${target}>)`), /<a\b/, target);
  }
});

test('no answer can add a tag or an attribute of its own', () => {
  const evil = '<img src=x onerror=alert(1)>"\'><script>x</script>';
  const places = [evil, `**${evil}**`, `# ${evil}`, `- ${evil}`, `> ${evil}`, `| ${evil} | b |\n|---|---|\n| ${evil} | c |`, `\`${evil}\``,
    `\`\`\`${evil}\n${evil}`, `[${evil}](https://a.example/${evil})`, `[a](<https://a.example/${evil}>)`, `![${evil}](https://a.example)`,
    `[a](${evil})`, `![a](${evil})`, `https://a.example/${evil}`, `[a](https://a.example/"onclick="x)`, `${'> '.repeat(30)}${evil}`];
  const known = /<\/?(?:p|h[3-6]|ul|ol|li|pre|code|blockquote|hr|div|table|thead|tbody|tr|th|td|strong|em|del|a|span)(?: (?:class="md[\w-]*"|start="\d+"|href="(?:https?:|mailto:)[^"<>]*" target="_blank" rel="noopener noreferrer"|title="[^"<>]*"))*>/g;
  for (const text of places) assert.doesNotMatch(md(text).replace(known, ''), /[<>]/, text);
});

test('long and broken answers are read quickly', () => {
  for (const piece of ['*a ', '**', '_a_', '[', '![a](', '`', '``a', '> ', '- ', '  - a\n', '|', '| a | b |\n|---|---|\n', '# ', ' ', '#', '\\', 'http://', '~~a', '<!--', '(', '- - x']) {
    for (const text of [piece.repeat(20000 / piece.length), `# ${piece.repeat(20000 / piece.length)}x`]) {
      const start = performance.now();
      md(text);
      previewTurn(text, 280);
      assert.ok(performance.now() - start < 1500, `${JSON.stringify(piece)} took ${performance.now() - start} ms`);
    }
  }
});

test('the short preview counts tables instead of writing them out', () => {
  assert.deepEqual(previewTurn('**앞**\n\n| a | b |\n|---|---:|\n| 1 | 2 |\n\n- 뒤', 280), { text: '앞 · 뒤', tables: 1 });
  assert.deepEqual(previewTurn('a | b 그대로', 280), { text: 'a | b 그대로' });
  assert.deepEqual(previewTurn('```\n| a | b |\n|---|---|\n```\n글', 280), { text: '글' });
  assert.equal(previewTurn('가'.repeat(400), 280).text.length, 280);
});
