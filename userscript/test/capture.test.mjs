/**
 * Tests for the capture userscript.
 *
 * ## Why this runs the real file
 *
 * The script is an IIFE with no exports, and that is deliberate — a userscript
 * you can read in one sitting should not grow an export surface for the benefit
 * of its tests. So this harness builds a stubbed browser, evaluates the actual
 * `xitter-dl-capture.user.js` inside it, and drives it through the public thing
 * it actually does: hooking `fetch`.
 *
 * That means these tests fail if the hooks stop being installed, if `clone()`
 * stops being called, or if the wire format drifts from the app's parser —
 * which is exactly the set of things worth protecting.
 *
 * Run:  node --test userscript/test/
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
const PAGE = readFileSync(join(root, 'fixtures', 'bookmarks-page.json'), 'utf8');
const EXPECTED = JSON.parse(
  readFileSync(join(root, 'fixtures', 'bookmarks-page.expected.json'), 'utf8')
);

/** A URL for the fixture page, with a rotating doc_id that must not matter. */
const BOOKMARKS_URL = (hash) =>
  `https://x.com/i/api/graphql/${hash}/Bookmarks?variables=%7B%7D&features=%7B%7D`;

const settle = () => new Promise((r) => setTimeout(r, 20));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build a world containing the script and just enough browser to run it.
 *
 * `fetchImpl` is installed *before* the script evaluates, because the script
 * captures `window.fetch` at hook time — as it must, to run at document-start.
 */
function makeWorld({ fetchImpl, xhrImpl, media, captureReply, pathname = '/i/bookmarks' } = {}) {
  const values = new Map();
  const requests = [];
  const intervals = [];

  const win = {
    crypto: {
      getRandomValues(a) {
        for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255;
        return a;
      },
    },
    // No real DOM. The script must survive that, because the pill is a
    // convenience and capture is the product.
    document: {
      documentElement: {},
      body: {},
      addEventListener() {},
      createElement() {
        throw new Error('this stub has no DOM');
      },
    },
    // The hooks are scoped to the bookmarks timeline, so this world has to say
    // it is on it. See `watchRoute` in the script, and the route tests in
    // pill.test.mjs for the other half of that behaviour.
    location: { pathname },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: fetchImpl,
    XMLHttpRequest: function () {},
  };
  win.XMLHttpRequest.prototype = { open() {}, send() {} };

  const ctx = vm.createContext({
    unsafeWindow: win,
    GM_getValue: (k, d) => (values.has(k) ? values.get(k) : d),
    GM_setValue: (k, v) => void values.set(k, v),
    GM_xmlhttpRequest(opts) {
      requests.push({
        method: opts.method,
        url: opts.url,
        headers: opts.headers || {},
        data: opts.data,
        responseType: opts.responseType,
      });
      setTimeout(() => {
        try {
          // A CDN answer, keyed by the URL as requested (query and all), so a
          // test can assert which variant was asked for.
          if (media && opts.url.indexOf('pbs.twimg.com') !== -1) {
            const answer = media[opts.url];
            if (!answer) {
              opts.onload({ status: 404, responseHeaders: 'content-type: text/plain' });
              return;
            }
            opts.onload({
              status: answer.status ?? 200,
              response: answer.bytes ? Uint8Array.from(answer.bytes).buffer : answer,
              responseHeaders: 'content-type: ' + (answer.mime || 'image/jpeg'),
            });
            return;
          }
          if (opts.url.includes('/v1/hello')) {
            const probe = new URL(opts.url).searchParams.get('probe');
            opts.onload({
              status: 200,
              responseText: JSON.stringify({ app: 'xitter-dl', v: 1, probe }),
            });
          } else if (opts.url.includes('/v1/capture')) {
            opts.onload({
              status: 200,
              responseText: JSON.stringify(
                captureReply || { ok: true, seen: 1, new: 1, updated: 0 }
              ),
            });
          } else if (opts.url.includes('/v1/pair')) {
            opts.onload({ status: 401, responseText: JSON.stringify({ error: 'nope' }) });
          } else {
            opts.onload({ status: 404, responseText: '{}' });
          }
        } catch (e) {
          opts.onerror && opts.onerror(e);
        }
      }, 0);
    },
    console: { info() {}, warn() {}, log() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => intervals.push({ fn, ms }),
    clearInterval: () => {},
    URL,
    // A browser has these; a bare VM context does not, and the thumbnail
    // encoder uses one. Missing here looked exactly like a fetch failure.
    btoa,
    atob,
  });

  vm.runInContext(SCRIPT, ctx);
  return { win, values, requests, ctx, intervals };
}

/** A stand-in for a fetch Response that records whether it was cloned. */
function fakeResponse(body, { ok = true } = {}) {
  const res = {
    ok,
    cloned: 0,
    clone() {
      res.cloned++;
      return { text: async () => body };
    },
  };
  return res;
}

function queued(values) {
  // The queue is persisted as a JSON string, not as an array. Handing the
  // manager a structured value is what produced
  // `Permission denied to access property "clonable"` on Firefox, so the
  // stored form is a string and the decoding happens here.
  const raw = values.get('queue');
  if (typeof raw !== 'string' || raw === '') return [];
  return JSON.parse(raw).map((l) => JSON.parse(l));
}

// ── the wire format ──────────────────────────────────────────────────────────

test('captures a bookmarks page through the fetch hook', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  const lines = queued(world.values);
  assert.equal(lines.length, 1, 'exactly one page record should be queued');
  assert.equal(lines[0].kind, 'page');
  assert.equal(lines[0].op, EXPECTED.op);
  assert.equal(lines[0].v, 1);
  assert.equal(typeof lines[0].captured_at, 'number');
});

test("ships X's bytes unchanged, so a parser fix applies retroactively", async () => {
  // The script deliberately does NOT re-implement the envelope parser. The
  // app's Rust parser is the tested one, and storing the raw envelope is what
  // lets it be improved later without re-capturing anything.
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  const [line] = queued(world.values);
  assert.deepEqual(line.raw, JSON.parse(PAGE), 'the envelope must round-trip exactly');
});

test('clones the response before reading, so the page still gets its body', async () => {
  // The single most important line in the script. Reading the original would
  // break x.com, and a capture script that breaks the page is worse than none.
  const response = fakeResponse(PAGE);
  const world = makeWorld({ fetchImpl: async () => response });

  const got = await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(response.cloned, 1, 'must clone exactly once');
  assert.equal(got, response, 'the page must still receive its own response object');
});

