// Loads public/index.html with its real scripts into a small DOM stand-in, so tests can act as a
// user and read the result. It covers only what the dashboard uses: no layout, CSS, native
// keyboard editing or real network. See docs/frontend-split.md for the limits.
// Scripts may be classic or ES modules; the same tests must pass before and after the split.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

// AGENTCLEF_PUBLIC_DIR lets the same tests check another copy of the app.
const PUBLIC_DIR = process.env.AGENTCLEF_PUBLIC_DIR
  || fileURLToPath(new URL('../../public', import.meta.url));

const VOID = new Set(['area', 'br', 'col', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);
const RAW = new Set(['script', 'style', 'textarea', 'title']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: '\u00a0' };
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name]);
const encode = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

class Target {
  listeners = {};
  addEventListener(type, fn, options) {
    (this.listeners[type] ||= []).push({ fn, once: Boolean(options?.once) });
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((l) => l.fn !== fn);
  }
  fire(event) {
    event.currentTarget = this;
    this[`on${event.type}`]?.(event);
    for (const l of [...(this.listeners[event.type] || [])]) {
      if (l.once) this.removeEventListener(event.type, l.fn);
      l.fn.call(this, event);
    }
  }
}

function makeEvent(type, init = {}) {
  return {
    type,
    bubbles: true,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    ...init,
  };
}

class Text {
  constructor(data) { this.data = data; }
  get textContent() { return this.data; }
}

class Element extends Target {
  constructor(tag, doc) {
    super();
    this.localName = tag;
    this.ownerDocument = doc;
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.style = {};
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.files = [];
    this.dataset = new Proxy({}, {
      get: (_, key) => (typeof key === 'string' ? this.attrs.get(`data-${kebab(key)}`) : undefined),
      set: (_, key, value) => { this.attrs.set(`data-${kebab(key)}`, String(value)); return true; },
      has: (_, key) => this.attrs.has(`data-${kebab(key)}`),
      deleteProperty: (_, key) => { this.attrs.delete(`data-${kebab(key)}`); return true; },
    });
    const classes = () => (this.attrs.get('class') || '').split(/\s+/).filter(Boolean);
    const write = (list) => this.attrs.set('class', [...new Set(list)].join(' '));
    this.classList = {
      contains: (name) => classes().includes(name),
      add: (...names) => write([...classes(), ...names]),
      remove: (...names) => write(classes().filter((name) => !names.includes(name))),
      toggle(name, force = !this.contains(name)) {
        this[force ? 'add' : 'remove'](name);
        return force;
      },
    };
  }

