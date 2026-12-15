/**
 * Tests for the pill — the one piece of UI a user has to click.
 *
 * `capture.test.mjs` deliberately stubs a *broken* DOM (`createElement`
 * throws) to prove capture keeps working without one. That is a good property
 * to hold, but it left the pill entirely unexercised: `buildPill` threw, `boot`
 * caught it, logging is off by default, and so a pill that never rendered was
 * indistinguishable from one that did.
 *
 * So this harness gives the script a DOM that behaves and insists the pill
 * appears. It also covers the two ways the script can take x.com down:
 * patching page objects without `exportFunction` on Firefox, and the decision
 * to patch at all.
 *
 * Run:  node userscript/test/pill.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const SCRIPT = readFileSync(join(root, 'userscript', 'xitter-dl-capture.user.js'), 'utf8');

/** A DOM small enough to read and complete enough for the pill to build. */
function makeDom() {
  const shadows = [];

  const makeElement = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      childNodes: [],
      style: { cssText: '' },
      id: '',
      className: '',
      hidden: false,
      disabled: false,
      isConnected: false,
      textContent: '',
      placeholder: '',
      maxLength: 0,
      autocomplete: '',
      spellcheck: true,
      parentNode: null,
      listeners: Object.create(null),
      attributes: Object.create(null),
      setAttribute(name, value) {
        el.attributes[name] = String(value);
      },
      getAttribute(name) {
        return el.attributes[name] ?? null;
      },
      removeAttribute(name) {
        delete el.attributes[name];
      },
      toggleAttribute(name, on) {
        if (on) el.setAttribute(name, '');
        else el.removeAttribute(name);
      },
      appendChild(child) {
        child.parentNode = el;
        child.isConnected = true;
        el.childNodes.push(child);
        return child;
      },
      addEventListener(type, fn) {
        (el.listeners[type] || (el.listeners[type] = [])).push(fn);
      },
      focus() {
        el.focused = true;
      },
      attachShadow() {
        const sr = makeElement('#shadow-root');
        sr.host = el;
        el.shadowRoot = sr;
        shadows.push(sr);
        return sr;
      },
    };
    Object.defineProperty(el, 'innerHTML', {
      get: () => '',
      set: () => {
        el.childNodes.length = 0;
      },
    });
    return el;
  };

  const documentElement = makeElement('html');
  const body = makeElement('body');
  documentElement.appendChild(body);

  return {
    doc: {
      documentElement, body, createElement: makeElement,
      createElementNS: (_namespace, tag) => makeElement(tag),
      addEventListener() {}, removeEventListener() {},
    },
    documentElement,
    body,
    shadows,
  };
}

/** Walk a tree (through shadow roots too) collecting matches. */
function findAll(node, pred, out = []) {
  for (const child of node.childNodes || []) {
    if (pred(child)) out.push(child);
    findAll(child, pred, out);
  }
  if (node.shadowRoot) findAll(node.shadowRoot, pred, out);
  return out;
}

const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; rv:130.0) Gecko/20100101 Firefox/130.0';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';

/**
 * @param {object}  o
 * @param {boolean} o.firefox    Which navigator.userAgent to present.
 * @param {boolean} o.exported   Whether `exportFunction` exists, as on Firefox.
 * @param {object}  o.stored     GM storage, e.g. { hookNetwork: false }.
 */