// ── operation matching ───────────────────────────────────────────────────────

test('survives doc_id rotation, because it matches on the operation name', async () => {
  // X rotates the hash every 2-4 weeks. Both hashes must be captured; a matcher
  // built on the hash would break on the second one.
  const second = PAGE.replace('1843712994563928064', '1843712994563929999');
  assert.notEqual(second, PAGE, 'the two pages must differ, or dedupe would hide the test');

  const bodies = [PAGE, second];
  let i = 0;
  const world = makeWorld({ fetchImpl: async () => fakeResponse(bodies[i++]) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();
  world.win.fetch(BOOKMARKS_URL('ZZZ999'));
  await settle();

  assert.equal(queued(world.values).length, 2, 'both hashes must be captured');
});

test('ignores operations that are not bookmarks', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  for (const op of ['HomeTimeline', 'TweetDetail', 'SearchTimeline', 'UserTweets']) {
    world.win.fetch(`https://x.com/i/api/graphql/HASH/${op}?variables=%7B%7D`);
  }
  // And traffic that is not GraphQL at all.
  world.win.fetch('https://x.com/i/api/1.1/dm/inbox.json');
  world.win.fetch('https://pbs.twimg.com/media/abc.jpg');
  await settle();

  assert.equal(queued(world.values).length, 0, 'nothing should have been captured');
});

test('captures every bookmark operation, not just the main timeline', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  for (const op of ['Bookmarks', 'BookmarkSearch', 'BookmarkFolderTimeline', 'BookmarkFoldersSlice']) {
    world.win.fetch(`https://x.com/i/api/graphql/HASH/${op}?variables=%7B%7D`);
  }
  await settle();

  assert.equal(queued(world.values).length, 1, 'same body, so deduped to one');
});

// ── robustness: the script must never break the page ─────────────────────────

test('a repeated page is not sent twice', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(queued(world.values).length, 1);
});

test('nothing structured is ever handed to the manager', async () => {
  // `Permission denied to access property "clonable"` on Firefox came from
  // passing an array to GM storage: the manager reaches into the value from its
  // own compartment, the Xray wrapper refuses, and the call throws — which took
  // the whole boot down with it. So storage only ever sees a primitive, and the
  // two lists this script persists are serialised first.
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(world.values.size, 2, 'this capture should have persisted two keys');
  for (const [key, value] of world.values) {
    const kind = value === null ? 'null' : typeof value;
    assert.ok(
      value === null || ['string', 'number', 'boolean'].includes(kind),
      `${key} was stored as ${kind}; only primitives may cross this boundary`
    );
  }
  assert.equal(typeof world.values.get('queue'), 'string', 'the queue must persist as a string');
  assert.equal(
    typeof world.values.get('recentHashes'),
    'string',
    'the dedupe memory must persist as a string'
  );
});

test('a malformed body queues nothing and throws nothing', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse('{"data": { truncated…') });

  await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(queued(world.values).length, 0);
});

test('a body with no timeline instructions queues nothing', async () => {
  // An error envelope, a rate-limit notice, an empty response — all normal.
  const world = makeWorld({
    fetchImpl: async () => fakeResponse(JSON.stringify({ errors: [{ message: 'nope' }] })),
  });

  await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(queued(world.values).length, 0);
});

test('a failed response is ignored rather than parsed', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse('{}', { ok: false }) });

  await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();

  assert.equal(queued(world.values).length, 0);
});

test('a rejected fetch still returns a rejecting promise to the page', async () => {
  // Swallowing the rejection would change the page's control flow.
  const world = makeWorld({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });

  await assert.rejects(() => world.win.fetch(BOOKMARKS_URL('AAA111')));
});

test('an empty body is ignored', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse('') });
  await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await settle();
  assert.equal(queued(world.values).length, 0);
});

// ── the loopback contract ────────────────────────────────────────────────────

test('every request it makes goes to loopback, and only loopback', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });
  // A secret means the flush path will actually run.
  world.values.set('secret', 'a'.repeat(64));

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  // The flush is deliberately delayed so a fast scroll coalesces.
  await new Promise((r) => setTimeout(r, 1400));

  assert.ok(world.requests.length >= 2, `expected a hello and a capture, got ${world.requests.length}`);
  for (const r of world.requests) {
    assert.match(
      r.url,
      /^http:\/\/127\.0\.0\.1:\d+\//,
      `the script must never contact anything but loopback, saw ${r.url}`
    );
  }
});

test('discovers the port by echo rather than by broadcasting the secret', async () => {
  // The app answers /v1/hello with the probe we invented. Without that echo the
  // script would have to send the install secret to every port in the range to
  // find the app, handing it to whatever happened to be squatting on the wrong
  // one.
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });
  const secret = 'b'.repeat(64);
  world.values.set('secret', secret);

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await new Promise((r) => setTimeout(r, 1400));

  const hello = world.requests.find((r) => r.url.includes('/v1/hello'));
  assert.ok(hello, 'should have probed /v1/hello');
  assert.equal(hello.method, 'GET');
  assert.doesNotMatch(hello.url, new RegExp(secret), 'the secret must not appear in a probe');

  const capture = world.requests.find((r) => r.url.includes('/v1/capture'));
  assert.ok(capture, 'should have posted the capture');
  assert.equal(capture.headers.Authorization, `Bearer ${secret}`);
  assert.equal(capture.method, 'POST');
});

test('the capture body is NDJSON, one record per line', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });
  world.values.set('secret', 'c'.repeat(64));

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await new Promise((r) => setTimeout(r, 1400));

  const capture = world.requests.find((r) => r.url.includes('/v1/capture'));
  assert.ok(capture, 'expected a capture POST');
  assert.ok(capture.data.endsWith('\n'), 'NDJSON is newline-terminated');
  const lines = capture.data.trim().split('\n');
  assert.equal(lines.length, 1, 'one page is one record');
  assert.equal(JSON.parse(lines[0]).kind, 'page');
});

test('captures are buffered, not dropped, while the app is closed', async () => {
  // No secret and no app: the record must survive for a later flush.
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await new Promise((r) => setTimeout(r, 1400));

  assert.equal(world.requests.length, 0, 'nothing should be sent without a secret');
  assert.equal(queued(world.values).length, 1, 'and it must still be queued');
});