  get tagName() { return this.localName.toUpperCase(); }
  get children() { return this.childNodes.filter((n) => n instanceof Element); }
  get firstElementChild() { return this.children[0] || null; }
  get parentElement() { return this.parentNode; }
  get isConnected() { return this === this.ownerDocument.documentElement || Boolean(this.parentNode?.isConnected); }
  get className() { return this.attrs.get('class') || ''; }
  set className(value) { this.attrs.set('class', String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }

  append(...nodes) {
    for (const item of nodes) {
      const node = typeof item === 'string' ? new Text(item) : item;
      node.remove?.();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
    this.parentNode = null;
  }
  // There is no layout here: a test that needs positions sets `rect`.
  getBoundingClientRect() { return this.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(String(value ?? '') ? [String(value)] : [])); }
  get innerHTML() {
    return this.childNodes.map((n) => {
      if (n instanceof Text) return encode(n.data);
      const attrs = [...n.attrs].map(([k, v]) => ` ${k}="${encode(v).replace(/"/g, '&quot;')}"`).join('');
      return `<${n.localName}${attrs}>${VOID.has(n.localName) ? '' : `${n.innerHTML}</${n.localName}>`}`;
    }).join('');
  }
  set innerHTML(html) {
    this.replaceChildren();
    parseInto(this, String(html));
  }

  *walk() {
    for (const child of this.children) {
      yield child;
      yield* child.walk();
    }
  }
  matches(selector) {
    return selector.split(',').some((part) => matchChain(this, part.trim().split(/\s+/)));
  }
  contains(node) {
    for (let el = node; el; el = el.parentNode) if (el === this) return true;
    return false;
  }
  closest(selector) {
    for (let el = this; el; el = el.parentNode) if (el.matches(selector)) return el;
    return null;
  }
  querySelectorAll(selector) { return [...this.walk()].filter((el) => el.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  get options() { return this.localName === 'select' ? this.querySelectorAll('option') : undefined; }
  get selectedOption() {
    if (this.chosen === null) return null;
    const options = this.options;
    return options.includes(this.chosen) ? this.chosen
      : options.find((o) => o.hasAttribute('selected')) || options[0] || null;
  }
  get value() {
    if (this.localName === 'select') return this.selectedOption?.value ?? '';
    if (this.localName === 'option') return this.getAttribute('value') ?? this.textContent;
    if (this.localName === 'textarea') return this.typed ?? this.textContent;
    return this.typed ?? this.getAttribute('value') ?? '';
  }
  set value(next) {
    const value = String(next ?? '');
    if (this.localName === 'select') {
      this.chosen = this.options.find((o) => o.value === value) || null;
    } else if (this.localName === 'option') {
      this.setAttribute('value', value);
    } else if (value !== this.value) {
      // Like a browser, replacing the text moves the caret to the end.
      this.typed = value;
      this.selectionStart = this.selectionEnd = value.length;
    }
  }
  get checked() { return this.isChecked ?? this.hasAttribute('checked'); }
  set checked(on) {
    this.isChecked = Boolean(on);
    if (!on || this.type !== 'radio') return;
    for (const el of this.ownerDocument.querySelectorAll('input')) {
      if (el !== this && el.type === 'radio' && el.name === this.name) el.isChecked = false;
    }
  }

  get open() { return this.hasAttribute('open'); }
  showModal() { this.setAttribute('open', ''); }
  close() {
    if (!this.open) return;
    this.removeAttribute('open');
    this.dispatchEvent(makeEvent('close', { bubbles: false }));
  }
  focus() { if (!this.disabled) this.ownerDocument.focused = this; }
  blur() { if (this.ownerDocument.focused === this) this.ownerDocument.focused = null; }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }

  dispatchEvent(event) {
    event.target = this;
    for (let el = this; el; el = event.bubbles ? el.parentNode : null) {
      el.fire(event);
      if (event.stopped) break;
    }
    return !event.defaultPrevented;
  }
  requestSubmit() {
    const invalid = this.querySelectorAll('[required]').some((el) => !el.disabled && !el.value);
    if (!invalid) this.dispatchEvent(makeEvent('submit'));
  }
  click() {
    if (this.disabled) return;
    const toggles = this.localName === 'input' && ['checkbox', 'radio'].includes(this.type);
    if (toggles) this.checked = this.type === 'radio' || !this.checked;
    if (!this.dispatchEvent(makeEvent('click'))) return;
    if (toggles) {
      this.dispatchEvent(makeEvent('input'));
      this.dispatchEvent(makeEvent('change'));
    }
    if (this.localName === 'button' && this.type === 'submit') this.closest('form')?.requestSubmit();
  }
}

for (const name of ['id', 'title', 'name', 'placeholder', 'href', 'src', 'lang']) {
  Object.defineProperty(Element.prototype, name, {
    get() { return this.getAttribute(name) || ''; },
    set(value) { this.setAttribute(name, value); },
  });
}
Object.defineProperty(Element.prototype, 'type', {
  get() { return this.getAttribute('type') || (this.localName === 'button' ? 'submit' : 'text'); },
  set(value) { this.setAttribute('type', value); },
});
for (const name of ['disabled', 'hidden']) {
  Object.defineProperty(Element.prototype, name, {
    get() { return this.hasAttribute(name); },
    set(on) { if (on) this.setAttribute(name, ''); else this.removeAttribute(name); },
  });
}

function matchChain(el, chain) {
  if (!matchOne(el, chain[chain.length - 1])) return false;
  if (chain.length === 1) return true;
  for (let up = el.parentNode; up; up = up.parentNode) {
    if (matchChain(up, chain.slice(0, -1))) return true;
  }
  return false;
}

function matchOne(el, selector) {
  let rest = selector;
  const take = (re) => {
    const m = re.exec(rest);
    if (m) rest = rest.slice(m[0].length);
    return m;
  };
  const tag = take(/^[a-zA-Z][\w-]*|^\*/);
  if (tag && tag[0] !== '*' && el.localName !== tag[0].toLowerCase()) return false;
  while (rest) {
    let m;
    if ((m = take(/^#([\w-]+)/))) { if (el.id !== m[1]) return false; }
    else if ((m = take(/^\.([\w-]+)/))) { if (!el.classList.contains(m[1])) return false; }
    else if ((m = take(/^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([\w-]+)))?\]/))) {
      const want = m[2] ?? m[3] ?? m[4];
      if (!el.hasAttribute(m[1]) || (want !== undefined && el.getAttribute(m[1]) !== want)) return false;
    } else if (take(/^:checked/)) { if (!el.checked) return false; }
    else throw new Error(`tests/helpers/page.mjs does not support the selector "${selector}"`);
  }
  return true;
}

function parseInto(root, html) {
  // As forgiving as a browser about broken attributes, so a half-escaped tag still counts as a tag.
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-zA-Z][\w-]*)((?:[\s/]+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"'][^\s>]*))?)*)[\s/]*>/gi;
  let parent = root;
  let at = 0;
  const text = (s) => { if (s) parent.append(decode(s)); };
  for (let m = token.exec(html); m; m = token.exec(html)) {
    text(html.slice(at, m.index));
    at = token.lastIndex;
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) {
      for (let el = parent; el !== root; el = el.parentNode) {
        if (el.localName === tag) { parent = el.parentNode; break; }
      }
      continue;
    }
    const el = new Element(tag, root.ownerDocument);
    for (const a of m[3].matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'][^\s>]*)))?/g)) {
      el.attrs.set(a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ''));
    }
    parent.append(el);
    if (RAW.has(tag)) {
      const end = html.toLowerCase().indexOf(`</${tag}`, at);
      const body = html.slice(at, end < 0 ? html.length : end);
      if (body) el.append(tag === 'script' || tag === 'style' ? body : decode(body));
      at = token.lastIndex = end < 0 ? html.length : html.indexOf('>', end) + 1;
    } else if (!VOID.has(tag)) {
      parent = el;
    }
  }
  text(html.slice(at));
}