function boot({ firefox = false, exported = false, stored = {}, path = '/i/bookmarks', noBody = false, request = () => {}, setupDom, clock } = {}) {
  const dom = makeDom();
  setupDom?.(dom);
  if (noBody) dom.doc.body = null;
  const values = new Map(Object.entries(stored));
  const messages = [];
  // Recorded so a test can prove the script installs none of them. See the
  // regression guard at the bottom of this file.
  const observers = [];
  // Intervals are recorded rather than run: `boot` starts a 20 s flush timer and
  // a 500 ms route poll, and neither should fire in a unit test. A test that
  // wants one drives it by hand.
  const intervals = [];

  // Kept as named references so a test can prove the script left them alone.
  const pageFetch = async () => ({ ok: true, clone: () => ({ text: async () => '{}' }) });
  const xhrOpen = function () {};
  const xhrSend = function () {};

  const win = {
    crypto: {
      getRandomValues(a) {
        for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255;
        return a;
      },
    },
    navigator: { userAgent: firefox ? FIREFOX_UA : CHROME_UA },
    location: { pathname: path },
    document: dom.doc,
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        observers.push(this);
      }
      observe(target, opts) {
        this.target = target;
        this.opts = opts;
      }
      disconnect() {
        this.disconnected = true;
      }
    },
    fetch: pageFetch,
    XMLHttpRequest: function () {},
  };
  win.XMLHttpRequest.prototype = { open: xhrOpen, send: xhrSend };

  const targets = [];
  const ctx = vm.createContext({
    unsafeWindow: win,
    ...clock,
    navigator: win.navigator,
    // The sandbox a userscript actually runs in has `location` and `document`
    // as globals, so the harness has to as well. Leaving `location` out made
    // the load beacon throw into its own catch block and vanish — the script
    // looked silent here while being fine in Firefox, which is the opposite of
    // what a harness is for. Same object as `win.location`, so mutating the one
    // to simulate navigation moves both.
    location: win.location,
    document: dom.doc,
    GM_getValue: (k, d) => (values.has(k) ? values.get(k) : d),
    GM_setValue: (k, v) => void values.set(k, v),
    GM_xmlhttpRequest: request,
    GM_registerMenuCommand() {},
    ...(exported
      ? {
          exportFunction: (fn, target) => {
            targets.push(target);
            const clone = function (...args) {
              return fn.apply(this, args);
            };
            clone.exported = true;
            return clone;
          },
          cloneInto: (obj, _target) => ({ ...obj, __cloned: true }),
        }
      : {}),
    console: {
      info: (...a) => messages.push(['info', a.join(' ')]),
      warn: (...a) => messages.push(['warn', a.join(' ')]),
      log: (...a) => messages.push(['log', a.join(' ')]),
      error: (...a) => messages.push(['error', a.join(' ')]),
    },
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms, runs: 0, cleared: false });
      return intervals.length;
    },
    clearInterval: (id) => {
      const it = intervals[id - 1];
      if (it) it.cleared = true;
    },
    URL,
  });

  vm.runInContext(SCRIPT, ctx);

  const anchor = dom.body
    ? dom.body.childNodes.find((n) => n.id === 'xdl-capture-pill')
    : null;
  const byLevel = (l) => messages.filter(([level]) => level === l).map(([, m]) => m);
  const pillText = () => findAll(anchor, (n) => n.className === 'pill')[0].getAttribute('aria-label');

  return {
    dom,
    win,
    anchor,
    pillText,
    targets,
    messages,
    observers,
    intervals,
    warnings: byLevel('warn'),
    errors: byLevel('error'),
    values,
    originals: { fetch: pageFetch, xhrOpen, xhrSend },
  };
}

// ── the pill ─────────────────────────────────────────────────────────────────

test('the pill is built and attached to the page', () => {
  const { anchor, warnings, errors } = boot();
  const why = [...warnings, ...errors].join(' | ') || 'none';

  assert.ok(anchor, `no #xdl-capture-pill was appended. reported: ${why}`);
  assert.ok(anchor.shadowRoot, 'the pill must live in a shadow root so x.com cannot restyle it');
  assert.equal(findAll(anchor, (n) => n.className === 'pill').length, 1);
});

test('the pill is attached to <body>, never <html>', () => {
  // At document-start `<body>` does not exist. Falling back to documentElement
  // injected a div into the root element mid-parse.
  const { dom } = boot();
  assert.equal(
    dom.documentElement.childNodes.includes(
      dom.body.childNodes.find((n) => n.id === 'xdl-capture-pill')
    ),
    false,
    'the pill must not be a child of <html>'
  );
});

test('the capture button follows the right-hand stack as videos dock and controls change', () => {
  let bottom = 849;
  let rows = 2;
  const native = [0, 1, 2].map(index => ({
    get isConnected() { return index < rows; },
    getBoundingClientRect() {
      const top = bottom - index * 73;
      return { left: 619, right: 679, top, bottom: top + 60, width: 60, height: 60 };
    },
    matches: () => true,
    closest: () => null,
  }));
  const player = {
    getBoundingClientRect: () => ({ top: 490, bottom: 912, right: 679, width: 644, height: 422 }),
    querySelector: () => true,
  };
  const { anchor, intervals } = boot({
    setupDom({ doc, documentElement }) {
      documentElement.clientWidth = 702;
      documentElement.clientHeight = 921;
      doc.defaultView = {
        addEventListener() {},
        getComputedStyle: () => ({ position: 'fixed', backgroundColor: 'rgb(0, 0, 0)' }),
      };
      doc.elementsFromPoint = (x, y) => {
        if (x < 619 || x > 679) return [];
        if (bottom < 490 && y >= 490) return [player];
        return native.slice(0, rows).filter(el => {
          const rect = el.getBoundingClientRect();
          return y >= rect.top && y < rect.bottom;
        });
      };
    },
  });
  const get = cls => findAll(anchor, n => n.className === cls)[0];
  const dock = get('dock');
  const refresh = intervals.find(i => i.ms === 500).fn;
  assert.equal(dock.style.cssText, '--edge:23px;--base:158px;--size:60px');
  get('pill').listeners.click[0]();
  const input = findAll(anchor, n => n.tagName === 'INPUT')[0];
  input.value = 'ABCD';
  bottom = 417;
  refresh();
  assert.equal(dock.style.cssText, '--edge:23px;--base:590px;--size:60px');
  assert.equal(dock.getAttribute('data-side'), '');
  rows = 3;
  refresh();
  assert.equal(dock.style.cssText, '--edge:23px;--base:663px;--size:60px');
  assert.equal(get('panel').hidden, false);
  assert.equal(findAll(anchor, n => n.tagName === 'INPUT')[0].value, 'ABCD');
  rows = 0;
  refresh();
  assert.equal(dock.style.cssText, '--edge:23px;--base:443px;--size:56px');
  bottom = 849;
  refresh();
  assert.equal(dock.style.cssText, '');
  assert.equal(dock.getAttribute('data-side'), null);
});