// ── thumbnails ───────────────────────────────────────────────────────────────

const PHOTO = 'https://pbs.twimg.com/media/AAA.jpg';
const POSTER = 'https://pbs.twimg.com/amplify_video_thumb/1/img/BBB.jpg';

/** A bookmarks page carrying one tweet with the media given. */
function pageWithMedia(media) {
  return JSON.stringify({
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-900001',
                  content: {
                    entryType: 'TimelineTimelineItem',
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'Tweet',
                          rest_id: '900001',
                          core: {
                            user_results: {
                              result: { rest_id: '42', core: { name: 'Ada', screen_name: 'ada' } },
                            },
                          },
                          legacy: {
                            id_str: '900001',
                            full_text: 'a post with media',
                            entities: { urls: [], media: media },
                            extended_entities: { media: media },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  });
}

const TWO_ITEMS = [
  { type: 'photo', media_url_https: PHOTO },
  { type: 'video', media_url_https: POSTER },
];

function mediaWorld(answers = {}) {
  return makeWorld({
    fetchImpl: async () => fakeResponse(pageWithMedia(TWO_ITEMS)),
    media: Object.assign(
      {
        [PHOTO + '?name=small']: { bytes: [0xff, 0xd8, 0xff, 0x00, 0x11], mime: 'image/jpeg' },
        [POSTER + '?name=small']: { bytes: [0xff, 0xd8, 0xff, 0x01], mime: 'image/jpeg' },
      },
      answers
    ),
  });
}

const thumbsRequested = (world) =>
  world.requests.filter((r) => r.url.indexOf('pbs.twimg.com') !== -1);

test('fetches a preview for every media item and queues a media record', async () => {
  const world = mediaWorld();
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(900);

  const lines = queued(world.values);
  assert.equal(lines[0].kind, 'page', 'the page record goes first');

  const media = lines.filter((l) => l.kind === 'media');
  assert.equal(media.length, 2, `expected two thumbnails, got ${media.length}`);

  // Keyed on the payload's own bare URL, so the app can match it to the row.
  assert.deepEqual(
    media.map((m) => m.url).sort(),
    [PHOTO, POSTER].sort()
  );
  assert.equal(media[0].post_id, '900001');
  assert.equal(media[0].mime, 'image/jpeg');

  const photo = media.find((m) => m.url === PHOTO);
  assert.equal(
    Buffer.from(photo.data, 'base64').toString('hex'),
    'ffd8ff0011',
    'the bytes must survive the base64 round trip'
  );
});

test('asks for ?name=small, and reads the body as binary', async () => {
  const world = mediaWorld();
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(900);

  const thumbs = thumbsRequested(world);
  assert.equal(thumbs.length, 2);
  for (const r of thumbs) {
    assert.match(r.url, /\?name=small$/, 'must ask for the timeline-size variant');
    // Without this a text body mangles the image before it is encoded.
    assert.equal(r.responseType, 'arraybuffer');
  }
});

test('does not fetch a preview it has already sent', async () => {
  const world = mediaWorld();
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(900);

  const before = thumbsRequested(world).length;
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(600);

  assert.equal(thumbsRequested(world).length, before, 'a re-scroll must cost no requests');
  assert.equal(queued(world.values).filter((l) => l.kind === 'media').length, 2);
});

test('runs the preview pass on a page whose bytes are already captured', async () => {
  // The backfill path. Re-opening the bookmarks page delivers the same page
  // bodies, which `firstSight` rejects — and those posts are exactly the ones
  // that still need previews. With the URL memory gone (a fresh browser), the
  // pass must run anyway.
  const world = mediaWorld();
  world.values.set('secret', 'fixture');
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(1500);
  assert.equal(queued(world.values).length, 0, 'initial handoff completed');
  assert.ok(world.values.has('mediaSeen'));

  world.values.delete('mediaSeen');
  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(900);

  const lines = queued(world.values);
  assert.equal(lines.filter((l) => l.kind === 'page').length, 0, 'the page is a repeat');
  assert.equal(
    lines.filter((l) => l.kind === 'media').length,
    2,
    'but both previews were offered again'
  );
});

test('drops a preview that comes back as an error page', async () => {
  const world = makeWorld({
    fetchImpl: async () => fakeResponse(pageWithMedia([TWO_ITEMS[0]])),
    media: { [PHOTO + '?name=small']: { bytes: [0x3c, 0x68, 0x74], mime: 'text/html' } },
  });

  world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(900);

  assert.equal(
    queued(world.values).filter((l) => l.kind === 'media').length,
    0,
    'an HTML body is not a thumbnail'
  );
});

test('header @version matches CFG.scriptVersion', () => {
  const headerVersion = SCRIPT.match(/^\/\/\s*@version\s+(\S+)/m)?.[1];
  const cfgVersion = SCRIPT.match(/scriptVersion:\s*'([^']+)'/)?.[1];
  assert.ok(headerVersion, 'expected @version in userscript header');
  assert.equal(cfgVersion, headerVersion, 'CFG.scriptVersion drifted from @version');
});

test('capture handles bundledScriptVersion notice without disrupting delivery', async () => {
  const world = makeWorld({
    fetchImpl: async () => fakeResponse(PAGE),
    captureReply: { ok: true, seen: 1, new: 1, updated: 0, bundledScriptVersion: '0.6.0' },
  });
  world.values.set('secret', 's'.repeat(64));

  await world.win.fetch(BOOKMARKS_URL('AAA111'));
  await wait(1800);

  const captures = world.requests.filter((r) => r.url.includes('/v1/capture'));
  assert.equal(captures.length, 1);
  assert.equal(queued(world.values).length, 0, 'queue must drain cleanly');
});

test('paired browser pings /v1/status on boot with X-Xdl-Version', async () => {
  const world = makeWorld({ fetchImpl: async () => fakeResponse(PAGE) });
  // Seed a fresh context already carrying a secret by mocking pre-seeded values
  // via GM storage: we construct a world with secret via a helper or directly check /v1/status.
  // Re-run script in a context with secret pre-populated.
  const preSeeded = new Map([['secret', 's'.repeat(64)]]);
  const preRequests = [];
  const win2 = {
    crypto: world.win.crypto,
    document: { documentElement: {}, body: {}, addEventListener() {}, createElement() { throw new Error('no dom'); } },
    location: { pathname: '/i/bookmarks' },
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: async () => fakeResponse(PAGE),
    XMLHttpRequest: function () {},
  };
  win2.XMLHttpRequest.prototype = { open() {}, send() {} };
  const ctx2 = vm.createContext({
    unsafeWindow: win2,
    location: win2.location,
    document: win2.document,
    GM_getValue: (k, d) => (preSeeded.has(k) ? preSeeded.get(k) : d),
    GM_setValue: (k, v) => void preSeeded.set(k, v),
    GM_xmlhttpRequest(opts) {
      preRequests.push(opts);
      setTimeout(() => {
        if (opts.url.includes('/v1/hello')) {
          const probe = new URL(opts.url).searchParams.get('probe');
          opts.onload({ status: 200, responseText: JSON.stringify({ app: 'xitter-dl', v: 1, probe }) });
        } else if (opts.url.includes('/v1/status')) {
          opts.onload({
            status: 200,
            responseText: JSON.stringify({ ok: true, v: 1, paired: true, port: 8737, bundledScriptVersion: '0.4.11' }),
          });
        } else {
          opts.onload({ status: 404, responseText: '{}' });
        }
      }, 0);
    },
    console: { info() {}, warn() {}, log() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    btoa,
    atob,
  });
  vm.runInContext(SCRIPT, ctx2);
  await wait(80);
  const statusReq = preRequests.find((r) => r.url.includes('/v1/status'));
  assert.ok(statusReq, 'paired boot should ping /v1/status');
  assert.equal(statusReq.headers.Authorization, `Bearer ${'s'.repeat(64)}`);
  assert.ok(statusReq.headers['X-Xdl-Version'], 'should send script version on /v1/status');
});

test('bookmarks page queues article cover_media thumbnail and article detail captures only full articles', async () => {
  const coverUrl = 'https://pbs.twimg.com/media/artcover.jpg';
  const inlineUrl = 'https://pbs.twimg.com/media/artinline.jpg';
  const replyPhotoUrl = 'https://pbs.twimg.com/media/replyphoto.jpg';
  const avatarUrl = 'https://pbs.twimg.com/profile_images/1/a.jpg';
  const fakeImg = { bytes: [0xff, 0xd8, 0xff, 0xe0], mime: 'image/jpeg' };

  const bookmarkWithArticle = JSON.stringify({
    data: {
      bookmark_timeline_v2: {
        timeline: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-500',
                  sortIndex: '900',
                  content: {
                    entryType: 'TimelineTimelineItem',
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'Tweet',
                          rest_id: '500',
                          legacy: { id_str: '500', full_text: 'https://t.co/art' },
                          article: {
                            article_results: {
                              result: {
                                rest_id: '9500',
                                title: 'Test Article',
                                cover_media: { media_info: { original_img_url: coverUrl } },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    },
  });

  const wBookmarks = makeWorld({
    fetchImpl: async () => fakeResponse(bookmarkWithArticle),
    media: { [`${coverUrl}?name=small`]: fakeImg },
  });
  await wBookmarks.win.fetch(BOOKMARKS_URL('ART1'));
  await wait(80);
  const q1 = queued(wBookmarks.values);
  assert.ok(q1.some((l) => l.kind === 'media' && l.url === coverUrl), 'article cover should queue');

  // Ordinary TweetDetail on status route without an article body must queue nothing.
  const normalDetail = JSON.stringify({
    data: {
      tweetResult: {
        result: {
          __typename: 'Tweet',
          rest_id: '600',
          legacy: { id_str: '600', full_text: 'normal status post' },
        },
      },
    },
  });
  const detailUrl = 'https://x.com/i/api/graphql/DET1/TweetDetail?variables=%7B%7D';
  const wNormal = makeWorld({
    pathname: '/someone/status/600',
    fetchImpl: async () => fakeResponse(normalDetail),
  });
  await wNormal.win.fetch(detailUrl);
  await wait(80);
  assert.equal(queued(wNormal.values).length, 0, 'ordinary TweetDetail must queue nothing');

  // TweetDetail WITH article content_state queues existing_only page + only article media.
  const fullArticleDetail = JSON.stringify({
    data: {
      tweetResult: {
        result: {
          __typename: 'Tweet',
          rest_id: '500',
          core: { user_results: { result: { avatar: { image_url: avatarUrl } } } },
          legacy: {
            id_str: '500',
            full_text: 'https://t.co/art',
            extended_entities: { media: [{ media_url_https: replyPhotoUrl }] },
          },
          article: {
            article_results: {
              result: {
                rest_id: '9500',
                title: 'Test Article',
                cover_media: { media_info: { original_img_url: coverUrl } },
                media_entities: [{ media_id: 'm1', media_info: { original_img_url: inlineUrl } }],
                content_state: {
                  blocks: [{ key: 'a', type: 'unstyled', text: 'Full body' }],
                  entityMap: [],
                },
              },
            },
          },
        },
      },
    },
  });
  const wFull = makeWorld({
    pathname: '/someone/status/500',
    fetchImpl: async () => fakeResponse(fullArticleDetail),
    media: {
      [`${coverUrl}?name=small`]: fakeImg,
      [`${inlineUrl}?name=small`]: fakeImg,
      [`${replyPhotoUrl}?name=small`]: fakeImg,
      [avatarUrl]: fakeImg,
    },
  });
  await wFull.win.fetch(detailUrl);
  await wait(120);
  const qFull = queued(wFull.values);
  assert.ok(qFull.some((l) => l.kind === 'page' && l.existing_only === true));
  const fetchedUrls = qFull.filter((l) => l.kind === 'media').map((l) => l.url);
  assert.ok(fetchedUrls.includes(coverUrl));
  assert.ok(fetchedUrls.includes(inlineUrl));
  assert.ok(!fetchedUrls.includes(replyPhotoUrl), 'should ignore non-article media');
  assert.ok(!fetchedUrls.includes(avatarUrl), 'should ignore avatars in article enrichment');
});

test('article TWEET embeds trigger passive capture of TweetResultsByRestIds for referenced tweets only', async () => {
  const embPhoto = 'https://pbs.twimg.com/media/emb777.jpg';
  const embAva = 'https://pbs.twimg.com/profile_images/7/emb.jpg';
  const otherPhoto = 'https://pbs.twimg.com/media/other888.jpg';
  const otherAva = 'https://pbs.twimg.com/profile_images/8/other.jpg';
  const fakeImg = { bytes: [0xff, 0xd8, 0xff, 0xe0], mime: 'image/jpeg' };

  const articleBody = JSON.stringify({
    data: {
      tweetResult: {
        result: {
          __typename: 'Tweet',
          rest_id: '500',
          legacy: { id_str: '500', full_text: 'https://t.co/art' },
          article: {
            article_results: {
              result: {
                rest_id: '9500',
                title: 'Article With Embeds',
                content_state: {
                  blocks: [
                    { key: 'a', type: 'unstyled', text: 'See below' },
                    { key: 'b', type: 'atomic', text: ' ', entityRanges: [{ offset: 0, length: 1, key: 0 }] },
                  ],
                  entityMap: [{ key: '0', value: { type: 'TWEET', data: { tweetId: '777' } } }],
                },
              },
            },
          },
        },
      },
    },
  });

  const embedsBatch = JSON.stringify({
    data: {
      tweetResult: [
        {
          result: {
            __typename: 'Tweet',
            rest_id: '777',
            core: { user_results: { result: { avatar: { image_url: embAva } } } },
            legacy: {
              id_str: '777',
              full_text: 'embedded tweet',
              extended_entities: { media: [{ media_url_https: embPhoto }] },
            },
          },
        },
        {
          result: {
            __typename: 'Tweet',
            rest_id: '888',
            core: { user_results: { result: { avatar: { image_url: otherAva } } } },
            legacy: {
              id_str: '888',
              full_text: 'unrelated tweet',
              extended_entities: { media: [{ media_url_https: otherPhoto }] },
            },
          },
        },
      ],
    },
  });

  const w = makeWorld({
    pathname: '/someone/status/500',
    fetchImpl: async (url) =>
      url.includes('TweetResultsByRestIds') ? fakeResponse(embedsBatch) : fakeResponse(articleBody),
    media: {
      [`${embPhoto}?name=small`]: fakeImg,
      [embAva]: fakeImg,
      [`${otherPhoto}?name=small`]: fakeImg,
      [otherAva]: fakeImg,
    },
  });

  await w.win.fetch('https://x.com/i/api/graphql/AAA/TweetDetail?variables=%7B%7D');
  await w.win.fetch('https://x.com/i/api/graphql/BBB/TweetResultsByRestIds?variables=%7B%7D');
  await wait(120);

  const q = queued(w.values);
  const embedPage = q.find((l) => l.kind === 'page' && Array.isArray(l.embed_ids));
  assert.ok(embedPage, 'matched TweetResultsByRestIds must queue an embed_ids page');
  assert.deepEqual(embedPage.embed_ids, ['777']);
  assert.equal(embedPage.parent_post_id, '500');

  const urls = q.filter((l) => l.kind === 'media').map((l) => l.url);
  assert.ok(urls.includes(embPhoto));
  assert.ok(urls.includes(embAva));
  assert.ok(!urls.includes(otherPhoto), 'must not fetch media for unreferenced tweet 888');
  assert.ok(!urls.includes(otherAva), 'must not fetch avatar for unreferenced tweet 888');
});

test('install probe page acknowledges installed version without hooking or building pill', async () => {
  const runProbe = async (withSecret) => {
    const preSeeded = new Map(withSecret ? [['secret', 's'.repeat(64)]] : []);
    const reqs = [];
    const origFetch = async () => fakeResponse(PAGE);
    const origOpen = function () {};
    const origSend = function () {};
    let createCalled = false;
    const win = {
      crypto: { getRandomValues: (a) => a },
      document: {
        documentElement: {},
        body: {},
        addEventListener() {},
        createElement() {
          createCalled = true;
          return {};
        },
      },
      location: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: '8737',
        pathname: '/install/abc123/probe',
      },
      fetch: origFetch,
      XMLHttpRequest: function () {},
    };
    win.XMLHttpRequest.prototype = { open: origOpen, send: origSend };

    const ctx = vm.createContext({
      unsafeWindow: win,
      location: win.location,
      document: win.document,
      GM_getValue: (k, d) => (preSeeded.has(k) ? preSeeded.get(k) : d),
      GM_setValue: (k, v) => void preSeeded.set(k, v),
      GM_xmlhttpRequest(opts) {
        reqs.push(opts);
        setTimeout(() => opts.onload({ status: 200, responseText: '{"ok":true}' }), 0);
      },
      console: { info() {}, warn() {}, log() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      URL,
    });
    vm.runInContext(SCRIPT, ctx);
    await wait(40);
    return { reqs, win, origFetch, origOpen, createCalled };
  };

  // Unpaired probe: posts /install/abc123/ack only, no /v1/status, no hooks/DOM.
  const headerVersion = SCRIPT.match(/^\/\/\s*@version\s+(\S+)/m)?.[1];
  const unpaired = await runProbe(false);
  const ack1 = unpaired.reqs.find((r) => r.url === 'http://127.0.0.1:8737/install/abc123/ack');
  assert.ok(ack1, 'should POST /install/<token>/ack on probe page');
  assert.equal(ack1.method, 'POST');
  assert.deepEqual(JSON.parse(ack1.data), { version: headerVersion });
  assert.ok(!unpaired.reqs.some((r) => r.url.includes('/v1/status')));
  assert.equal(unpaired.win.fetch, unpaired.origFetch);
  assert.equal(unpaired.win.XMLHttpRequest.prototype.open, unpaired.origOpen);
  assert.equal(unpaired.createCalled, false);

  // Paired probe: posts /install/abc123/ack AND pings /v1/status.
  const paired = await runProbe(true);
  const ack2 = paired.reqs.find((r) => r.url === 'http://127.0.0.1:8737/install/abc123/ack');
  const status2 = paired.reqs.find((r) => r.url === 'http://127.0.0.1:8737/v1/status');
  assert.ok(ack2);
  assert.ok(status2, 'paired probe should also ping /v1/status');
  assert.equal(status2.headers['X-Xdl-Version'], headerVersion);
});

// ── live bookmark saving outside /i/bookmarks ────────────────────────────────

function tweetNode(id, text, extra = {}) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: {
      user_results: {
        result: {
          rest_id: `u${id}`,
          core: { name: `Author ${id}`, screen_name: `author${id}` },
          ...(extra.avatar ? { avatar: { image_url: extra.avatar } } : {}),
        },
      },
    },
    legacy: {
      id_str: id,
      full_text: text,
      entities: { urls: [] },
      ...(extra.photo
        ? { extended_entities: { media: [{ type: 'photo', media_url_https: extra.photo }] } }
        : {}),
      ...(extra.retweeted ? { retweeted_status_result: { result: extra.retweeted } } : {}),
    },
    ...(extra.quoted ? { quoted_status_result: { result: extra.quoted } } : {}),
    ...(extra.noteText
      ? {
          note_tweet: {
            note_tweet_results: { result: { text: extra.noteText, entity_set: { urls: [] } } },
          },
        }
      : {}),
    ...(extra.article ? { article: extra.article } : {}),
  };
}

function timelineEnvelope(tweets) {
  return JSON.stringify({
    data: {
      home: {
        home_timeline_urt: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: tweets.map((t, i) => ({
                entryId: `tweet-${i}`,
                sortIndex: String(1000 - i),
                content: {
                  entryType: 'TimelineTimelineItem',
                  itemContent: { tweet_results: { result: t } },
                },
              })),
            },
          ],
        },
      },
    },
  });
}

test('a bookmarked status recovers only the focal tweet and both photos before the page timer', async () => {
  const id = '2123456789012345678';
  const second = 'https://pbs.twimg.com/media/second?format=jpg&name=large';
  const tweet = tweetNode(id, 'Preview', { photo: PHOTO, noteText: 'A longer post' });
  tweet.legacy.bookmarked = true;
  tweet.legacy.extended_entities.media.push({ type: 'photo', media_url_https: second });
  const reply = tweetNode('91', 'Unrelated reply', { photo: POSTER });
  reply.legacy.bookmarked = true;
  const world = makeWorld({
    pathname: '/author/status/' + id,
    fetchImpl: async () => fakeResponse(timelineEnvelope([
      { __typename: 'TweetWithVisibilityResults', tweet }, reply,
    ])),
    media: {
      [PHOTO + '?name=small']: { bytes: [255, 216, 255, 1] },
      ['https://pbs.twimg.com/media/second?format=jpg&name=small']: { bytes: [255, 216, 255, 2] },
    },
  });
  world.values.set('secret', 'fixture');
  world.values.set('mediaSeen', JSON.stringify([PHOTO + '?name=small']));
  const detail = 'https://x.com/i/api/graphql/fixture/TweetDetail';
  await world.win.fetch(detail);
  await wait(300);
  const records = world.requests.filter(r => r.url.endsWith('/v1/capture'))
    .flatMap(r => r.data.trim().split('\n').map(line => JSON.parse(line)));
  const saved = records.filter(r => r.kind === 'bookmark');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].raw_tweet.tweet.rest_id, id);
  assert.equal(saved[0].bookmarked_at, null, 'no click time on an already-saved post');
  assert.deepEqual(records.filter(r => r.kind === 'media').map(r => r.url).sort(), [PHOTO, second].sort());
  assert.equal(thumbsRequested(world).length, 2);
  await world.win.fetch(detail);
  await settle();
  assert.equal(thumbsRequested(world).length, 2, 'acknowledged photos stay deduplicated');
  assert.equal(queued(world.values).length, 0);
});

