import { escapeHtml, t } from './common.js';
import { linkAt, linksIn } from './links.js';

// Turns the Markdown of an agent's answer into HTML. Every piece of the text goes through escapeHtml,
// and only the tags written in this file are added, so HTML in an answer is shown and never run.
// What is not understood stays as it was written.

const MAX_DEPTH = 8; // lists and quotes inside each other
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6}) +(\S.*)$/;
const RULE = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;

const isBlank = (line) => !line.trim();
// Tabs are only left inside code blocks. There they count as four columns.
const indentOf = (line) => { const lead = line.slice(0, line.length - line.trimStart().length); return lead.length + 3 * (lead.split('\t').length - 1); };

/** The line without up to `columns` of its indentation. */
function dedent(line, columns) {
  let i = 0;
  let gone = 0;
  for (; gone < columns && i < line.length && isBlank(line[i]); i++) gone += line[i] === '\t' ? 4 : 1;
  return ' '.repeat(Math.max(0, gone - columns)) + line.slice(i);
}

/** Where the code that starts with the backticks at `at` ends, or -1. */
function codeEnd(text, at, ticks) {
  let end = text.indexOf(ticks, at + ticks.length);
  while (end >= 0 && text[end + ticks.length] === '`') {
    while (text[end] === '`') end++;
    end = text.indexOf(ticks, end);
  }
  return end;
}

const ticksAt = (text, at) => /^`+/.exec(text.slice(at, at + 50))[0];

function cells(line, keepCode = false) {
  const row = line.trim().replace(/^\|/, '').replace(/((?:^|[^\\])(?:\\\\)*)\|$/, '$1');
  const found = [''];
  for (let i = 0; i < row.length; i++) {
    if (keepCode && row[i] === '`') {
      const ticks = ticksAt(row, i);
      const end = codeEnd(row, i, ticks);
      const code = row.slice(i, end < 0 ? i + ticks.length : end + ticks.length);
      found[found.length - 1] += code.replaceAll('\\|', '|');
      i += code.length - 1;
    } else if (row[i] === '\\' && row[i + 1] === '|') found[found.length - 1] += row[++i];
    else if (row[i] === '|') found.push('');
    else found[found.length - 1] += row[i];
  }
  return found.map((cell) => cell.trim());
}

/** The cells of a row with `count` columns. A bar inside code separates cells only where the row needs it to. */
function rowCells(line, count) {
  const row = cells(line);
  return row.length > count ? cells(line, true) : row;
}

/** The alignment of each column when a table starts here, otherwise null. */
function tableAt(lines, i) {
  const rule = lines[i + 1];
  if (!lines[i].includes('|') || !rule?.includes('-') || !/^[\s|:-]+$/.test(rule)) return null;
  const marks = cells(rule);
  if (!marks.every((mark) => /^:?-+:?$/.test(mark)) || marks.length !== rowCells(lines[i], marks.length).length) return null;
  return marks.map((mark) => (mark.endsWith(':') ? (mark.startsWith(':') ? 'center' : 'right') : ''));
}

const startsBlock = (lines, i) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) ||
  QUOTE.test(lines[i]) || Boolean(tableAt(lines, i));

// A number other than 1 in the middle of a paragraph is a sentence that was wrapped there.
const interrupts = (line) => { const m = ITEM.exec(line); return Boolean(m && m[3] && (!/\d/.test(m[2]) || parseInt(m[2], 10) === 1)); };

function listAt(lines, start, depth) {
  const [, lead, marker] = ITEM.exec(lines[start]);
  const base = lead.length;
  const kind = marker.at(-1); // "-", "*", "+", "." or ")"
  const items = [];
  const numbers = [];
  let width = 0; // where the text of the current item begins
  let offset = 0; // the indentation its other lines have in common, once there is one
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (isBlank(line)) { items.at(-1).push(''); continue; }
    const indent = indentOf(line);
    // Agents often indent by two under "1.", where three would be exact.
    if (items.length && indent >= Math.min(width, base + 2)) {
      offset ||= Math.min(indent, width);
      items.at(-1).push(dedent(line, offset));
      continue;
    }
    const m = ITEM.exec(line);
    if (m && !RULE.test(line)) {
      if (m[2].at(-1) !== kind) break;
      width = m[0].length - (m[3].length > 4 ? m[3].length - 1 : 0) + (m[3] ? 0 : 1);
      offset = 0;
      items.push([line.slice(width)]);
      numbers.push(parseInt(m[2], 10));
      continue;
    }
    if (isBlank(lines[i - 1]) || startsBlock(lines, i)) break;
    items.at(-1).push(line.trimStart());
  }
  const ordered = /\d/.test(marker);
  const first = ordered ? parseInt(marker, 10) : 1;
  let expected = first;
  const html = items.map((item, n) => {
    // "1. 1. 1." is counted on, but any other number is shown as it was written.
    const skipped = ordered && n > 0 && numbers[n] !== expected && numbers[n] !== numbers[n - 1];
    expected = (skipped ? numbers[n] : expected) + 1;
    while (item.length && isBlank(item.at(-1))) item.pop();
    const task = /^\[([ xX])\] /.exec(item[0] || '');
    if (task) item[0] = `${task[1] === ' ' ? '☐' : '☑'} ${item[0].slice(4)}`;
    return `<li${task ? ' class="md-task"' : ''}${skipped ? ` value="${numbers[n]}"` : ''}>${blocks(item, depth + 1, !item.some(isBlank))}</li>`;
  }).join('');
  return { html: ordered ? `<ol${first === 1 ? '' : ` start="${first}"`}>${html}</ol>` : `<ul>${html}</ul>`, next: i };
}