test('the pill shows the unpaired state before any pairing', () => {
  const { anchor, pillText } = boot();
  assert.match(pillText(), /xitter-dl · Not paired/);

  const pill = findAll(anchor, (n) => n.className === 'pill')[0];
  assert.equal(pill.tagName, 'BUTTON');
  assert.equal(findAll(pill, (n) => n.tagName === 'SVG').length, 1);
  const dot = findAll(pill, (n) => n.className.startsWith('dot'));
  assert.equal(dot.length, 1);
  assert.match(dot[0].className, /unpaired/);
});

test('clicking the pill opens a panel with a pairing code input', () => {
  const { anchor } = boot();

  const pill = findAll(anchor, (n) => n.className === 'pill')[0];
  const panel = findAll(anchor, (n) => n.className === 'panel')[0];
  assert.equal(panel.hidden, true, 'the panel starts closed');

  pill.listeners.click[0]();
  assert.equal(panel.hidden, false, 'clicking the pill should open the panel');
  assert.equal(pill.getAttribute('aria-expanded'), 'true');

  const input = findAll(panel, (n) => n.tagName === 'INPUT')[0];
  assert.ok(input, 'the open panel must offer somewhere to type the code');
  assert.equal(input.placeholder, 'ABCD-2345');
  assert.ok(findAll(panel, (n) => n.tagName === 'BUTTON').length, 'and a way to submit it');
  anchor.shadowRoot.listeners.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(pill.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.hidden, true);
  assert.ok(pill.focused);
});

test('the feather reverses from the current outline and rests without an animation loop', () => {
  let now = 0, seq = 0, reduced = false;
  const frames = new Map();
  const tick = ms => {
    now += ms;
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) callback(now);
  };
  const { anchor } = boot({
    clock: {
      performance: { now: () => now },
      requestAnimationFrame(fn) { frames.set(++seq, fn); return seq; },
      cancelAnimationFrame(id) { frames.delete(id); },
    },
    setupDom({ doc }) {
      doc.defaultView = {
        matchMedia: () => ({ matches: reduced }),
        getComputedStyle: () => ({ borderRadius: '16px', backgroundColor: 'rgb(0, 0, 0)' }),
      };
    },
  });
  const get = cls => findAll(anchor, el => el.className === cls)[0];
  const pill = get('pill'), panel = get('panel');
  const click = pill.listeners.click[0];
  Object.assign(pill, { offsetWidth: 56, clientLeft: 1, clientTop: 1 });
  Object.assign(findAll(pill, el => el.tagName === 'SPAN')[0],
    { offsetLeft: 41, offsetTop: 41, offsetWidth: 8, offsetHeight: 8 });
  Object.assign(panel, { offsetWidth: 280, offsetHeight: 160,
    getBoundingClientRect: () => ({ left: 100, right: 380, bottom: 320 }) });
  get('state').childNodes[0].getBoundingClientRect = () => ({ left: 190, top: 182, width: 6, height: 6 });
  const path = findAll(anchor, el => el.getAttribute('class') === 'liquid')[0].childNodes[0];
  click();
  const start = path.getAttribute('d');
  tick(135);
  const neck = path.getAttribute('d');
  assert.notEqual(neck, start);
  assert.doesNotMatch(neck, /NaN|Infinity/);
  click();
  assert.equal(path.getAttribute('d'), neck);
  assert.equal(panel.inert, true);
  assert.equal(frames.size, 1);
  tick(40);
  click();
  tick(500);
  assert.equal(frames.size, 0);
  assert.equal(panel.hidden, false);
  assert.equal(panel.inert, false);
  assert.equal(get('dock').getAttribute('data-flow'), null);
  click();
  tick(300);
  assert.equal(panel.hidden, true);
  assert.equal(frames.size, 0);
  reduced = true;
  click();
  assert.equal(panel.hidden, false);
  click();
  assert.equal(panel.hidden, true);
  assert.equal(frames.size, 0);
});