test('a short saved status can confirm a complete post from a profile without losing its photos', async () => {
  const rich = tweetNode('812', 'Preview', { photo: PHOTO, noteText: 'Full text' });
  rich.legacy.bookmarked = false;
  const detail = tweetNode('812', 'Preview');
  detail.legacy.bookmarked = true;
  const profile = { __typename: 'User', timeline_v2: JSON.parse(timelineEnvelope([rich])) };
  const world = makeWorld({
    pathname: '/author',
    fetchImpl: async url => fakeResponse(url.includes('UserTweets')
      ? JSON.stringify({ data: { user: { result: profile } } })
      : timelineEnvelope([detail])),
    media: { [PHOTO + '?name=small']: { bytes: [255, 216, 255, 1] } },
  });
  await world.win.fetch('https://x.com/i/api/graphql/fixture/UserTweets');
  await settle();
  assert.equal(queued(world.values).length, 0);
  world.win.location.pathname = '/author/status/812';
  await world.win.fetch('https://x.com/i/api/graphql/fixture/TweetDetail');
  await wait(80);
  const records = queued(world.values);
  assert.deepEqual(records.map(r => r.kind), ['bookmark', 'media']);
  assert.equal(records[0].raw_tweet.note_tweet.note_tweet_results.result.text, 'Full text');
  assert.equal(records[1].url, PHOTO);
});

