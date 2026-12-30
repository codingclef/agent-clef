import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { previewTurn } from '../src/adapters/utils.mjs';

globalThis.window ??= {};
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
globalThis.sessionStorage ??= { getItem: () => null, setItem() {} };
globalThis.document ??= { addEventListener() {} };
const { markdownHtml: md } = await import('../public/app/markdown.js');

test('the page and the server find links with the same code', () => {
  const read = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.equal(read('../src/links.mjs'), read('../public/app/links.js'));
});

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

test('emphasis does not end inside code, links or escaped marks', () => {
  assert.equal(md('**주의: `src/**/*.js` 확인**'), '<p><strong>주의: <code>src/**/*.js</code> 확인</strong></p>');
  assert.equal(md('Use **`**kwargs`** here'), '<p>Use <strong><code>**kwargs</code></strong> here</p>');
  assert.equal(md('*.js 파일과 `*.ts` 파일'), '<p>*.js 파일과 <code>*.ts</code> 파일</p>');
  assert.equal(md('5*3 은 `a*b` 입니다'), '<p>5*3 은 <code>a*b</code> 입니다</p>');
  assert.equal(md('*.md 는 [a](/x/*.md)'), '<p>*.md 는 <span class="md-file" title="/x/*.md">a</span></p>');
  assert.equal(md('**a \\*\\* b**'), '<p><strong>a ** b</strong></p>');
});

test('emphasis may end in a slash, and a pattern does not end it', () => {
  assert.equal(md('**src/** 폴더, **lib/**와 **a/**.'), '<p><strong>src/</strong> 폴더, <strong>lib/</strong>와 <strong>a/</strong>.</p>');
  assert.equal(md('- **public/app/**: 화면'), '<ul><li><strong>public/app/</strong>: 화면</li></ul>');
  assert.equal(md('src/**/*.js 와 test/**/*.js'), '<p>src/**/*.js 와 test/**/*.js</p>');
});

test('an asterisk that marks a footnote or a pattern stays', () => {
  for (const text of ['가격*, 수량*', '(*필수) 이름 (*선택)', '*.js/*.ts', 'apps/*, packages/*', '(apps/*) (packages/*)']) assert.equal(md(text), `<p>${text}</p>`);
  assert.equal(md('1/*2*/3'), '<p>1/<em>2</em>/3</p>');
  assert.equal(md('값은*중요*합니다'), '<p>값은<em>중요</em>합니다</p>');
});

test('code in a list keeps its indentation and its tabs', () => {
  assert.equal(md('1. a\n  ```py\n  def f():\n    return 1\n  ```'), '<ol><li>a<pre><code>def f():\n  return 1</code></pre></li></ol>');
  assert.equal(md('10. a\n   ```\n   x:\n     y\n   ```'), '<ol start="10"><li>a<pre><code>x:\n  y</code></pre></li></ol>');
  assert.equal(md('1. a\n  - b\n    - c\n    - d\n  - e'), '<ol><li>a<ul><li>b<ul><li>c</li><li>d</li></ul></li><li>e</li></ul></li></ol>');
  assert.equal(md('```\nall:\n\tcc x\n```\n- a\n\t- b'), '<pre><code>all:\n\tcc x</code></pre><ul><li>a<ul><li>b</li></ul></li></ul>');
  assert.match(md('```x``` 는 코드\n\n\t- a\n\t- b'), /<ul><li>a<\/li><li>b/);
  assert.equal(md('- a\n  ```\n  \tcc\n  ```'), '<ul><li>a<pre><code>\tcc</code></pre></li></ul>');
});

test('numbers that were left out stay left out', () => {
  assert.equal(md('1. a\n3. b\n4. c'), '<ol><li>a</li><li value="3">b</li><li>c</li></ol>');
  assert.equal(md('3. c\n2. b\n1. a'), '<ol start="3"><li>c</li><li value="2">b</li><li value="1">a</li></ol>');
  assert.equal(md('1. a\n1. b\n1. c'), '<ol><li>a</li><li>b</li><li>c</li></ol>');
});

test('nothing in a table row or in brackets is lost', () => {
  const body = (text) => md(text).split('<tbody>')[1].replace(/<\/tbody>.*/, '');
  assert.equal(body('| a | b |\n|---|---|\n| `x || y` | 참 |'), '<tr><td><code>x || y</code></td><td>참</td></tr>');
  assert.equal(body('| a | b |\n|---|---|\n| 1 | 2 | 3 |'), '<tr><td>1</td><td>2 | 3</td></tr>');
  assert.equal(body('| a | b |\n|---|---|\n| ` | ` |'), '<tr><td>`</td><td>`</td></tr>');
  for (const text of ['[주의](이 작업은 되돌릴 수 없음)', '[선택](기본값)', 'arr[0](x, y)', '[권한](읽기/쓰기)', '[단위](km/h)', '[비용](약 3.5)', '[참고](a.b, c.d)']) assert.equal(md(text), `<p>${text}</p>`);
  for (const target of ['src/a.js', './a', 'README.md', 'a b.md', 'a.js:12', 'a.md#L3', '#제목', '~/x', 'src/', 'src/app/x', 'a.mp4', 'a.7z']) assert.match(md(`[a](${target})`), /md-file/, target);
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
  assert.equal(md('https://a.example/docを参照'), `<p>${link('https://a.example/doc', 'https://a.example/doc')}を参照</p>`);
  assert.equal(md('[![b](https://i.example/b.svg)](https://a.example)'), `<p>${link('https://a.example', 'b')}</p>`);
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
  const known = /<\/?(?:p|h[3-6]|ul|ol|li|pre|code|blockquote|hr|div|table|thead|tbody|tr|th|td|strong|em|del|a|span)(?: (?:class="md[\w-]*"|value="\d+"|start="\d+"|href="(?:https?:|mailto:)[^"<>]*" target="_blank" rel="noopener noreferrer"|title="[^"<>]*"))*>/g;
  for (const text of places) assert.doesNotMatch(md(text).replace(known, ''), /[<>]/, text);
});