function makeDocument(html) {
  const doc = new Target();
  const holder = new Element('holder', doc);
  parseInto(holder, html);
  doc.documentElement = holder.querySelector('html');
  doc.documentElement.parentNode = null;
  doc.body = doc.documentElement.querySelector('body');
  const all = (selector) => [doc.documentElement, ...doc.documentElement.walk()].filter((el) => el.matches(selector));
  doc.querySelectorAll = all;
  doc.querySelector = (selector) => all(selector)[0] || null;
  doc.getElementById = (id) => all(`#${id}`)[0] || null;
  doc.createElement = (tag) => new Element(tag, doc);
  doc.dispatchEvent = (event) => doc.fire(event);
  doc.visibilityState = 'visible';
  const title = doc.querySelector('title');
  Object.defineProperty(doc, 'title', {
    get: () => title.textContent,
    set: (value) => { title.textContent = value; },
  });
  Object.defineProperty(doc, 'activeElement', {
    get: () => (doc.focused?.isConnected ? doc.focused : doc.body),
  });
  return doc;
}

function makeStorage(data, isFull = () => false) {
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      if (isFull(key)) throw new Error('QuotaExceededError');
      data[key] = String(value);
    },
    removeItem: (key) => { delete data[key]; },
    key: (i) => Object.keys(data)[i] ?? null,
    get length() { return Object.keys(data).length; },
  };
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};

