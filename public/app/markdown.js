import { escapeHtml } from './common.js';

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
const indentOf = (line) => line.length - line.trimStart().length;

function cells(line) {
  const row = line.trim().replace(/^\|/, '').replace(/((?:^|[^\\])(?:\\\\)*)\|$/, '$1');
  const found = [''];
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') found[found.length - 1] += row[++i];
    else if (row[i] === '|') found.push('');
    else found[found.length - 1] += row[i];
  }
  return found.map((cell) => cell.trim());
}

/** The alignment of each column when a table starts here, otherwise null. */
function tableAt(lines, i) {
  const rule = lines[i + 1];
  if (!lines[i].includes('|') || !rule?.includes('-') || !/^[\s|:-]+$/.test(rule)) return null;
  const marks = cells(rule);
  if (!marks.every((mark) => /^:?-+:?$/.test(mark)) || marks.length !== cells(lines[i]).length) return null;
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
  let width = 0; // where the text of the current item begins
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (isBlank(line)) { items.at(-1).push(''); continue; }
    const indent = indentOf(line);
    // Agents often indent by two under "1.", where three would be exact.
    if (items.length && indent >= Math.min(width, base + 2)) { items.at(-1).push(line.slice(Math.min(indent, width))); continue; }
    const m = ITEM.exec(line);
    if (m && !RULE.test(line)) {
      if (m[2].at(-1) !== kind) break;
      width = m[0].length - (m[3].length > 4 ? m[3].length - 1 : 0) + (m[3] ? 0 : 1);
      items.push([line.slice(width)]);
      continue;
    }
    if (isBlank(lines[i - 1]) || startsBlock(lines, i)) break;
    items.at(-1).push(line.trimStart());
  }
  const ordered = /\d/.test(marker);
  const first = ordered ? parseInt(marker, 10) : 1;
  const html = items.map((item) => {
    while (item.length && isBlank(item.at(-1))) item.pop();
    const task = /^\[([ xX])\] /.exec(item[0] || '');
    if (task) item[0] = `${task[1] === ' ' ? '☐' : '☑'} ${item[0].slice(4)}`;
    return `<li${task ? ' class="md-task"' : ''}>${blocks(item, depth + 1, !item.some(isBlank))}</li>`;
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
        body.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
      }
      i++;
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      // The headings of the window itself are h2, so those of an answer come below.
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2].trimEnd().replace(/ #+$/, '').trimEnd())}</h${level}>`);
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
        const values = cells(source);
        return `<tr>${align.map((side, n) => `<${tag}${side ? ` class="md-${side}"` : ''}>${inline(values[n] || '')}</${tag}>`).join('')}</tr>`;
      };
      const head = row(line, 'th');
      const body = [];
      for (i += 2; i < lines.length && !isBlank(lines[i]) && lines[i].includes('|'); i++) body.push(row(lines[i], 'td'));
      out.push(`<div class="md-table"><table><thead>${head}</thead><tbody>${body.join('')}</tbody></table></div>`);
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
    const html = inline(text.join('\n').trim());
    out.push(tight ? html : `<p>${html}</p>`);
  }
  return out.join('');
}

const WORD = /[\p{L}\p{N}_]/u;
const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WEB = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;

/** The label and target of the link whose "[" is at `at`, or null. */
function linkAt(text, at) {
  let depth = 0;
  let end = at;
  for (; end < text.length && end - at < 1000; end++) {
    if (text[end] === '\\') end++;
    else if (text[end] === '[') depth++;
    else if (text[end] === ']' && --depth === 0) break;
  }
  if (text[end] !== ']' || text[end + 1] !== '(') return null;
  const label = text.slice(at + 1, end);
  let i = end + 2;
  if (text[i] === '<') {
    const close = text.slice(i, i + 2000).search(/>\s*\)/);
    if (close < 0) return null;
    return { label, target: text.slice(i + 1, i + close), end: text.indexOf(')', i + close) + 1 };
  }
  // File names may contain spaces and matching brackets.
  for (depth = 1; i < text.length && i - end < 2000 && text[i] !== '\n'; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) {
      return { label, target: text.slice(end + 2, i).trim().replace(/\s+"[^"]*"$/, ''), end: i + 1 };
    }
  }
  return null;
}