test('a saved pairing reports offline until the desktop responds, then shows available updates', async () => {
  let online = false;
  const { anchor, pillText, intervals } = boot({
    stored: { secret: 'fixture' },
    request(opts) {
      if (!online) return opts.onerror();
      const probe = new URL(opts.url).searchParams.get('probe');
      const body = probe ? { app: 'xitter-dl', probe } : { bundledScriptVersion: '99.0.0' };
      opts.onload({ status: 200, responseText: JSON.stringify(body) });
    },
  });
  const pill = findAll(anchor, (n) => n.className === 'pill')[0];
  pill.listeners.click[0]();
  assert.match(pillText(), /Checking/);
  await new Promise(setImmediate);
  assert.match(pillText(), /App offline/);
  assert.ok(findAll(anchor, (n) => n.className === 'dot warn').length);
  assert.equal(findAll(anchor, (n) => n.textContent.includes('are being filed')).length, 0);
  online = true;
  intervals.find((i) => i.ms === 60000).fn();
  await new Promise(setImmediate);
  assert.match(pillText(), /Connected · Update available/);
  assert.ok(findAll(anchor, (n) => n.className === 'dot ok').length);
});

test('unpairing while the app checks its connection ignores a late success', async () => {
  let reply;
  const { anchor, pillText, values } = boot({
    stored: { secret: 'fixture' },
    request(opts) {
      const probe = new URL(opts.url).searchParams.get('probe');
      if (probe) opts.onload({ status: 200, responseText: JSON.stringify({ app: 'xitter-dl', probe }) });
      else reply = opts.onload;
    },
  });
  await new Promise(setImmediate);
  findAll(anchor, (n) => n.className === 'pill')[0].listeners.click[0]();
  findAll(anchor, (n) => n.className === 'more')[0].listeners.click[0]();
  findAll(anchor, (n) => n.className === 'unpair')[0].listeners.click[0]();
  reply({ status: 200, responseText: '{}' });
  await new Promise(setImmediate);
  assert.equal(values.get('secret'), null);
  assert.match(pillText(), /Not paired/);
});

function openMenu(world) {
  const get = cls => findAll(world.anchor, n => n.className === cls)[0];
  get('pill').listeners.click[0]();
  return get;
}

const online = (opts, data = {}) => {
  const probe = new URL(opts.url).searchParams.get('probe');
  const reply = probe ? { app: 'xitter-dl', probe } : { ok: true, ...data };
  opts.onload({ status: 200, responseText: JSON.stringify(reply) });
};

test('the idle menu is quiet and diagnostics are opt-in and free of browsing data', async () => {
  const world = boot({ path: '/home', stored: { secret: 'fixture' }, request: online });
  const get = openMenu(world);
  await new Promise(setImmediate);
  await world.win.fetch('https://x.com/i/api/graphql/private/UnrelatedOperation');
  assert.equal(get('note').textContent, 'Ready for new bookmarks');
  assert.equal(get('update').textContent, '');
  assert.equal(get('options').hidden, true);
  assert.equal(get('unpair').parentNode, get('options'));
  assert.equal(findAll(get('panel'), n => ['DL', 'DD', 'DT'].includes(n.tagName)).length, 0);
  let clip;
  world.win.navigator.clipboard = { writeText: async text => { clip = text; } };
  get('more').listeners.click[0]();
  assert.equal(get('options').hidden, false);
  await get('copy').listeners.click[0]();
  assert.match(clip, /Pending bookmarks: 0/);
  assert.doesNotMatch(clip, /home|https|fixture|private|UnrelatedOperation/);
  world.anchor.shadowRoot.listeners.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.ok(get('options').hidden && get('more').focused);
  assert.equal(get('panel').hidden, false);
  get('pill').listeners.click[0]();
  assert.ok(world.intervals.find(i => i.ms === 15000).cleared);
});