test('a temporary preview failure retries once and a rejected handoff can recover on revisit', async () => {
  const detail = 'https://x.com/i/api/graphql/fixture/TweetDetail';
  const tweet = tweetNode('821', 'Saved', { photo: PHOTO });
  tweet.legacy.bookmarked = true;
  const answer = { status: 503, bytes: [255, 216, 255, 1] };
  const captureReply = { ok: true, problems: ['record rejected'] };
  const world = makeWorld({
    pathname: '/author/status/821',
    fetchImpl: async () => fakeResponse(timelineEnvelope([tweet])),
    media: { [PHOTO + '?name=small']: answer },
    captureReply,
  });
  world.values.set('secret', 'fixture');
  await world.win.fetch(detail);
  await wait(100);
  assert.equal(thumbsRequested(world).length, 1);
  answer.status = 200;
  await wait(950);
  assert.equal(thumbsRequested(world).length, 2);
  assert.equal(queued(world.values).length, 0);
  captureReply.problems = [];
  await world.win.fetch(detail);
  await wait(200);
  assert.equal(thumbsRequested(world).length, 3);
  await world.win.fetch(detail);
  await settle();
  assert.equal(thumbsRequested(world).length, 3, 'desktop acknowledged the second handoff');
});

test('an unacknowledged batch stays queued until the bridge confirms delivery', async () => {
  const tweet = tweetNode('823', 'Saved');
  tweet.legacy.bookmarked = true;
  const captureReply = { ok: false };
  const world = makeWorld({
    pathname: '/author/status/823',
    fetchImpl: async () => fakeResponse(timelineEnvelope([tweet])),
    captureReply,
  });
  world.values.set('secret', 'fixture');
  await world.win.fetch('https://x.com/i/api/graphql/fixture/TweetDetail');
  await wait(100);
  assert.equal(queued(world.values).length, 1);
  captureReply.ok = true;
  world.intervals.find(timer => timer.ms === 20000).fn();
  await wait(100);
  assert.equal(queued(world.values).length, 0);
});

