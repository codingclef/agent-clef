// Codex can run several commands from one JavaScript tool call. Which of them may ask the user is
// only visible in the script text. Whatever cannot be read from it is reported as uncertain.

const QUOTES = '"\'`';
export const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

const COMMAND_RE = /\bcmd["']?\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])+)\1/;
export function commandFromInput(input) {
  const m = COMMAND_RE.exec(String(input || '').slice(0, 20000));
  return m ? m[2].replace(/\\n/g, ' ').replace(/\\(["'`\\])/g, '$1') : '';
}

/** End of the string that opens at `start`: the index of its closing quote. */
function stringEnd(src, start) {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === quote) return i;
    else if (quote === '`' && src[i] === '$' && src[i + 1] === '{') i = placeholderEnd(src, i + 1);
  }
  return src.length;
}

/** The closing brace of a `${...}` in a template whose opening brace is at `start`. */
function placeholderEnd(src, start) {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (QUOTES.includes(src[i])) i = stringEnd(src, i);
    else if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return i;
  }
  return src.length;
}

/** The same text with comments and the contents of strings blanked, so only code is left. */
function codeOnly(src) {
  const out = [];
  let from = 0;
  let last = ''; // last code character, to tell a regular expression from a division
  const blank = (start, end) => {
    out.push(src.slice(from, start), src.slice(start, end).replace(/[^\n]/g, ' '));
    from = end;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (QUOTES.includes(c)) {
      const end = stringEnd(src, i);
      // A quoted property name is code.
      if (!/^\w+$/.test(src.slice(i + 1, Math.min(end, i + 40))) || !/^\s*:/.test(src.slice(end + 1, end + 10))) blank(i + 1, end);
      i = end;
      last = c;
    } else if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      const close = src[i + 1] === '/' ? src.indexOf('\n', i) : src.indexOf('*/', i) + 2;
      const end = close > i ? close : src.length;
      blank(i, end);
      i = end - 1;
    } else if (c === '/' && (!last || '(,=:[!&|?{};>'.includes(last))) {
      const m = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//.exec(src.slice(i, i + 2000));
      if (m) { blank(i + 1, i + m[0].length - 1); i += m[0].length - 1; }
      last = c;
    } else if (c.trim()) last = c;
  }
  out.push(src.slice(from));
  return out.join('');
}

/** For each opening bracket, where it closes. */
function closingBrackets(code) {
  const closes = new Map();
  const open = [];
  for (let i = 0; i < code.length; i++) {
    if ('([{'.includes(code[i])) open.push(i);
    else if (')]}'.includes(code[i]) && open.length > 0) closes.set(open.pop(), i);
  }
  return closes;
}

/** Where the bracket, or the expression, that starts at `start` ends. */
function blockEnd(code, closes, start) {
  if ('([{'.includes(code[start] || ' ')) return closes.get(start) ?? code.length;
  for (let i = start; i < code.length; i++) {
    if ('([{'.includes(code[i])) i = closes.get(i) ?? code.length;
    else if (')]};,'.includes(code[i])) return i;
  }
  return code.length;
}
const skipSpace = (code, i) => { while (/\s/.test(code[i] || '')) i++; return i; };

/** Parts of the script that can run more than once: loops and functions. */
function repeatedParts(code, closes) {
  const parts = [];
  const body = (i) => {
    const start = skipSpace(code, i);
    if (start >= code.length) return;
    // What lies inside a repeated part is covered by it.
    if (!parts.some(([from, to]) => start >= from && start < to)) parts.push([start, blockEnd(code, closes, start)]);
  };
  for (const m of code.matchAll(/=>|\bdo\b(?=\s*\{)/g)) body(m.index + m[0].length);
  // Loops, functions and methods: a parameter list followed by a body.
  for (const m of code.matchAll(/([\w$]+)\s*\(/g)) {
    if (['if', 'switch', 'catch', 'with'].includes(m[1])) continue;
    const loop = m[1] === 'for' || m[1] === 'while';
    if (!loop && !/^\s*[\w$,\s{}=[\].]*\)\s*\{/.test(code.slice(m.index + m[0].length, m.index + m[0].length + 300))) continue;
    body(blockEnd(code, closes, m.index + m[0].length - 1) + 1);
  }
  return parts;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' };
const unescape = (text) => text.replace(/\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([^]))/gi, (_, a, b, c, d) =>
  (d !== undefined ? ESCAPES[d] ?? d : String.fromCodePoint(Math.min(parseInt(a || b || c, 16), 0x10ffff))));

/** The string written at `i`, if the whole value is one string: its text, and its fixed parts. */
function stringAt(src, code, i) {
  if (!QUOTES.includes(src[i] || ' ')) return null;
  const end = stringEnd(src, i);
  if (!/[,;})\n]|^$/.test(code.slice(end + 1).trimStart()[0] || '')) return null;
  const parts = [];
  let from = i + 1;
  if (src[i] === '`') {
    for (let k = from; k < end; k++) {
      if (src[k] === '\\') k++;
      else if (src[k] === '$' && src[k + 1] === '{') {
        parts.push(src.slice(from, k));
        k = placeholderEnd(src, k + 1);
        from = k + 1;
      }
    }
  }
  parts.push(src.slice(from, end));
  return { text: oneLine(unescape(src.slice(i + 1, end))), parts: parts.map((p) => unescape(p).replace(/\s+/g, ' ')) };
}