test('offline counts unique bookmark IDs, excluding images, quoted posts and enrichment', async () => {
  const bookmark = { kind: 'bookmark', raw_tweet: { rest_id: '1' } };
  const entries = ['1', '2', '3'].map(id => ({ content: {
    entryType: 'TimelineTimelineItem', itemContent: { tweet_results: { result: {
      rest_id: id, quoted_status_result: { result: { rest_id: '9' } },
    } } },
  } }));
  const page = { kind: 'page', op: 'Bookmarks', raw: { instructions: [{ type: 'TimelineAddEntries', entries }] } };
  const preview = { kind: 'media', url: 'https://pbs.twimg.com/media/test.jpg' };
  const offlineNote = async records => {
    const queue = JSON.stringify(records.map(r => JSON.stringify(r)));
    const get = openMenu(boot({ stored: { secret: 'fixture', queue }, request: opts => opts.onerror() }));
    await new Promise(setImmediate);
    return get('note').textContent;
  };
  assert.equal(await offlineNote([bookmark, bookmark, page, preview]), '3 bookmarks waiting to sync');
  assert.equal(await offlineNote([bookmark, preview, { ...page, existing_only: true }, { ...page, embed_ids: ['3'] }]),
    '1 bookmark waiting to sync');
  assert.equal(await offlineNote([preview]), '1 preview waiting to sync');
  assert.equal(await offlineNote([]), 'Open the desktop app to reconnect');
});

test('the menu uses committed counts and preserves the last live save across pages', async () => {
  const record = JSON.stringify({ kind: 'bookmark', raw_tweet: { rest_id: '12' } });
  const stored = { secret: 'fixture', queue: JSON.stringify([record]) };
  const world = boot({ stored, request: opts => online(opts, opts.url.endsWith('/v1/capture')
    ? { bookmarksSaved: 1, bookmarksImported: 12, seen: 36 } : {}) });
  const get = openMenu(world);
  await new Promise(setImmediate);
  assert.equal(get('note').textContent, '1 bookmark waiting to sync');
  assert.equal(world.values.has('lastBookmarkSavedAt'), false);
  world.intervals.find(i => i.ms === 20000).fn();
  await new Promise(setImmediate);
  assert.equal(get('note').textContent, '12 bookmarks imported this session');
  world.win.location.pathname = '/home';
  world.intervals.find(i => i.ms === 500).fn();
  assert.equal(get('note').textContent, 'Last bookmark saved just now');
  world.values.set('lastBookmarkSavedAt', Date.now() - 121000);
  world.intervals.find(i => i.ms === 15000).fn();
  assert.equal(get('note').textContent, 'Last bookmark saved 2m ago');
  get('more').listeners.click[0]();
  get('unpair').listeners.click[0]();
  assert.equal(world.values.get('lastBookmarkSavedAt'), null);
});

test('a media or enrichment receipt and a rejected bookmark never imply a save', async () => {
  for (const report of [{ seen: 3, new: 2 }, { media: 1 }, { problems: ['rejected'] }]) {
    const stored = { secret: 'fixture', queue: JSON.stringify([JSON.stringify({ kind: 'media', url: 'thumb' })]) };
    const world = boot({ stored, request: opts => online(opts, report) });
    const get = openMenu(world);
    world.intervals.find(i => i.ms === 20000).fn();
    await new Promise(setImmediate);
    assert.equal(world.values.has('lastBookmarkSavedAt'), false);
    assert.doesNotMatch(get('note').textContent, /saved|imported/);
    if (report.problems) assert.match(get('note').textContent, /didn’t sync/);
  }
});

test('navigation preserves the pairing input and reports paused routes without displaying the path', () => {
  const world = boot();
  const get = openMenu(world);
  const input = findAll(world.anchor, n => n.tagName === 'INPUT')[0];
  input.value = 'ABCD';
  get('more').listeners.click[0]();
  world.win.location.pathname = '/settings';
  world.intervals.find(i => i.ms === 500).fn();
  assert.equal(findAll(world.anchor, n => n.tagName === 'INPUT')[0], input);
  assert.equal(input.value, 'ABCD');
  assert.equal(get('options').hidden, false);
  assert.match(get('note').textContent, /paused/);
  assert.equal(findAll(get('panel'), n => n.textContent.includes('/settings')).length, 0);
});

test('booting is silent on both failure channels', () => {
  const { warnings, errors } = boot();
  assert.deepEqual(warnings, [], `unexpected warnings: ${warnings.join(' | ')}`);
  assert.deepEqual(errors, [], `unexpected errors: ${errors.join(' | ')}`);
});

test('the load beacon goes to console.log, so the Logs filter shows it', () => {
  // It was `console.info` and Firefox files that behind a separate "Info" chip,
  // so two rounds of debugging happened against a console filtered to "Logs"
  // that could not have shown it.
  const { messages } = boot();
  const beacon = messages.find(([, m]) => m.includes('[xitter-dl]') && m.includes('loaded'));

  assert.ok(beacon, 'the beacon should be printed on load');
  assert.equal(beacon[0], 'log', `the beacon went to ${beacon[0]}, which the Logs filter hides`);
});