function blocks(lines, depth, tight = false) {
  if (depth > MAX_DEPTH) return `<p>${escapeHtml(lines.join('\n'))}</p>`;
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const indent = indentOf(line);
      const body = [];
      // An answer can be cut inside a block. Then the block goes on to the end.
      for (i++; i < lines.length; i++) {
        const end = lines[i].trim();
        if (indentOf(lines[i]) < 4 && end.length >= fence[1].length && end === fence[1][0].repeat(end.length)) break;
        body.push(dedent(lines[i], indent));
      }
      i++;
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // The headings of the window itself are h2, so those of an answer come below.
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2].trimEnd().replace(/ #+$/, '').trimEnd())}</h${level}>`, takeLinked());
      i++;
      continue;
    }
    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }

    if (QUOTE.test(line)) {
      const quoted = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) quoted.push(lines[i].replace(QUOTE, ''));
      quoted[0] = quoted[0].replace(/^\[!([A-Z]+)\]\s*$/, '**$1**');
      out.push(`<blockquote>${blocks(quoted, depth + 1)}</blockquote>`);
      continue;
    }

    const align = tableAt(lines, i);
    if (align) {
      const row = (source, tag) => {
        const values = rowCells(source, align.length);
        // Nothing an agent wrote is left out, so cells without a column join the last one.
        if (values.length > align.length) values.push(values.splice(align.length - 1).join(' | '));
        return `<tr>${align.map((side, n) => `<${tag}${side ? ` class="md-${side}"` : ''}>${inline(values[n] || '')}</${tag}>`).join('')}</tr>`;
      };
      const head = row(line, 'th');
      const body = [];
      for (i += 2; i < lines.length && !isBlank(lines[i]) && lines[i].includes('|'); i++) body.push(row(lines[i], 'td'));
      out.push(`<div class="md-table"><table><thead>${head}</thead><tbody>${body.join('')}</tbody></table></div>`, takeLinked());
      continue;
    }

    if (ITEM.test(line)) {
      const list = listAt(lines, i, depth);
      out.push(list.html);
      i = list.next;
      continue;
    }

    const text = [line];
    for (i++; i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i) && !interrupts(lines[i]); i++) text.push(lines[i]);
    const words = text.join('\n').trim();
    const alone = onlyPictures(words);
    if (alone) { out.push(picturesHtml(alone)); continue; }
    const html = inline(words);
    out.push((tight ? html : `<p>${html}</p>`) + takeLinked());
  }
  return out.join('');
}

const WORD = /[\p{L}\p{N}_]/u;
const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WEB = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;