const webLink = (url, html) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${html}</a>`;

const MARKS = [['**', 'strong'], ['__', 'strong'], ['~~', 'del'], ['*', 'em'], ['_', 'em']];

function inline(text, depth = 0, linked = false) {
  if (depth > MAX_DEPTH) return escapeHtml(text);
  let html = '';
  let plain = '';
  const missing = new Set(); // marks without an end further on, so they are not looked for again
  const add = (piece) => { html += escapeHtml(plain) + piece; plain = ''; };
  let i = 0;
  scan: while (i < text.length) {
    const char = text[i];
    const before = text[i - 1] || '';
    if (char === '\\' && PUNCTUATION.test(text[i + 1] || '')) { plain += text[i + 1]; i += 2; continue; }

    if (char === '`') {
      const ticks = /^`+/.exec(text.slice(i, i + 50))[0];
      if (!missing.has(ticks)) {
        let end = text.indexOf(ticks, i + ticks.length);
        while (end >= 0 && text[end + ticks.length] === '`') {
          while (text[end] === '`') end++;
          end = text.indexOf(ticks, end);
        }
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

    const isImage = char === '!' && text[i + 1] === '[';
    if (isImage || char === '[') {
      const link = linkAt(text, isImage ? i + 1 : i);
      if (link) {
        const web = WEB.test(link.target);
        // Nothing is loaded from the internet by itself, so a picture there is a link.
        if (isImage) add(web && !linked ? webLink(link.target, `${escapeHtml(link.label || link.target)} ↗`) : escapeHtml(text.slice(i, link.end)));
        else {
          const label = inline(link.label || link.target, depth + 1, true);
          // The page cannot open a file, so its path is shown when pointing at the name.
          add(linked ? label : web ? webLink(link.target, label) : `<span class="md-file" title="${escapeHtml(link.target)}">${label}</span>`);
        }
        i = link.end;
        continue;
      }
    }

    if (char === 'h' && !linked && !WORD.test(before)) {
      const url = /^https?:\/\/[^\s<>"`|\u3000-\u303f\uac00-\ud7a3\uff00-\uffef]+/.exec(text.slice(i, i + 2000))?.[0]
        .replace(/[.,;:!?'*_~]+$/, '').replace(/^([^(]*)\)+$/, '$1');
      if (url && url.length > 8) { add(webLink(url, escapeHtml(url))); i += url.length; continue; }
    }

    for (const [mark, tag] of MARKS) {
      if (!text.startsWith(mark, i)) continue;
      const from = i + mark.length;
      // snake_case and 2 * 3 are not emphasis.
      if (/^\s|^$/.test(text.slice(from, from + 1)) || missing.has(mark) || (mark[0] === '_' && WORD.test(before))) continue;
      let end = text.indexOf(mark, from + 1);
      while (end >= 0) {
        while (text[end + mark.length] === mark[0]) end++;
        const single = mark.length > 1 || text[end - 1] !== mark[0];
        if (single && !/\s/.test(text[end - 1]) && !(mark[0] === '_' && WORD.test(text[end + mark.length] || ''))) break;
        end = text.indexOf(mark, end + mark.length);
      }
      if (end < 0) { missing.add(mark); continue; }
      add(`<${tag}>${inline(text.slice(from, end), depth + 1, linked)}</${tag}>`);
      i = end + mark.length;
      continue scan;
    }
    plain += char;
    i++;
  }
  add('');
  return html;
}

export function markdownHtml(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
    .map((line) => line.replace(/^[ \t]+/, (lead) => lead.replace(/\t/g, '    ')));
  return blocks(lines, 0);
}