const ESCALATED = 'require_escalated';
const MAX_STEPS = 200;
// A call that is not understood: it may ask, at any time.
const UNCLEAR = { command: true, stage: Infinity, repeats: true, loose: true, text: '', parts: null, asks: 'maybe' };
// These only record something and return at once.
const INSTANT_TOOLS = new Set(['update_plan', 'view_image', 'read_file', 'list_dir', 'grep_files']);

/**
 * The tool calls of a script in the order written. `asks` is 'yes', 'no' or 'maybe'. Calls with the
 * same `stage` start together. `loose` calls may be skipped, and `repeats` ones may run again.
 */
export function scriptSteps(src) {
  try {
    return readSteps(src);
  } catch { // nested too deeply
    return src.includes(ESCALATED) ? [UNCLEAR] : [];
  }
}

function readSteps(src) {
  const mentioned = src.includes(ESCALATED);
  const code = codeOnly(src);
  const closes = closingBrackets(code);
  const repeated = repeatedParts(code, closes);
  const branch = code.search(/\b(?:if|else|switch|catch|return|throw|break|continue)\b|&&|\|\||\?(?![.?])/);
  const names = new Set(['exec_command']);
  for (const m of code.matchAll(/([\w$]+)\s*=\s*tools\s*\.\s*exec_command\b(?!\s*\()/g)) names.add(m[1]);

  /** Does this object text ask to leave the sandbox? */
  function asks(start, end, nested = false) {
    if (code[start] !== '{') {
      const name = /^[\w$]+/.exec(code.slice(start, start + 100))?.[0];
      return name && !nested ? named(name) : 'maybe';
    }
    const own = code.slice(start, end);
    const key = /\bsandbox_permissions\b["']?\s*(:?)\s*/.exec(own);
    if (key) {
      const at = start + key.index + key[0].length;
      const value = stringAt(src, code, at);
      if (key[1] && value) return value.text === ESCALATED ? 'yes' : 'no';
      const name = key[1] ? /^([\w$]+)\s*[,}]/.exec(code.slice(at, at + 100))?.[1] : 'sandbox_permissions';
      return name && !nested ? named(name) : 'maybe';
    }
    const spread = /\.\.\.\s*([\w$]*)/.exec(own);
    return !spread ? 'no' : nested ? 'maybe' : named(spread[1]);
  }
  function named(name) {
    const m = name && new RegExp(`\\bconst\\s+${name.replace(/\$/g, '\\$&')}\\s*=\\s*`).exec(code);
    if (!m) return 'maybe';
    const at = m.index + m[0].length;
    const value = stringAt(src, code, at);
    if (value) return value.text === ESCALATED ? 'yes' : 'no';
    return code[at] === '{' ? asks(at, blockEnd(code, closes, at), true) : 'maybe';
  }

  const steps = [];
  let stage = 0;
  let previousEnd = 0;
  for (const m of code.matchAll(/(\bawait\s+)?\b(tools\s*\.\s*)?([\w$]+)\s*\(/g)) {
    const command = names.has(m[3]);
    if (!command && (!m[2] || INSTANT_TOOLS.has(m[3]))) continue;
    if (steps.length >= MAX_STEPS) return [...steps, UNCLEAR];
    const open = m.index + m[0].length - 1;
    const end = blockEnd(code, closes, open);
    const arg = skipSpace(code, open + 1);
    const key = command && /\bcmd["']?\s*:\s*/.exec(code.slice(arg, end));
    const value = key ? stringAt(src, code, arg + key.index + key[0].length) : null;
    if (steps.length > 0 && (m[1] || /;|\bawait\b|\b(?:const|let|var)\b/.test(code.slice(previousEnd, m.index)))) stage++;
    previousEnd = end;
    const repeats = repeated.some(([from, to]) => m.index >= from && m.index < to);
    steps.push({
      command, stage, repeats, text: value?.text || '', parts: value?.parts || null,
      loose: repeats || (branch >= 0 && m.index > branch),
      asks: command && mentioned ? asks(arg, end) : 'no',
    });
  }
  // Functions kept as text by an earlier script can contain anything.
  if (/\bload\s*\(/.test(code) && /\b(?:eval|Function)\s*\(/.test(code)) return [...steps, UNCLEAR];
  if (mentioned && !steps.some((step) => step.asks !== 'no')) {
    // Asked for in a way that is not understood here, unless it is only mentioned in some text.
    const literal = [...code.matchAll(/\bsandbox_permissions\b["']?\s*:\s*/g)]
      .some((m) => stringAt(src, code, m.index + m[0].length)?.text === ESCALATED);
    const value = [...src.matchAll(/["'`]require_escalated["'`]/g)].some((m) => code[m.index] === src[m.index]);
    if (literal || value) steps.push({ ...UNCLEAR, asks: literal && steps.length === 0 ? 'yes' : 'maybe' });
  }
  return steps;
}

/** How well a finished command fits a step: 3 exactly, 2 by its fixed parts, 1 not known, 0 not. */
export function fits(step, command) {
  if (!step.command) return 0;
  if (!step.parts || !command) return 1;
  if (step.parts.length === 1) return step.text === command ? 3 : 0;
  let at = 0;
  for (const [i, raw] of step.parts.entries()) {
    const part = i === 0 ? raw.trimStart() : i === step.parts.length - 1 ? raw.trimEnd() : raw;
    const found = i === step.parts.length - 1 ? command.length - part.length : command.indexOf(part, at);
    if (found < at || (i === 0 && found !== 0) || !command.startsWith(part, found)) return 0;
    at = found + part.length;
  }
  return 2;
}