// ── the hooks, and the two ways they can take x.com down ─────────────────────

test('hooks are exported into the page compartment when exportFunction exists', () => {
  const { win, originals, targets } = boot({ firefox: true, exported: true });

  assert.ok(targets.length >= 2, 'intoPage should have exported fetch and the XHR methods');
  assert.notEqual(win.fetch, originals.fetch, 'fetch should have been hooked');
  assert.equal(win.fetch.exported, true, 'window.fetch must be the exported clone');
  assert.equal(
    win.XMLHttpRequest.prototype.open.exported,
    true,
    'XMLHttpRequest.prototype.open must be exported too'
  );
});

test('Firefox without exportFunction refuses to hook, and says why', () => {
  // The failure this guards: page code calling window.fetch() gets a function
  // from the userscript's compartment, Xray vision rejects the call, and
  // x.com cannot load because every request it makes goes through the wrapper.
  // Refusing to hook is strictly better than taking the site down.
  const { win, originals, anchor, errors, pillText } = boot({ firefox: true, exported: false });

  assert.equal(win.fetch, originals.fetch, 'fetch must be left alone');
  assert.equal(win.XMLHttpRequest.prototype.open, originals.xhrOpen, 'XHR.open must be left alone');
  assert.equal(win.XMLHttpRequest.prototype.send, originals.xhrSend, 'XHR.send must be left alone');

  assert.ok(anchor, 'the pill must still render — the page is fine, capture is off');
  assert.match(pillText(), /Capture off/);
  findAll(anchor, (n) => n.className === 'pill')[0].listeners.click[0]();
  assert.ok(findAll(anchor, (n) => n.textContent.includes('cannot patch fetch safely')).length);
  assert.ok(
    errors.some((m) => m.includes('not hooking fetch')),
    'the refusal must be reported unconditionally, not only when logging is on'
  );
});

test('Chrome hooks without exportFunction, because it has no Xray vision', () => {
  const { win, originals } = boot({ firefox: false, exported: false });
  assert.notEqual(win.fetch, originals.fetch, 'fetch should be hooked on Chrome');
});

test('a stored hookNetwork:false leaves everything the page owns untouched', () => {
  // Reachable from the Tampermonkey menu, which is the point: it must work
  // when x.com is too broken to show the pill.
  const { win, anchor, originals } = boot({ stored: { hookNetwork: false } });

  assert.ok(anchor, 'the pill must still render with the hooks off');
  assert.equal(win.fetch, originals.fetch, 'fetch must be left alone');
  assert.equal(win.XMLHttpRequest.prototype.open, originals.xhrOpen, 'XHR.open must be left alone');
  assert.equal(win.XMLHttpRequest.prototype.send, originals.xhrSend, 'XHR.send must be left alone');
});

test('a stored debug flag turns the gated logger on', () => {
  const { messages } = boot({ stored: { debug: true } });
  assert.ok(
    messages.some(([, m]) => m.includes('hooks installed')),
    'debug logging should be on when the stored flag says so'
  );
});

test('no hooks are installed on settings, messages, login, or compose routes', () => {
  // Sensitive and unrelated routes must remain completely untouched.
  for (const path of ['/settings', '/settings/account', '/messages', '/messages/123', '/i/flow/login', '/login', '/compose/post', '/i/grok']) {
    const { win, originals } = boot({ path });
    assert.equal(win.fetch, originals.fetch, `fetch must be untouched on ${path}`);
    assert.equal(
      win.XMLHttpRequest.prototype.open,
      originals.xhrOpen,
      `XHR.open must be untouched on ${path}`
    );
    assert.equal(
      win.XMLHttpRequest.prototype.send,
      originals.xhrSend,
      `XHR.send must be untouched on ${path}`
    );
  }
});

test('live browsing, profile, and article/status detail routes hook cleanly without storage writes on boot', () => {
  for (const path of [
    '/',
    '/home',
    '/explore',
    '/search',
    '/someone',
    '/someone/likes',
    '/i/article/123',
    '/someone/article/123',
    '/someone/status/1234567890123456789',
  ]) {
    const { win, originals, values } = boot({ path });
    assert.notEqual(win.fetch, originals.fetch, `fetch should hook on ${path}`);
    assert.equal(values.size, 0, `booting on ${path} must not write storage`);
  }
});