let pageCount = 0;
const pages = (globalThis.__agentclefTestPages = {});

/**
 * Open the dashboard. `routes` maps "METHOD /path" to a value, an Error (sent as a 400 response),
 * or a function of the request body returning either, or a promise of either.
 */
export async function openPage(t, { snapshot, routes = {}, local = {}, session = {} } = {}) {
  const document = makeDocument(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'));
  const requests = [];
  const streams = [];
  let timers = [];
  let clock = 0;

  const env = {
    document,
    console,
    URL,
    URLSearchParams,
    localStorage: makeStorage(local, (key) => (typeof page.storageFull === 'function' ? page.storageFull(key) : page.storageFull)),
    sessionStorage: makeStorage(session),
    navigator: { platform: 'MacIntel', language: 'ko', clipboard: { writeText: async (s) => { page.clipboard = s; } } },
    confirm: () => page.confirmAnswer,
    setTimeout: (fn, ms = 0) => { timers.push({ id: ++clock, fn, at: page.now + ms }); return clock; },
    clearTimeout: (id) => { timers = timers.filter((timer) => timer.id !== id); },
    setInterval: (fn, every = 0) => { timers.push({ id: ++clock, fn, every, at: page.now + every }); return clock; },
    clearInterval: (id) => env.clearTimeout(id),
    Event: function Event(type) { return makeEvent(type, { bubbles: false }); },
    Option: function Option(text = '', value = text) {
      const el = document.createElement('option');
      el.textContent = text;
      el.value = value;
      return el;
    },
    EventSource: class extends Target {
      constructor(url) {
        super();
        this.url = url;
        streams.push(this);
      }
      close() { this.closed = true; }
    },
    FileReader: class extends Target {
      readAsDataURL(file) {
        this.result = `data:${file.type};base64,${file.content}`;
        Promise.resolve().then(() => this.fire(makeEvent('load')));
      }
    },
    fetch: async (url, { method = 'GET', body } = {}) => {
      const request = { method, path: String(url), body: body === undefined ? undefined : JSON.parse(body) };
      requests.push(request);
      let answer = routes[`${method} ${request.path}`];
      if (answer === undefined && request.path === '/api/state') answer = page.snapshot;
      if (typeof answer === 'function') answer = answer(request.body);
      // Like the server: an address nobody answers is an error, not an empty success.
      if (answer === undefined && method === 'GET') answer = new Error('Not Found');
      answer = await answer;
      const failed = answer instanceof Error;
      const text = JSON.stringify(failed ? { error: answer.message, code: answer.code } : answer ?? {});
      return { ok: !failed, status: failed ? 400 : 200, json: async () => JSON.parse(text) };
    },
  };
  env.window = env;
  env.innerWidth = 1000;
  const windowEvents = new Target();
  env.addEventListener = (type, fn) => windowEvents.addEventListener(type, fn);

  const visible = (el) => {
    for (let up = el; up; up = up.parentNode) {
      if (up.classList.contains('hidden') || up.hidden || (up.localName === 'dialog' && !up.open) || up.getAttribute('aria-hidden') === 'true') return false;
    }
    return el.isConnected;
  };
  const find = (target) => {
    const el = typeof target === 'string' ? document.querySelector(target) : target;
    assert.ok(el, `${target} is on the page`);
    return el;
  };
  // A user can act only on what is shown and enabled.
  const usable = (target) => {
    const el = find(target);
    assert.ok(visible(el), `${typeof target === 'string' ? target : el.localName} is visible`);
    assert.ok(!el.disabled, `${typeof target === 'string' ? target : el.localName} is enabled`);
    return el;
  };

  const page = {
    resize(width) {
      env.innerWidth = width;
      windowEvents.fire(makeEvent('resize'));
    },
    /** Another tab with the same `local` changed something. */
    async storageChanged(key = null, newValue = null) {
      windowEvents.fire(makeEvent('storage', { key, newValue }));
      await settle();
    },
    document,
    requests,
    routes,
    local,
    snapshot,
    now: 0,
    confirmAnswer: true,
    settle,
    $: find,
    $$: (selector) => document.querySelectorAll(selector),
    text: (target) => find(target).textContent,
    isVisible: (target) => visible(find(target)),
    /** Requests that change something, or reads whose path contains `match`. */
    sent: (method, match = '') => requests.filter((r) => r.method === method && r.path.includes(match)),
    async click(target) {
      usable(target).click();
      await settle();
    },
    async type(target, value) {
      const el = usable(target);
      el.focus();
      el.value = value;
      el.dispatchEvent(makeEvent('input'));
      await settle();
    },
    async choose(target, value) {
      const el = usable(target);
      assert.ok(el.options.some((o) => o.value === value), `${target} offers "${value}"`);
      el.value = value;
      el.dispatchEvent(makeEvent('input'));
      el.dispatchEvent(makeEvent('change'));
      await settle();
    },
    async press(target, key, init = {}) {
      usable(target).dispatchEvent(makeEvent('keydown', { key, ...init }));
      await settle();
    },
    async attach(target, files) {
      const el = find(target);
      el.files = files;
      el.dispatchEvent(makeEvent('change'));
      await settle();
    },
    /** Deliver a server update over the live stream. */
    async push(next) {
      page.snapshot = next;
      const open = streams.filter((s) => !s.closed);
      assert.equal(open.length, 1, 'exactly one live stream is open');
      open[0].fire(makeEvent('message', { data: JSON.stringify(next) }));
      await settle();
    },
    async dropStream() {
      const open = streams.filter((s) => !s.closed);
      open[0].fire(makeEvent('error'));
      await settle();
      return open[0];
    },
    async advance(ms) {
      page.now += ms;
      const due = timers.filter((timer) => timer.at <= page.now);
      timers = timers.filter((timer) => timer.at > page.now);
      for (const timer of due) if (timer.every) timers.push({ ...timer, at: page.now + timer.every });
      for (const timer of due.sort((a, b) => a.at - b.at)) timer.fn();
      await settle();
    },
  };

  await runScripts(t, document, env);
  await settle();
  return page;
}

async function runScripts(t, document, env) {
  const scripts = document.querySelectorAll('script');
  const fileOf = (el) => path.join(PUBLIC_DIR, el.getAttribute('src').replace(/[?#].*$/, ''));
  const modules = scripts.filter((el) => el.type === 'module');
  const context = vm.createContext(env);
  const declared = (code) => [...code.matchAll(/^(?:export )?(?:const|let|class|(?:async )?function) (\w+)/gm)].map((m) => m[1]);
  const shared = {};
  for (const el of scripts.filter((s) => !modules.includes(s))) {
    const code = el.hasAttribute('src') ? fs.readFileSync(fileOf(el), 'utf8') : el.textContent;
    vm.runInContext(code, context, { filename: el.getAttribute('src') || 'inline script' });
    // Modules can read what a classic script declares at its top level.
    for (const name of declared(code)) shared[name] = vm.runInContext(name, context);
  }
  if (modules.length === 0) return;

  // Modules cannot run in a vm context without a Node flag. Give every page its own copy instead,
  // with the page globals bound on the first line so parallel pages never share state.
  const id = ++pageCount;
  pages[id] = { ...env, ...shared };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentclef-page-'));
  t.after(() => {
    delete pages[id];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const copy = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.isDirectory()) copy(source, path.join(to, entry.name));
      else if (/\.m?js$/.test(entry.name)) {
        const code = fs.readFileSync(source, 'utf8');
        const own = new Set(declared(code));
        const names = Object.keys(pages[id]).filter((name) => /^\w+$/.test(name) && !own.has(name));
        fs.writeFileSync(path.join(to, entry.name),
          `const { ${names.join(', ')} } = globalThis.__agentclefTestPages[${id}]; ${code}`);
      }
    }
  };
  copy(PUBLIC_DIR, dir);
  for (const el of modules) {
    await import(pathToFileURL(path.join(dir, path.relative(PUBLIC_DIR, fileOf(el)))));
  }
}