// Words in brackets behind other words are no link: "[note](cannot be undone)", "list[0](x, y)".
// Nor are "[unit](km/h)" and "[version](2.0)".
const PATH = /^(?:file:|[~.]{0,2}\/|#)|^[^\s/]+\/(?:[^\s/]+\/\S*)?$|^(?!.*, ).*\.(?=\d*[a-z])[a-z\d]{1,10}(?:[:#][\w-]+)?$/i;

/** The link or image that starts at `at`, or null: { image, web, label, target, end }. */
function targetAt(text, at) {
  const image = text[at] === '!';
  if (text[image ? at + 1 : at] !== '[') return null;
  const link = linkAt(text, image ? at + 1 : at);
  const web = Boolean(link) && WEB.test(link.target);
  return web || (link && (pictures.has(link.target) || documents.has(link.target) || PATH.test(link.target))) ? { ...link, image, web } : null;
}

/** The text with code, links and escaped characters blanked out, as no mark in them ends an emphasis. */
function onlyMarks(text) {
  const missing = new Set();
  let out = '';
  for (let i = 0; i < text.length;) {
    let end = i + 1;
    let hide = true;
    if (text[i] === '\\' && PUNCTUATION.test(text[i + 1] || '')) end = i + 2;
    else if (text[i] === '`') {
      const ticks = ticksAt(text, i);
      const close = missing.has(ticks) ? -1 : codeEnd(text, i, ticks);
      if (close < 0) missing.add(ticks);
      end = close < 0 ? i + ticks.length : close + ticks.length;
    } else {
      const link = text[i] === '[' || text[i] === '!' ? targetAt(text, i) : null;
      if (link) end = link.end;
      else hide = false;
    }
    out += hide ? '\0'.repeat(end - i) : text[i];
    i = end;
  }
  return out;
}

const webLink = (url, html) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${html}</a>`;

let pictures = new Map(); // target as written -> picture from the server, for the text being read
let documents = new Map(); // the same for documents that the page can open
let linked = []; // pictures behind a link in the current block, shown below it

/** The words of a label without the marks around them. */
const plainLabel = (label) => linksIn(label).slice(0, 1).reduce((_, link) => label.slice(0, link.start) + link.label + label.slice(link.end), label)
  .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2').trim();

const pictureData = ({ id, version, label, name }) => `data-picture="${escapeHtml(pictureUrl(id, version))}" ` +
  `data-label="${escapeHtml(plainLabel(label))}" data-name="${escapeHtml(name)}"`;

// The version changes with the file. Without it the browser would go on showing the picture it has.
const pictureUrl = (id, version) => `/api/pictures/${encodeURIComponent(id)}${version ? `?v=${encodeURIComponent(version)}` : ''}`;

function pictureHtml(picture) {
  const text = escapeHtml(plainLabel(picture.label) || picture.name);
  return `<button type="button" class="pic" ${pictureData(picture)}>` +
    `<img src="${escapeHtml(pictureUrl(picture.id, picture.version))}" alt="${text}" loading="lazy" decoding="async"><span>${text}</span></button>`;
}

export const picturesHtml = (list) => (list.length
  ? `<div class="pics${list.length === 1 ? ' is-one' : ''}">${list.map(pictureHtml).join('')}</div>` : '');

/** The pictures of a line or paragraph that holds nothing else, otherwise null. */
function onlyPictures(text) {
  const list = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) { i++; continue; }
    const at = text[i] === '!' ? i + 1 : i;
    const link = text[at] === '[' && linkAt(text, at);
    const picture = link && pictures.get(link.target);
    if (!picture) return null;
    list.push({ ...picture, label: link.label });
    i = link.end;
  }
  return list.length ? list : null;
}

function takeLinked() {
  const list = linked.filter((item, i) => linked.findIndex((other) => other.id === item.id) === i);
  linked = [];
  return picturesHtml(list);
}

const PATTERN = /^(?:\/|\.\w)/; // after "/*", as in "src/**/*.js" and "*.js/*.ts"
const MARKS = [['**', 'strong'], ['__', 'strong'], ['~~', 'del'], ['*', 'em'], ['_', 'em']];

function inline(text, depth = 0, inLink = false) {
  if (depth > MAX_DEPTH) return escapeHtml(text);
  let html = '';
  let plain = '';
  const missing = new Set(); // marks without an end further on, so they are not looked for again
  let marks = null; // the text to look for those ends in
  const add = (piece) => { html += escapeHtml(plain) + piece; plain = ''; };
  let i = 0;
  scan: while (i < text.length) {
    const char = text[i];
    const before = text[i - 1] || '';
    if (char === '\\' && PUNCTUATION.test(text[i + 1] || '')) { plain += text[i + 1]; i += 2; continue; }

    if (char === '`') {
      const ticks = ticksAt(text, i);
      if (!missing.has(ticks)) {
        const end = codeEnd(text, i, ticks);
        if (end >= 0) {
          const code = text.slice(i + ticks.length, end);
          // One space on both sides only keeps a backtick inside apart from the marks.
          add(`<code>${escapeHtml(code.trim() && code[0] === ' ' && code.at(-1) === ' ' ? code.slice(1, -1) : code)}</code>`);
          i = end + ticks.length;
          continue;
        }
        missing.add(ticks);
      }
      plain += ticks;
      i += ticks.length;
      continue;
    }

    const link = char === '[' || char === '!' ? targetAt(text, i) : null;
    if (link) {
      const { image, web, target } = link;
      const label = image ? escapeHtml(link.label || target) : inline(link.label || target, depth + 1, true);
      const picture = !inLink && pictures.get(target);
      const doc = !inLink && !image && documents.get(target);
      if (inLink) add(label);
      else if (picture && image) add(pictureHtml({ ...picture, label: link.label }));
      else if (picture) {
        linked.push({ ...picture, label: link.label });
        add(`<button type="button" class="pic-link" ${pictureData({ ...picture, label: link.label })}>${label}</button>`);
      }
      else if (doc) add(`<button type="button" class="doc-link" ${documentData(doc)}>${label}</button>`);
      // Nothing is loaded from the internet by itself, so a picture there is a link.
      else if (web) add(webLink(target, image ? `${label} ↗` : label));
      else if (image) add(escapeHtml(text.slice(i, link.end)));
      // The page cannot open a file, so its path is shown when pointing at the name.
      else add(`<span class="md-file" title="${escapeHtml(target)}">${label}</span>`);
      i = link.end;
      continue;
    }

    if (char === 'h' && !inLink && !WORD.test(before)) {
      const url = /^https?:\/\/[^\s<>"`|\u3000-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff00-\uffef]+/.exec(text.slice(i, i + 2000))?.[0]
        .replace(/[.,;:!?'*_~]+$/, '').replace(/^([^(]*)\)+$/, '$1');
      if (url && url.length > 8) { add(webLink(url, escapeHtml(url))); i += url.length; continue; }
    }

    for (const [mark, tag] of MARKS) {
      if (!text.startsWith(mark, i)) continue;
      const from = i + mark.length;
      // snake_case and 2 * 3 are not emphasis.
      if (/^\s|^$/.test(text.slice(from, from + 1)) || missing.has(mark) || (mark[0] === '_' && WORD.test(before))) continue;
      // Nor is the asterisk of a footnote or a folder: "price*, amount*", "apps/*, lib/*".
      if (mark === '*' && (before === '/' || WORD.test(before)) && PUNCTUATION.test(text[from]) && text[from] !== '*') continue;
      marks ??= onlyMarks(text);
      let end = marks.indexOf(mark, from + 1);
      while (end >= 0) {
        while (marks[end + mark.length] === mark[0]) end++;
        const single = mark.length > 1 || marks[end - 1] !== mark[0];
        if (single && !/[\s([{]/.test(text[end - 1]) && !(text[end - 1] === '/' && PATTERN.test(text.slice(end + mark.length, end + mark.length + 2))) && !(mark[0] === '_' && WORD.test(text[end + mark.length] || ''))) break;
        end = marks.indexOf(mark, end + mark.length);
      }
      if (end < 0) { missing.add(mark); continue; }
      add(`<${tag}>${inline(text.slice(from, end), depth + 1, inLink)}</${tag}>`);
      i = end + mark.length;
      continue scan;
    }
    plain += char;
    i++;
  }
  add('');
  return html;
}

const ANY_FENCE = /^\s*(?:(?:[-*+]|\d{1,9}[.)]) +)?(`{3,}|~{3,})/;

/** `list` holds the pictures that the server found in this text: { id, version, label, name, target }.
 * `docs` are the documents its links lead to: { id, title, targets }. */
export function markdownHtml(text, list = [], docs = []) {
  documents = new Map(docs.filter((doc) => doc.id).flatMap((doc) => doc.targets.map((target) => [target, doc])));
  pictures = new Map(list.filter((item) => item.target).map((item) => [item.target, item]));
  linked = [];
  let fence = '';
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((line) => {
    // Code keeps its tabs, which a Makefile needs when it is copied.
    const [start, found] = ANY_FENCE.exec(line) || [];
    const marks = found?.[0] === '`' && line.includes('`', start.length) ? undefined : found; // code within a line
    const inside = Boolean(fence);
    if (!fence) fence = marks || '';
    else if (marks && marks[0] === fence[0] && marks.length >= fence.length && line.trim() === marks) fence = '';
    return inside && !marks ? line : line.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, '    '));
  });
  return blocks(lines, 0);
}

const documentData = ({ id, title }) => `data-document="${escapeHtml(id)}" data-title="${escapeHtml(title)}"`;

function documentHtml(doc) {
  const { id, title, name, summary, asks, kind } = doc;
  const note = kind === 'html' ? `${name} · ${t('document_html')}` : kind === 'missing' ? `${name} · ${t('picture_gone')}` : summary || name;
  return `<div class="doc"><span class="doc-icon" aria-hidden="true">📄</span><div><b>${escapeHtml(title)}</b>` +
    `${asks ? `<span class="doc-asks">${escapeHtml(t('document_asks'))}</span>` : ''}<small>${escapeHtml(note)}</small></div>` +
    `${id ? `<button type="button" class="btn btn-ghost" ${documentData(doc)}>${escapeHtml(t('btn_document_open'))}</button>` : ''}</div>`;
}

/** An answer with the pictures and documents that were handed over next to its text. */
export const answerHtml = (text, list = [], docs = []) => markdownHtml(text, list, docs) +
  picturesHtml(list.filter((item) => !item.target)) + docs.filter((doc) => doc.card).map(documentHtml).join('');
