// src/links.mjs and public/app/links.js are the same file: the page and the server must find the same
// links, and neither can load the other's. A test compares them, so change both.

function withoutTitle(target) {
  const start = target.endsWith('"') ? target.lastIndexOf('"', target.length - 2) : -1;
  return start > 0 && !target[start - 1].trim() ? target.slice(0, start).trimEnd() : target;
}

/** The label and target of the link whose "[" is at `at`, or null. */
export function linkAt(text, at) {
  let depth = 0;
  let end = at;
  for (; end < text.length && end - at < 300; end++) {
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
      return { label, target: withoutTitle(text.slice(end + 2, i).trim()), end: i + 1 };
    }
  }
  return null;
}

/** Every link and image in a text: { image, start, end, label, target }. */
export function linksIn(text) {
  const found = [];
  const last = text.lastIndexOf('](');
  for (let i = text.indexOf('['); i >= 0 && i < last; i = text.indexOf('[', i + 1)) {
    const link = linkAt(text, i);
    if (link) found.push({ image: text[i - 1] === '!', start: text[i - 1] === '!' ? i - 1 : i, ...link });
  }
  return found;
}