test('a picture the server found is shown where it stands, and any other path stays text', () => {
  const list = [{ id: 'A', label: '', name: 'a (1).png', target: '/x/a (1).png' }, { id: 'B', label: '', name: 'b.png', target: 'file:///x/b.png' }];
  const ids = (html) => [...html.matchAll(/<img src="\/api\/pictures\/(\w+)"/g)].map((m) => m[1]);
  const both = md('![전](/x/a (1).png)\n![후](<file:///x/b.png>)', list);
  assert.match(both, /^<div class="pics"><button[^>]*data-label="전"/);
  assert.deepEqual(ids(both), ['A', 'B']);
  assert.match(md('[하나](/x/a (1).png)', list), /^<div class="pics is-one">/);
  const sentence = md('결과는 [여기](/x/a (1).png)와 [여기](/x/a (1).png)에 있습니다.', list);
  assert.match(sentence, /^<p>결과는 <button type="button" class="pic-link"[^>]*>여기<\/button>와 .*<\/p><div class="pics is-one">/);
  assert.deepEqual(ids(sentence), ['A'], 'one preview for both links');
  assert.deepEqual(ids(md('| a |\n|---|\n| ![x](/x/a (1).png) |', list)), ['A']);
  assert.deepEqual(ids(md('`![x](/x/a (1).png)`\n\n```\n![x](/x/a (1).png)\n```', list)), []);
  assert.equal(md('![그림](/y/c.png)', list), '<p>![그림](/y/c.png)</p>');
  assert.match(md('[![t](/x/a (1).png)](/x/a (1).png)', list), /<span>t<\/span>/);
  assert.match(md('[**굵게** `a`](/x/a (1).png)', list), /^<div class="pics is-one">.*alt="굵게 a".*<span>굵게 a<\/span>/);
  assert.match(md('![x](/x/a (1).png)', [{ ...list[0], version: 'v&1' }]), /src="\/api\/pictures\/A\?v=v%261"/);
  assert.deepEqual(ids(md('본문 ![x](a, b.png) 끝', [{ id: 'C', label: '', name: 'a, b.png', target: 'a, b.png' }])), ['C']);
  const evil = md('![x](/x/a (1).png)', [{ ...list[0], id: '"><b>', name: '"><b>' }]);
  assert.doesNotMatch(evil, /<b>/);
});

test('long and broken answers are read quickly', () => {
  for (const piece of ['*a ', '**', '_a_', '[', '![a](', '`', '``a', '> ', '- ', '  - a\n', '|', '| a | b |\n|---|---|\n', '# ', ' ', '#', '\\', 'http://', '~~a', '<!--', '(', '- - x', '**`a` ', '*[a](/b) ', `${'[a]('.repeat(20)}${' '.repeat(80)}x${')'.repeat(20)}`, `a|b\n-${' '.repeat(9000)}x\n`,
    `x [a](${'a/'.repeat(980)} b)`, `[a](${'a.'.repeat(980)} b)`, `[a](${'a, '.repeat(600)}b)`]) {
    for (const text of [piece.repeat(20000 / piece.length), `# ${piece.repeat(20000 / piece.length)}x`]) {
      // Processor time of this test's own process, not the clock: waiting for a busy computer is not slow reading.
      const start = process.cpuUsage();
      md(text);
      previewTurn(text, 280);
      const { user, system } = process.cpuUsage(start);
      const ms = (user + system) / 1000;
      assert.ok(ms < 1500, `${JSON.stringify(piece)} took ${ms} ms of processor time`);
    }
  }
});

test('the short preview counts pictures and keeps the names of linked ones', () => {
  assert.deepEqual(previewTurn('앞 ![전](/x/a.png) ![후](/x/b.png) [그림](/x/c.webp) 뒤', 280), { text: '앞 그림 뒤', pictures: 3 });
  assert.deepEqual(previewTurn('![밖](https://a.example/a.png)', 280), { text: '밖' });
});

test('the short preview counts tables instead of writing them out', () => {
  assert.deepEqual(previewTurn('**앞**\n\n| a | b |\n|---|---:|\n| 1 | 2 |\n\n- 뒤', 280), { text: '앞 · 뒤', tables: 1 });
  assert.deepEqual(previewTurn('a | b 그대로', 280), { text: 'a | b 그대로' });
  assert.deepEqual(previewTurn('```\n| a | b |\n|---|---|\n```\n글', 280), { text: '글' });
  assert.equal(previewTurn('가'.repeat(400), 280).text.length, 280);
});