test('a prefetched saved tweet becomes eligible only when its status is opened', async () => {
  const tweet = tweetNode('1234', 'Prefetched');
  tweet.legacy.bookmarked = true;
  const world = makeWorld({
    pathname: '/home',
    fetchImpl: async () => fakeResponse(timelineEnvelope([tweet])),
  });
  await world.win.fetch('https://x.com/i/api/graphql/fixture/HomeTimeline');
  await settle();
  assert.equal(queued(world.values).length, 0);
  world.win.location.pathname = '/i/web/status/1234/photo/1';
  world.intervals.find(timer => timer.ms === 500).fn();
  assert.equal(queued(world.values)[0].raw_tweet.rest_id, '1234');
});

test('a partial result cannot consume a save signal or replace a complete tweet', async () => {
  const world = makeWorld({
    pathname: '/author/status/5678',
    fetchImpl: async url => {
      if (url.includes('CreateBookmark')) return fakeResponse('{"data":{"tweet_bookmark_put":"Done"}}');
      if (url.includes('stub')) return fakeResponse(timelineEnvelope([{ __typename: 'Tweet', rest_id: '5678' }]));
      return fakeResponse(timelineEnvelope([tweetNode('5678', 'Full text')]));
    },
  });
  await world.win.fetch('https://x.com/i/api/graphql/fixture/CreateBookmark', {
    body: JSON.stringify({ variables: { tweet_id: '5678' } }),
  });
  await world.win.fetch('https://x.com/i/api/graphql/stub/TweetDetail');
  await settle();
  assert.equal(queued(world.values).length, 0);
  await world.win.fetch('https://x.com/i/api/graphql/full/TweetDetail');
  await settle();
  const saved = queued(world.values);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].raw_tweet.legacy.full_text, 'Full text');
  assert.ok(saved[0].bookmarked_at > 0);
});