test('the bookmarks route does get hooked', () => {
  // `/i/history` is not the bookmarks URL, and it fetches the bookmarks
  // timeline anyway: a session on it logged `/graphql/Bookmarks` with 120
  // entries. Capture was disabled on the one page the user was reading, which
  // is why it is here rather than in the off-route list above.
  for (const path of ['/i/bookmarks', '/i/bookmarks/folder/123', '/i/history']) {
    const { win, originals } = boot({ path });
    assert.notEqual(win.fetch, originals.fetch, `fetch should be hooked on ${path}`);
  }
});

test('leaving the route and coming back re-hooks, rather than staying disarmed', () => {
  // The bug this exists for: arming was a one-time act guarded by `started`,
  // while disarming was not. So the hooks came out on the first navigation away
  // and were never put back — capture died at the first route change and stayed
  // dead for the life of the document, with the pill still cheerfully on
  // screen. The poll is driven by hand here; `boot` only registers it.
  const { win, originals, intervals } = boot({ path: '/i/bookmarks' });
  const poll = intervals.find((i) => i.ms === 500);
  assert.ok(poll, 'the route poll should be registered');

  assert.notEqual(win.fetch, originals.fetch, 'armed on first arrival');

  win.location.pathname = '/settings';
  poll.fn();
  assert.equal(win.fetch, originals.fetch, 'disarmed on leaving');

  win.location.pathname = '/home';
  poll.fn();
  assert.notEqual(win.fetch, originals.fetch, 're-armed on returning to live timeline');
});

// ── what must NOT happen off the active routes ──────────────────────────────

test('off-route, the script appends the pill and nothing else, and patches nothing', () => {
  // The reported failure was "any page that is not the bookmarks page fails to
  // load", and gating only the *hooks* did not fix it: the rest of boot still
  // ran everywhere — it read storage and installed a document-wide observer
  // that only disconnected once the pill had been built. A pill that could not
  // be built left that observer running for the life of the tab.
  //
  // Gating the pill as well was the overcorrection. It made the whole script's
  // visibility depend on one route check, so a check that answered `no` for any
  // reason produced no pill, no capture, and no message — indistinguishable
  // from a script that was never installed. The observer is what was dangerous,
  // and it is gone; one shadow-DOM node is not.
  //
  // Synthetic paths only, as above.
  for (const path of ['/settings', '/messages', '/login', '/compose/post']) {
    const { dom, values, warnings, errors, win, originals } = boot({ path });

    assert.equal(dom.body.childNodes.length, 1, `only the pill may be appended on ${path}`);
    assert.equal(
      dom.body.childNodes[0].id,
      'xdl-capture-pill',
      `the one appended node on ${path} should be the pill anchor`
    );
    assert.equal(win.fetch, originals.fetch, `fetch must be untouched on ${path}`);
    assert.equal(values.size, 0, `nothing may be written to storage on ${path}`);

    const why = [...warnings, ...errors].join(' | ');
    assert.equal(why, '', `booting off-route must be silent, got: ${why}`);
  }
});

test('nothing structured is ever handed to the manager, off-route included', () => {
  // `Permission denied to access property "clonable"` came from passing an
  // array to GM storage: the manager reaches into the value from its own
  // compartment and the Xray wrapper refuses. Storage therefore only ever sees
  // strings, numbers, booleans or null. The end-to-end version of this, with an
  // actual capture behind it, lives in capture.test.mjs.
  for (const path of ['/i/bookmarks', '/home', '/settings']) {
    const { values } = boot({ path });
    for (const [key, value] of values) {
      const kind = value === null ? 'null' : typeof value;
      assert.ok(
        value === null || ['string', 'number', 'boolean'].includes(kind),
        `${key} was stored as ${kind} on ${path}; only primitives may cross this boundary`
      );
    }
  }
});

test('no MutationObserver is installed, on any route', () => {
  // This is the page-hang itself. Waiting for `<body>` used to mean a
  // `subtree: true` observer over the document, disconnected only once the pill
  // had been built — so a pill that could not be built left it firing on every
  // DOM change x.com makes, for the life of the tab.
  //
  // The only question is whether `<body>` exists yet, and a short poll answers
  // it. Nothing here needs an observer at all, and this test is what stops one
  // coming back.
  for (const path of ['/i/bookmarks', '/i/bookmarks/folder/1', '/home', '/']) {
    const { observers } = boot({ path });
    assert.equal(observers.length, 0, `a MutationObserver was installed on ${path}`);
  }
});

test('waiting for <body> gives up instead of polling forever', () => {
  // The bounded half of the same fix. With `<body>` never appearing, the retry
  // has to stop on its own. Driven by hand through the recorded timers, because
  // the real ones would make this test wait ten seconds to prove it.
  const { intervals } = boot({ path: '/i/bookmarks', noBody: true });

  const poll = intervals.find((i) => i.ms === 250);
  assert.ok(poll, 'the script should poll for <body> while it is missing');

  for (let i = 0; i < 200 && !poll.cleared; i++) {
    poll.runs += 1;
    poll.fn();
  }

  assert.ok(poll.cleared, 'the poll must stop on its own, not run for the life of the tab');
  assert.ok(poll.runs <= 60, `the poll ran ${poll.runs} times; it is supposed to be bounded`);
});