test('main timeline (/home) stays quiet while scrolling, then saves bookmarked tweet + media via CreateBookmark fetch', async () => {
  const savedPhoto = 'https://pbs.twimg.com/media/saved101.jpg';
  const savedAva = 'https://pbs.twimg.com/profile_images/101/a.jpg';
  const noisePhoto = 'https://pbs.twimg.com/media/noise102.jpg';
  const noiseAva = 'https://pbs.twimg.com/profile_images/102/b.jpg';
  const fakeImg = { bytes: [0xff, 0xd8, 0xff, 0xe0], mime: 'image/jpeg' };

  const homeBody = timelineEnvelope([
    tweetNode('101', 'Save this post', { photo: savedPhoto, avatar: savedAva }),
    tweetNode('102', 'Do not save this timeline noise', { photo: noisePhoto, avatar: noiseAva }),
  ]);

  const world = makeWorld({
    pathname: '/home',
    fetchImpl: async (url) => {
      if (url.includes('CreateBookmark')) {
        return fakeResponse(JSON.stringify({ data: { tweet_bookmark_put: 'Done' } }));
      }
      return fakeResponse(homeBody);
    },
    media: {
      [`${savedPhoto}?name=small`]: fakeImg,
      [savedAva]: fakeImg,
      [`${noisePhoto}?name=small`]: fakeImg,
      [noiseAva]: fakeImg,
    },
  });
  world.values.set('secret', 's'.repeat(64));

  await world.win.fetch('https://x.com/i/api/graphql/H1/HomeTimeline?variables=%7B%7D');
  await wait(120);
  assert.equal(queued(world.values).length, 0, 'scrolling /home must queue nothing');
  assert.equal(thumbsRequested(world).length, 0, 'scrolling /home must fetch zero thumbnails');

  await world.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '101' }, queryId: 'BM1' }),
  });
  await wait(1600);

  const capture = world.requests.find((r) => r.url.includes('/v1/capture'));
  assert.ok(capture, 'live bookmark should flush to /v1/capture');
  const sent = capture.data
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const bm = sent.find((l) => l.kind === 'bookmark');
  assert.ok(bm, 'must send a kind=bookmark record');
  assert.equal(bm.raw_tweet.rest_id, '101');
  assert.equal(typeof bm.bookmarked_at, 'number');
  assert.equal(bm.op, 'CreateBookmark');

  const mediaUrls = thumbsRequested(world).map((r) => r.url);
  assert.ok(mediaUrls.includes(`${savedPhoto}?name=small`));
  assert.ok(mediaUrls.includes(savedAva));
  assert.ok(!mediaUrls.includes(`${noisePhoto}?name=small`), 'must not fetch unbookmarked timeline media');
  assert.ok(!mediaUrls.includes(noiseAva), 'must not fetch unbookmarked timeline avatar');
});

test('main timeline (/home) supports bookmarking inner retweeted and quoted tweets', async () => {
  const innerRt = tweetNode('201', 'Inner original tweet');
  const outerRt = tweetNode('200', 'RT @author201: Inner original tweet', { retweeted: innerRt });
  const quoted = tweetNode('301', 'Quoted wisdom');
  const quoter = tweetNode('300', 'Look at this', { quoted });

  const world = makeWorld({
    pathname: '/home',
    fetchImpl: async (url) =>
      url.includes('CreateBookmark')
        ? fakeResponse(JSON.stringify({ data: { tweet_bookmark_put: 'Done' } }))
        : fakeResponse(timelineEnvelope([outerRt, quoter])),
  });

  await world.win.fetch('https://x.com/i/api/graphql/H1/HomeLatestTimeline?variables=%7B%7D');
  await world.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '201' } }),
  });
  await world.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '301' } }),
  });
  await wait(80);

  const bms = queued(world.values).filter((l) => l.kind === 'bookmark');
  assert.deepEqual(
    bms.map((b) => b.raw_tweet.rest_id),
    ['201', '301']
  );
});