test('Firefox Xray boundary: hooks avoid page fn.apply, export callbacks, and clone attachShadow opts', async () => {
  const dom = makeDom();
  const warnings = [];
  const errors = [];
  const values = new Map();

  // Simulate Firefox Xray compartment enforcement:
  // 1) Calling page `fn.apply(this, sandboxArguments)` throws `Permission denied to access property "length"`.
  // 2) Passing non-exported callbacks into page Promise `.then()` or `xhr.addEventListener` throws `Permission denied to access object`.
  // 3) Passing non-cloned options into `unsafeWindow.document` `attachShadow` throws `Permission denied to access property "clonable"`.
  const wrapPageFn = (impl) => {
    const fn = function (...args) {
      return impl.apply(this, args);
    };
    fn.apply = () => {
      throw new Error('Permission denied to access property "length"');
    };
    return fn;
  };

  const makeXrayPromise = (val) => ({
    then(onFulfilled, onRejected) {
      if (typeof onFulfilled === 'function' && !onFulfilled.exported) {
        throw new Error('Permission denied to access object');
      }
      if (typeof onRejected === 'function' && !onRejected.exported) {
        throw new Error('Permission denied to access object');
      }
      if (typeof onFulfilled === 'function') {
        Promise.resolve(val).then(onFulfilled);
      }
      return makeXrayPromise(val);
    },
  });

  const fakePageResponse = {
    ok: true,
    clone() {
      return {
        text() {
          return makeXrayPromise('{"data":{"tweetResult":{"result":{"__typename":"Tweet","rest_id":"1","legacy":{"id_str":"1","full_text":"hi"}}}}}');
        },
      };
    },
  };

  const pageFetch = wrapPageFn(() => makeXrayPromise(fakePageResponse));
  const xhrOpen = wrapPageFn(function () {});
  const xhrSend = wrapPageFn(function () {});

  // Raw page document refuses un-cloned shadow options; sandbox document allows normal Xray calls.
  const pageDocument = {
    documentElement: dom.documentElement,
    body: dom.body,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      const el = dom.doc.createElement(tag);
      const rawAttach = el.attachShadow.bind(el);
      el.attachShadow = (opts) => {
        if (!opts || !opts.__cloned) {
          throw new Error('Permission denied to access property "clonable"');
        }
        return rawAttach(opts);
      };
      return el;
    },
  };

  const win = {
    crypto: { getRandomValues: (a) => a },
    navigator: { userAgent: FIREFOX_UA },
    location: { pathname: '/someone/status/1234567890123456789' },
    document: pageDocument,
    fetch: pageFetch,
    XMLHttpRequest: function () {
      this.status = 200;
      this.responseType = 'text';
      this.responseText = '{}';
      this.addEventListener = (_type, listener) => {
        if (!listener || !listener.exported) {
          throw new Error('Permission denied to access object');
        }
      };
    },
  };
  win.XMLHttpRequest.prototype = { open: xhrOpen, send: xhrSend };

  const ctx = vm.createContext({
    unsafeWindow: win,
    location: win.location,
    document: dom.doc,
    GM_getValue: (k, d) => (values.has(k) ? values.get(k) : d),
    GM_setValue: (k, v) => void values.set(k, v),
    GM_xmlhttpRequest() {},
    GM_registerMenuCommand() {},
    exportFunction: (fn) => {
      const clone = function (...args) {
        return fn.apply(this, args);
      };
      clone.exported = true;
      return clone;
    },
    cloneInto: (obj) => ({ ...obj, __cloned: true }),
    console: {
      info() {},
      warn: (...a) => warnings.push(a.join(' ')),
      log() {},
      error: (...a) => errors.push(a.join(' ')),
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
  });

  vm.runInContext(SCRIPT, ctx);

  // Trigger fetch & XHR on a status route (this exact combination hung Firefox in v0.4.8).
  win.fetch('https://x.com/i/api/graphql/AAA111/TweetDetail?variables=%7B%7D');
  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', 'https://x.com/i/api/graphql/AAA111/TweetDetail?variables=%7B%7D');
  xhr.send();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(errors.length, 0, `unexpected Firefox errors: ${errors.join(' | ')}`);
  assert.equal(dom.body.childNodes.length, 1, 'pill should build cleanly without clonable error');
});