test('tweet status page captures live CreateBookmark via XMLHttpRequest for focal post and replies', async () => {
  const xhrInstances = [];
  const detailBody = JSON.stringify({
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          {
            type: 'TimelineAddEntries',
            entries: [
              {
                entryId: 'tweet-400',
                content: {
                  entryType: 'TimelineTimelineItem',
                  itemContent: { tweet_results: { result: tweetNode('400', 'Focal tweet') } },
                },
              },
              {
                entryId: 'conv-1',
                content: {
                  entryType: 'TimelineTimelineModule',
                  items: [
                    {
                      item: {
                        itemContent: { tweet_results: { result: tweetNode('401', 'Reply tweet') } },
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    },
  });

  const values = new Map();
  const win = {
    crypto: { getRandomValues: (a) => a },
    document: { documentElement: {}, body: {}, addEventListener() {}, createElement() { throw new Error('no dom'); } },
    location: { pathname: '/someone/status/400' },
    fetch: async () => fakeResponse(detailBody),
    XMLHttpRequest: function () {
      this.status = 200;
      this.responseType = 'text';
      this.responseText = JSON.stringify({ data: { tweet_bookmark_put: 'Done' } });
      this._listeners = {};
      this.addEventListener = (type, fn) => {
        (this._listeners[type] || (this._listeners[type] = [])).push(fn);
      };
      xhrInstances.push(this);
    },
  };
  win.XMLHttpRequest.prototype = {
    open() {},
    send() {
      const self = this;
      setTimeout(() => {
        for (const fn of self._listeners.load || []) fn();
      }, 0);
    },
  };

  const ctx = vm.createContext({
    unsafeWindow: win,
    location: win.location,
    document: win.document,
    GM_getValue: (k, d) => (values.has(k) ? values.get(k) : d),
    GM_setValue: (k, v) => void values.set(k, v),
    GM_xmlhttpRequest() {},
    console: { info() {}, warn() {}, log() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    btoa,
    atob,
  });
  vm.runInContext(SCRIPT, ctx);

  await win.fetch('https://x.com/i/api/graphql/TD1/TweetDetail?variables=%7B%7D');
  await wait(40);
  assert.equal(queued(values).length, 0, 'ordinary TweetDetail must not queue anything on its own');

  const xhr = new win.XMLHttpRequest();
  xhr.open('POST', 'https://x.com/i/api/graphql/BM1/CreateBookmark');
  xhr.send(JSON.stringify({ variables: { tweet_id: '401' } }));
  await wait(40);

  const bms = queued(values).filter((l) => l.kind === 'bookmark');
  assert.equal(bms.length, 1);
  assert.equal(bms[0].raw_tweet.rest_id, '401');
  assert.equal(bms[0].via, 'xhr');
});

test('full X Article detail followed by CreateBookmark preserves full body over preview copy', async () => {
  const previewTweet = tweetNode('550', 'https://t.co/art550', {
    article: {
      article_results: {
        result: { rest_id: '9550', title: 'Essay', preview_text: 'Preview only' },
      },
    },
  });
  const fullTweet = tweetNode('550', 'https://t.co/art550', {
    article: {
      article_results: {
        result: {
          rest_id: '9550',
          title: 'Essay',
          preview_text: 'Preview only',
          plain_text: 'Full body text',
          content_state: { blocks: [{ key: 'a', type: 'unstyled', text: 'Full body text' }], entityMap: [] },
        },
      },
    },
  });

  const world = makeWorld({
    pathname: '/someone/status/550',
    fetchImpl: async (url) => {
      if (url.includes('TweetDetail')) {
        return fakeResponse(JSON.stringify({ data: { tweetResult: { result: fullTweet } } }));
      }
      if (url.includes('HomeTimeline')) {
        return fakeResponse(timelineEnvelope([previewTweet]));
      }
      return fakeResponse(JSON.stringify({ data: { tweet_bookmark_put: 'Done' } }));
    },
  });

  await world.win.fetch('https://x.com/i/api/graphql/TD1/TweetDetail?variables=%7B%7D');
  // A later preview-only copy in HomeTimeline must not overwrite the richer full article.
  await world.win.fetch('https://x.com/i/api/graphql/H1/HomeTimeline?variables=%7B%7D');
  await world.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '550' } }),
  });
  await wait(80);

  const bm = queued(world.values).find((l) => l.kind === 'bookmark');
  assert.ok(bm);
  assert.equal(bm.raw_tweet.article.article_results.result.plain_text, 'Full body text');
});

test('pending CreateBookmark signal resolves when matching tweet response arrives shortly after, and failed mutations are ignored', async () => {
  const world = makeWorld({
    pathname: '/someone/status/660',
    fetchImpl: async (url) => {
      if (url.includes('FailBookmark')) {
        return fakeResponse('{}', { ok: false });
      }
      if (url.includes('ErrorBookmark')) {
        return fakeResponse(JSON.stringify({ errors: [{ message: 'rate limit' }] }));
      }
      if (url.includes('CreateBookmark')) {
        return fakeResponse(JSON.stringify({ data: { tweet_bookmark_put: 'Done' } }));
      }
      return fakeResponse(JSON.stringify({ data: { tweetResult: { result: tweetNode('660', 'Arrived second') } } }));
    },
  });

  // Failed HTTP / GraphQL error mutations do not save anything.
  await world.win.fetch('https://x.com/i/api/graphql/BM1/FailBookmark');
  await world.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '660' } }),
  });
  await wait(40);
  assert.equal(queued(world.values).length, 0, 'pending signal waits for ambient tweet');

  await world.win.fetch('https://x.com/i/api/graphql/TD1/TweetDetail?variables=%7B%7D');
  await wait(60);
  const bms = queued(world.values).filter((l) => l.kind === 'bookmark');
  assert.equal(bms.length, 1);
  assert.equal(bms[0].raw_tweet.rest_id, '660');

  // GraphQL error payload on CreateBookmark is ignored.
  const worldErr = makeWorld({
    pathname: '/home',
    fetchImpl: async (url) =>
      url.includes('CreateBookmark')
        ? fakeResponse(JSON.stringify({ errors: [{ message: 'Something went wrong' }] }))
        : fakeResponse(timelineEnvelope([tweetNode('661', 'Should not save')])),
  });
  await worldErr.win.fetch('https://x.com/i/api/graphql/H1/HomeTimeline?variables=%7B%7D');
  await worldErr.win.fetch('https://x.com/i/api/graphql/BM1/CreateBookmark', {
    method: 'POST',
    body: JSON.stringify({ variables: { tweet_id: '661' } }),
  });
  await wait(60);
  assert.equal(queued(worldErr.values).length, 0, 'GraphQL error CreateBookmark must queue nothing');
});
