// ==UserScript==
// @name         xitter-dl capture
// @namespace    https://github.com/example/xitter-dl
// @version      0.5.6
// @description  Files away the bookmarks X already sent your browser, pictures included. No API.
// @author       xitter-dl
// @match        https://x.com/*
// @match        https://twitter.com/*
// @include      /^http:\/\/127\.0\.0\.1:\d+\/install\/[^/]+(?:\/probe)?(?:\?.*)?$/
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @connect      pbs.twimg.com
// @updateURL    https://raw.githubusercontent.com/fuselayer/xitter-dl/main/userscript/xitter-dl-capture.user.js
// @downloadURL  https://raw.githubusercontent.com/fuselayer/xitter-dl/main/userscript/xitter-dl-capture.user.js
// ==/UserScript==

/*
 * WHAT THIS SCRIPT DOES, AND WHAT IT REFUSES TO DO
 * ================================================
 *
 * It wraps `fetch` and `XMLHttpRequest` before X's own bundle loads, and reads
 * the responses the page was *already* going to receive plus `CreateBookmark`
 * mutation variables when you click Bookmark. It originates no requests to X's
 * API. Not one. Your scrolling and bookmarking trigger the requests they always
 * would have; this script reads them on the way past.
 *
 * The single exception is thumbnails: it fetches `?name=small` for the media in
 * a captured page, because the desktop app links no HTTP client at all and the
 * browser is the only place an image request can legitimately originate. Those
 * are new, small, deliberate requests to `pbs.twimg.com` — the smallest preview
 * X serves, never the original — and the menu switch turns them off without
 * touching capture.
 *
 * That distinction is the whole design, so it is worth being precise about:
 * passive capture adds ZERO additional requests, which is not the same claim as
 * zero risk. The residual risk is only whatever your own browsing already
 * carried, plus those preview fetches.
 *
 * It therefore will not, and must not ever:
 *   - construct or replay a GraphQL request, or use a doc_id for anything
 *   - touch cookies, auth_token, ct0, or any credential
 *   - click, scroll, like, follow, or synthesise input on your behalf
 *   - read or write the DOM of the timeline
 *   - fetch anything larger than a thumbnail
 *
 * Its network calls go to 127.0.0.1, to hand captured bytes to the desktop app,
 * and to `pbs.twimg.com` for those previews. Nothing else, ever.
 *
 * TWO NON-NEGOTIABLES
 * -------------------
 * Always `response.clone()` before reading, and never let a parse error escape.
 * A capture script that breaks the bookmarks page is worse than no script at
 * all. Every entry point below is wrapped, and the fallback is always "do
 * nothing and let the page work".
 */

(function () {
  'use strict';

  // ── configuration ──────────────────────────────────────────────────────────

  const CFG = {
    scriptVersion: '0.5.6',
    wireVersion: 1,

    // Matched on the operation NAME, never on the rotating doc_id hash. This
    // regex is the single highest-leverage line in the file: X rotates hashes
    // every 2-4 weeks, and a matcher built on them breaks every time.
    opPattern: /^(Bookmarks|BookmarkSearch|BookmarkFolderTimeline|BookmarkFoldersSlice)$/,
    // Detail/article operations captured passively ONLY when they carry a full
    // X Article body (`content_state.blocks` or `plain_text`) OR tweets
    // referenced as embeds inside an article captured in this session.
    articleOpPattern: /^(TweetDetail|TweetResultByRestId|TweetResultsByRestIds|.*Article.*)$/,
    // Bookmark-save mutations whose request variables carry the tweet_id.
    signalOpPattern: /^(CreateBookmark|BookmarkToFolder|BookmarkAddToFolder|CreateBookmarkToFolder)$/,
    // Timeline/detail operations cached strictly in memory on active browsing
    // routes so clicking Bookmark saves the post immediately without extra API calls.
    ambientOpPattern:
      /^(HomeTimeline|HomeLatestTimeline|TweetDetail|TweetResultByRestId|TweetResultsByRestIds|UserTweets|UserTweetsAndReplies|UserMedia|UserHighlightsTweets|Likes|SearchTimeline|ListLatestTweetsTimeline|ExplorePage|GenericTimelineById|CommunityTweetsTimeline|CommunitiesExploreTimeline|CommunitiesRankedTimeline|QuoteTweetTimeline|SimilarPosts|ModeratedTimeline|NotificationsTimeline|Bookmarks|BookmarkSearch|BookmarkFolderTimeline|BookmarkFoldersSlice|.*Timeline.*|.*TweetResult.*|.*Article.*)$/,
    ambientExcludePattern:
      /^(Create|Delete|Favorite|Unfavorite|Retweet|Unretweet|Pin|Unpin|Mute|Unmute|Block|Unblock|Remove|Update|Set|Mark|Dismiss)/,

    portFirst: 8737,
    portLast: 8757,

    // Records per POST. A page is one record, so this is "pages".
    batchMax: 25,

    // How long to wait after a capture before flushing, so a fast scroll
    // coalesces into one request instead of one per page.
    flushDelayMs: 1200,

    // The bridge refuses a body over 8 MB with a 413, and `flush` keeps a batch
    // that was not accepted — so an oversized batch would retry forever. A
    // thumbnail record is ~6 kB of base64 for a photo and up to ~1.3 MB for a
    // poster, which is why the batch is capped by bytes as well as by count.
    batchMaxChars: 4 * 1024 * 1024,

    // Refuse absurd bodies rather than hashing them. A bookmarks page is a few
    // hundred kB; this is a sanity bound, not a real limit.
    maxBodyChars: 12 * 1024 * 1024,

    // In-memory only. The app dedupes by content hash anyway, so this exists to
    // save bandwidth, not to guarantee correctness.
    dedupeMemory: 200,

    uiAnchorId: 'xdl-capture-pill',

    // Set this to false to load the script without patching anything the page
    // owns. It exists because "x.com will not load" has two candidate causes
    // that look identical from the outside — the pill UI, and the network
    // hooks — and this separates them in one reload. With it false you should
    // still see the pill; if x.com loads here and not with it true, the hooks
    // are the problem and the UI is exonerated.
    hookNetwork: true,

    // Routes where full timeline pages are captured, plus routes where ambient
    // tweets are cached in memory for live bookmark-button saves. Sensitive and
    // unrelated routes (/settings, /messages, /login, /compose) stay untouched.
    activeRoutes: ['/i/bookmarks', '/i/history'],
    liveRoutes: [
      '/home',
      '/explore',
      '/search',
      '/notifications',
      '/i/lists',
      '/i/communities',
      '/i/topics',
      '/i/trends',
    ],
    ambientMax: 1500,
    pendingSignalTtlMs: 5 * 60 * 1000,

    // ── thumbnails ─────────────────────────────────────────────────────────
    //
    // This script fetches them because the app cannot: it links no HTTP client
    // and holds no X credential, and that is enforced at the dependency
    // boundary rather than by policy (PRD §4.3, §7.5). The browser is the only
    // place an image request can originate from, so it originates here.
    //
    // It is NOT the "cache hit" the PRD once described. The payload carries a
    // bare `media_url_https`, and the variant the page actually rendered lives
    // only in the DOM this script refuses to read — so every thumbnail is a URL
    // we construct and a request we make. Measured: `thumb` is 6 kB for a photo,
    // `small` 47 kB, `orig` 800 kB.

    // The variant to ask for: `small` is 680 px wide and the size the timeline
    // itself renders, so a preview matches what you saw when you saved it.
    // `thumb` (150×150, a square crop) is a tenth of the bytes if that ever
    // matters. For a video the name is ignored — X serves one poster at
    // 1200×675 for every name.
    mediaThumbName: 'small',

    // Off via the Tampermonkey menu, which is why it is read as a preference
    // rather than used directly.
    mediaEnabled: true,

    // Refuse anything implausible for a preview. A poster is ~60 kB.
    mediaMaxBytes: 1024 * 1024,

    // Two at a time with a small gap. These are real requests: a 20-post page
    // is up to 80 of them, and X's own timeline loads one image per media item
    // anyway — but ours should not arrive in a burst.
    mediaConcurrency: 2,
    mediaGapMs: 120,

    // URLs remembered so scrolling the same posts again costs nothing. Keyed by
    // variant as well as by URL (`mediaKey`), so changing `mediaThumbName` asks
    // for the pages already stored again and upgrades them in place. Bounded
    // because this lives in the userscript manager's storage.
    mediaSeenMax: 2000,
  };

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  /**
   * Say so, in the console, the moment this file runs.
   *
   * Not gated behind the debug flag, because the question it answers — is the
   * script on this page at all — is the first one worth asking and the one that
   * used to be unanswerable. Silence from a capture script is indistinguishable
   * from a capture script that is working.
   *
   * Reads this compartment's `location`, never `unsafeWindow.location`: it is
   * the same URL, and reaching across compartments for it is the thing that can
   * throw. The version is printed so a stale reinstall is visible rather than
   * suspected.
   *
   * `console.log`, deliberately, not `console.info`. Firefox files `info`
   * behind its own filter chip, and this line was invisible for two rounds of
   * debugging because the console was filtered to "Logs" — the one setting
   * anyone actually uses. A diagnostic hidden by the default view is not a
   * diagnostic.
   */
  try {
    console.log('[xitter-dl] ' + CFG.scriptVersion + ' loaded, path ' + location.pathname);
  } catch (_) {}

  /**
   * Hand a function to page code in a form page code can call.
   *
   * A userscript with any `@grant` runs in its own compartment. Assigning a
   * function from that compartment onto `window.fetch` works in Chrome, but on
   * Firefox the page's Xray vision sees a foreign function and rejects the
   * call — which takes x.com down with it, because every request it makes goes
   * through the wrapper we installed.
   *
   * `exportFunction` is Firefox's supported way to clone a function into the
   * target compartment. Chrome has no equivalent and needs none, so this is a
   * no-op there. Failing to export is not fatal: it degrades to the previous
   * behaviour rather than refusing to start.
   */
  function intoPage(fn) {
    try {
      return typeof exportFunction === 'function' ? exportFunction(fn, W) : fn;
    } catch (_) {
      return fn;
    }
  }

  /** Clone a plain options object into the page compartment when on Firefox. */
  function toPageObj(obj) {
    try {
      return typeof cloneInto === 'function' ? cloneInto(obj, W) : obj;
    } catch (_) {
      return obj;
    }
  }

  /**
   * Call a page function using the sandbox's own `Reflect.apply` / `Function.prototype.apply`
   * so `args.length` is read inside this compartment rather than throwing Xray
   * `Permission denied to access property "length"` on Firefox.
   */
  function callOriginal(fn, thisArg, args) {
    if (typeof Reflect === 'object' && typeof Reflect.apply === 'function') {
      return Reflect.apply(fn, thisArg, args);
    }
    return Function.prototype.apply.call(fn, thisArg, args);
  }

  /** Prefer the sandbox's Xray-wrapped `document` over raw `unsafeWindow.document`. */
  function pageDoc() {
    try {
      if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
        return document;
      }
    } catch (_) {}
    return W.document;
  }

  const noop = intoPage(function () {});

  // ── storage (GM_* with a graceful fallback) ────────────────────────────────
  //
  // Wrapped because some managers expose GM_getValue as sync and some as a
  // promise, and because a manager that has them disabled should degrade to
  // "captures nothing, breaks nothing" rather than throwing.
  //
  // Every value that crosses this boundary is a primitive, and both halves of
  // that rule are load-bearing.
  //
  // Handing the manager an array or an object is what produced
  // `Permission denied to access property "clonable"` on Firefox: the manager
  // reaches into the value from its own compartment, the Xray wrapper refuses,
  // and the call throws. A primitive cannot be refused. So anything structured
  // is serialised here first and the boundary only ever sees a string.
  //
  // The same applies to the *default* argument, which is why `getJSON` does not
  // take one in structured form.
  const store = {
    get(key, fallback) {
      try {
        const v = GM_getValue(key, fallback);
        return v === undefined || v === null ? fallback : v;
      } catch (_) {
        return fallback;
      }
    },
    set(key, value) {
      // Not a silent coercion for its own sake: it is the difference between a
      // stored list and a thrown exception, and `set` is called from the hot
      // path where an exception would cost a capture.
      if (value !== null && typeof value === 'object') return store.setJSON(key, value);
      try {
        GM_setValue(key, value);
      } catch (_) {
        /* not fatal: this session just will not survive a reload */
      }
    },
    getJSON(key, fallback) {
      try {
        const raw = GM_getValue(key, null);
        if (typeof raw !== 'string' || raw === '') return fallback;
        const parsed = JSON.parse(raw);
        if (Array.isArray(fallback) && !Array.isArray(parsed)) return fallback;
        return parsed;
      } catch (_) {
        return fallback;
      }
    },
    setJSON(key, value) {
      try {
        GM_setValue(key, JSON.stringify(value));
      } catch (_) {
        /* not fatal: this session just will not survive a reload */
      }
    },
  };

  // ── logging ────────────────────────────────────────────────────────────────
  //
  // Off unless the user turns it on, because a console full of noise on x.com
  // is indistinguishable from the script being broken.

  const log = {
    on: false,
    info(...a) {
      if (this.on) console.info('[xitter-dl]', ...a);
    },
    warn(...a) {
      if (this.on) console.warn('[xitter-dl]', ...a);
    },
  };

  /**
   * Report something that means the script is not working, whether or not
   * logging is on. Deduplicated by key, because the pill attaches from a poll
   * and a repeating failure would otherwise flood the console.
   *
   * The gated `log` above is right for capture chatter and wrong for this: a
   * boot failure that only prints when you already suspect a boot failure is
   * not a diagnostic, it is a secret.
   */
  const loudly = (() => {
    const seen = new Set();
    return function (key, ...rest) {
      if (seen.has(key)) return;
      seen.add(key);
      try {
        console.error('[xitter-dl]', key, ...rest);
      } catch (_) {}
    };
  })();

  // ── the capture queue ──────────────────────────────────────────────────────
  //
  // Persisted, so closing the app (or the browser) mid-scroll loses nothing.
  // Records are NDJSON lines, which is exactly the wire format, so the queue is
  // appended to and shipped without a re-encode.

  const queue = {
    // Built on first use rather than while the file is being evaluated, so that
    // a route this script does not work on never reads storage at all. This is
    // what makes the route gate in `watchRoute` a real one rather than a
    // promise about the parts that happen to be lazy already.
    lines: null,
    seen: null,
    seenOrder: null,
    pendingMedia: new Set(),
    // Parallel to lines. Keep small metadata only, never another copy of a
    // captured page or image. The persisted wire format is unchanged.
    pending: [],

    ensure() {
      if (this.lines) return;
      const recent = store.getJSON('recentHashes', []);
      this.lines = store.getJSON('queue', []);
      for (const line of this.lines) {
        let record;
        try { record = JSON.parse(line); } catch (_) {}
        this.index(record);
      }
      this.seenOrder = recent;
      this.seen = new Set(recent);
    },

    index(record, pageIds) {
      const url = record?.kind === 'media' ? record.url : null;
      if (url) this.pendingMedia.add(url);
      let ids = null;
      if (record?.kind === 'bookmark') {
        const t = unwrapTweet(record.raw_tweet || record.record);
        const id = t?.rest_id || t?.legacy?.id_str;
        if (id) ids = [String(id)];
      } else if (record?.kind === 'page' && !record.existing_only && !record.embed_ids?.length &&
                 CFG.opPattern.test(record.op || 'Bookmarks')) {
        ids = pageIds ?? peek(record.raw).ids;
      }
      this.pending.push({ url, ids });
    },

    bookmarkCount() {
      this.ensure();
      const unique = new Set();
      for (const item of this.pending) {
        if (item.ids) for (const id of item.ids) unique.add(id);
      }
      return unique.size;
    },

    shift() {
      this.lines.shift();
      const { url } = this.pending.shift();
      if (url) this.pendingMedia.delete(url);
      return url;
    },

    push(record, pageIds) {
      this.ensure();
      this.lines.push(JSON.stringify(record));
      this.index(record, pageIds);
      // Bound the persisted queue. A user who scrolls 5000 bookmarks with the
      // app closed should not build a 200 MB GM value; the cap is generous and
      // the overflow is surfaced rather than silently dropped.
      while (this.lines.length > 4000) this.shift();
      store.setJSON('queue', this.lines);
    },

    take(n) {
      this.ensure();
      return this.lines.slice(0, n);
    },

    /**
     * As `take`, but stop adding once the batch would reach `maxChars`.
     *
     * Always returns at least one line: a single record over the budget has to
     * be attempted alone, or the queue wedges instead of the app refusing it
     * once. Returns [] on an empty queue, like `take`.
     */
    takeWithin(n, maxChars) {
      this.ensure();
      const out = [];
      let chars = 0;
      for (let i = 0; i < this.lines.length && out.length < n; i++) {
        const line = this.lines[i];
        if (out.length > 0 && chars + line.length > maxChars) break;
        out.push(line);
        chars += line.length;
      }
      return out;
    },

    delivered(batch, report) {
      const seen = mediaSeenSet();
      let changed = false;
      for (const line of batch) {
        // The size cap may have evicted part of the batch while in flight.
        if (this.lines[0] !== line) continue;
        const url = this.shift();
        if (!url) continue;
        // A 200 response can still report rejected records. Leave those
        // previews eligible for another pass.
        if (!report.problems?.length) {
          seen.add(deliveredKey(url));
          changed = true;
        }
      }
      if (changed) mediaSeenSave(seen);
      store.setJSON('queue', this.lines);
    },

    size() {
      this.ensure();
      return this.lines.length;
    },

    /** True the first time this body is seen; false for a repeat. */
    firstSight(hash) {
      this.ensure();
      if (this.seen.has(hash)) return false;
      this.seen.add(hash);
      this.seenOrder.push(hash);
      while (this.seenOrder.length > CFG.dedupeMemory) {
        this.seen.delete(this.seenOrder.shift());
      }
      store.setJSON('recentHashes', this.seenOrder);
      return true;
    },
  };

  // Only the desktop can confirm creation of a bookmark. One batch may
  // also contain refreshed posts, articles, avatar images and previews.
  let importedBookmarks = 0;
  let incompleteCapture = false;
  function recordReceipt(report) {
    if (report.problems?.length) incompleteCapture = true;
    else if (report.seen > 0 || report.media > 0) incompleteCapture = false;
    if (Number.isSafeInteger(report.bookmarksImported) && report.bookmarksImported > 0) {
      importedBookmarks += report.bookmarksImported;
    }
    if (Number.isSafeInteger(report.bookmarksSaved) && report.bookmarksSaved > 0) {
      store.set('lastBookmarkSavedAt', Date.now());
    }
  }

  function inspectRequest(url) {
    if (!routeKind()) return null;
    if (isSignalOperation(url)) return 'signal';
    return isObservedResponseOperation(url) ? 'response' : null;
  }

  // ── URL and body inspection (pure) ─────────────────────────────────────────

  function urlOf(input) {
    try {
      if (typeof input === 'string') return input;
      if ((typeof URL === 'function' && input instanceof URL) ||
          (typeof W.URL === 'function' && input instanceof W.URL)) {
        return input.href;
      }
      if (input && typeof input.url === 'string') return input.url;
    } catch (_) {
      /* fall through */
    }
    return '';
  }

  /**
   * The operation name from a GraphQL URL: the last path segment, minus query.
   * e.g. /i/api/graphql/<rotating-hash>/Bookmarks?variables=… -> "Bookmarks"
   */
  function operationName(url) {
    if (!url || url.indexOf('/i/api/graphql/') === -1) return null;
    const path = url.split('?')[0].split('#')[0];
    const seg = path.split('/').pop();
    return seg || null;
  }

  function isBookmarkOperation(url) {
    const op = operationName(url);
    return op !== null && CFG.opPattern.test(op);
  }

  function isArticleOperation(url) {
    const op = operationName(url);
    return op !== null && CFG.articleOpPattern.test(op);
  }

  function isSignalOperation(url) {
    const op = operationName(url);
    return op !== null && CFG.signalOpPattern.test(op);
  }

  function isAmbientOperation(url) {
    const op = operationName(url);
    return (
      op !== null &&
      CFG.ambientOpPattern.test(op) &&
      !CFG.ambientExcludePattern.test(op)
    );
  }

  function isObservedResponseOperation(url) {
    const kind = routeKind();
    if (!kind) return false;
    return isBookmarkOperation(url) || isArticleOperation(url) || isAmbientOperation(url);
  }

  /**
   * FNV-1a over the body, combined with its length.
   *
   * Not a security hash — this only needs to notice "same page fetched twice",
   * and the app does its own content addressing with SHA-256.
   */
  function bodyHash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return text.length.toString(16) + ':' + (h >>> 0).toString(16);
  }

  /**
   * Walk the payload for `instructions` arrays and count the posts in them.
   *
   * Deliberately shallow in what it extracts. The script does NOT re-implement
   * the envelope parser: the app's Rust parser is the tested one, and shipping
   * X's bytes unchanged means a parser fix applies retroactively to everything
   * already captured. All this needs is enough for a progress counter and the
   * bottom cursor.
   */
  function peek(parsed) {
    const out = { ids: [], bottomCursor: null, sawTimeline: false };
    const walk = (node, depth) => {
      if (depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (Array.isArray(node.instructions)) {
        for (const inst of node.instructions) {
          if (!inst || inst.type !== 'TimelineAddEntries' || !Array.isArray(inst.entries)) continue;
          out.sawTimeline = true;
          for (const entry of inst.entries) {
            const content = entry && entry.content;
            if (!content) continue;
            if (content.entryType === 'TimelineTimelineItem') {
              const r =
                content.itemContent &&
                content.itemContent.tweet_results &&
                content.itemContent.tweet_results.result;
              // TweetWithVisibilityResults wraps the real tweet one level down.
              const t = r && r.__typename === 'TweetWithVisibilityResults' ? r.tweet : r;
              if (t && t.rest_id) out.ids.push(String(t.rest_id));
            } else if (content.entryType === 'TimelineTimelineCursor') {
              // Capture the BOTTOM cursor only. It is the pagination handle and
              // the honest progress signal; the top cursor is noise.
              if (content.cursorType === 'Bottom') out.bottomCursor = content.value || null;
            }
            // TimelineTimelineModule (conversation modules) are skipped, not
            // fatal — the app's parser handles them properly.
          }
        }
      }
      for (const k in node) {
        if (k === 'instructions') continue;
        walk(node[k], depth + 1);
      }
    };
    try {
      walk(parsed, 0);
    } catch (_) {
      /* a shape we did not expect is not a reason to fail the capture */
    }
    return out;
  }

  // ── capture: the hot path ──────────────────────────────────────────────────

  /**
   * Detect whether a GraphQL payload carries at least one full X Article body
   * (`content_state.blocks` or `plain_text`). Used to keep passive detail
   * capture strictly scoped to full articles so normal tweets create zero noise.
   */
  function hasArticleBody(parsed) {
    let found = false;
    const walk = (node, depth) => {
      if (found || depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      const art = (node.article_results && node.article_results.result) || null;
      const candidate =
        art || (node.content_state || node.plain_text ? node : null);
      if (candidate && typeof candidate === 'object') {
        const blocks = candidate.content_state && candidate.content_state.blocks;
        const plain = candidate.plain_text;
        if (
          (Array.isArray(blocks) && blocks.length > 0) ||
          (typeof plain === 'string' && plain.trim().length > 0)
        ) {
          found = true;
          return;
        }
      }
      for (const k in node) walk(node[k], depth + 1);
    };
    try {
      walk(parsed, 0);
    } catch (_) {}
    return found;
  }

  const articleEmbedParents = new Map();

  function recordArticleEmbeds(parsed) {
    const walk = (node, depth, postId) => {
      if (depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1, postId);
        return;
      }
      const isTweet = !!(
        node.legacy ||
        node.__typename === 'Tweet' ||
        node.__typename === 'TweetWithVisibilityResults'
      );
      const nextId =
        (isTweet && (node.rest_id || (node.legacy && node.legacy.id_str))) || postId;
      const art = node.article && node.article.article_results && node.article.article_results.result;
      const cs = (art && art.content_state) || node.content_state;
      const em = cs && cs.entityMap;
      if (em && typeof em === 'object') {
        const entries = Array.isArray(em) ? em : Object.keys(em).map((k) => ({ key: k, value: em[k] }));
        for (let i = 0; i < entries.length; i++) {
          const val = entries[i] && entries[i].value ? entries[i].value : entries[i];
          if (val && val.type === 'TWEET' && val.data) {
            const tid = val.data.tweetId || val.data.tweet_id;
            if (tid) {
              articleEmbedParents.set(String(tid), nextId ? String(nextId) : '');
              if (articleEmbedParents.size > 500) {
                const oldest = articleEmbedParents.keys().next().value;
                if (oldest !== undefined) articleEmbedParents.delete(oldest);
              }
            }
          }
        }
      }
      for (const k in node) walk(node[k], depth + 1, nextId);
    };
    try {
      walk(parsed, 0, null);
    } catch (_) {}
  }

  function findMatchedEmbeds(parsed) {
    const ids = [];
    const seenIds = new Set();
    let parentPostId = null;
    if (articleEmbedParents.size === 0) return { ids, parentPostId };

    const walk = (node, depth) => {
      if (depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      const id = node.rest_id || (node.legacy && node.legacy.id_str);
      if (id && (node.legacy || node.__typename === 'Tweet' || node.__typename === 'TweetWithVisibilityResults')) {
        const sid = String(id);
        if (articleEmbedParents.has(sid) && !seenIds.has(sid)) {
          seenIds.add(sid);
          ids.push(sid);
          if (!parentPostId) parentPostId = articleEmbedParents.get(sid) || null;
        }
      }
      for (const k in node) walk(node[k], depth + 1);
    };
    try {
      walk(parsed, 0);
    } catch (_) {}
    return { ids, parentPostId };
  }

  // ── ambient tweet cache & live CreateBookmark saving (in-memory only) ───────

  const ambientTweets = new Map();
  const pendingBookmarkSignals = new Map();

  function unwrapTweet(raw) {
    return raw?.__typename === 'TweetWithVisibilityResults' ? raw.tweet : raw;
  }

  function statusId() {
    return /^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/.exec(pathname() || '')?.[1];
  }

  function tweetRichness(raw) {
    if (!raw || typeof raw !== 'object') return 0;
    const t = unwrapTweet(raw);
    let score = 0;
    const noteText =
      t.note_tweet &&
      t.note_tweet.note_tweet_results &&
      t.note_tweet.note_tweet_results.result &&
      t.note_tweet.note_tweet_results.result.text;
    if (typeof noteText === 'string' && noteText.length > 0) score += 2;
    const art = t.article && t.article.article_results && t.article.article_results.result;
    if (art && typeof art === 'object') {
      score += 1;
      const blocks = art.content_state && art.content_state.blocks;
      const plain = art.plain_text;
      if (
        (Array.isArray(blocks) && blocks.length > 0) ||
        (typeof plain === 'string' && plain.trim().length > 0)
      ) {
        score += 4;
      }
    }
    const media = t.legacy?.extended_entities?.media || t.legacy?.entities?.media;
    if (media?.length) score += Math.min(media.length, 4) / 5;
    return score;
  }

  function rememberAmbientTweet(id, raw) {
    if (!id || !/^\d+$/.test(String(id)) || !raw || typeof raw !== 'object') return false;
    const tweet = unwrapTweet(raw);
    // Partial tweet references can arrive before the actual detail result.
    if (typeof tweet?.legacy?.full_text !== 'string' && !tweet?.note_tweet && !tweet?.article) return false;
    const sid = String(id);
    const existing = ambientTweets.get(sid);
    // A short detail response can carry a newer bookmark flag than a cached
    // long-form result. Keep the flag separate from the original payload.
    const saved = tweet.legacy?.bookmarked ?? tweet.bookmarked;
    const score = tweetRichness(raw);
    const entry = existing || {};
    if (typeof saved === 'boolean') entry.saved = saved;
    if (!existing || score >= entry.score) {
      entry.raw = raw;
      entry.score = score;
    }
    ambientTweets.delete(sid);
    ambientTweets.set(sid, entry);
    while (ambientTweets.size > CFG.ambientMax) {
      const oldest = ambientTweets.keys().next().value;
      if (oldest === undefined) break;
      ambientTweets.delete(oldest);
    }
    return true;
  }

  function prunePendingSignals(nowMs) {
    for (const [id, entry] of pendingBookmarkSignals) {
      if (nowMs - entry.createdAtMs > CFG.pendingSignalTtlMs) {
        pendingBookmarkSignals.delete(id);
      }
    }
  }

  function cacheAmbientTweets(parsed) {
    const newlyCached = [];
    const walk = (node, depth) => {
      if (depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }

      const tn = node.__typename;
      if (tn === 'User') {
        // Profile timelines sit under data.user.result, alongside account data.
        for (const key of ['timeline', 'timeline_v2']) {
          if (node[key]) walk(node[key], depth + 1);
        }
        return;
      }
      if (tn === 'UserUnavailable' || tn === 'TweetTombstone') {
        return;
      }

      if (tn === 'TweetWithVisibilityResults' && node.tweet && typeof node.tweet === 'object') {
        const inner = node.tweet;
        const tid = inner.rest_id || (inner.legacy && inner.legacy.id_str);
        if (tid && rememberAmbientTweet(tid, node)) {
          newlyCached.push(String(tid));
        }
        if (inner.quoted_status_result) walk(inner.quoted_status_result, depth + 1);
        if (inner.legacy && inner.legacy.retweeted_status_result) {
          walk(inner.legacy.retweeted_status_result, depth + 1);
        }
        return;
      }

      if (
        tn === 'Tweet' ||
        (node.legacy && typeof node.legacy === 'object' && typeof node.legacy.full_text === 'string')
      ) {
        const tid = node.rest_id || (node.legacy && node.legacy.id_str);
        if (tid && rememberAmbientTweet(tid, node)) {
          newlyCached.push(String(tid));
        }
        if (node.quoted_status_result) walk(node.quoted_status_result, depth + 1);
        if (node.legacy && node.legacy.retweeted_status_result) {
          walk(node.legacy.retweeted_status_result, depth + 1);
        }
        return;
      }

      for (const k in node) walk(node[k], depth + 1);
    };

    try {
      walk(parsed, 0);
    } catch (_) {
      return;
    }

    if (pendingBookmarkSignals.size > 0 && newlyCached.length > 0) {
      prunePendingSignals(Date.now());
      for (let i = 0; i < newlyCached.length; i++) {
        const sid = newlyCached[i];
        const pending = pendingBookmarkSignals.get(sid);
        if (!pending) continue;
        pendingBookmarkSignals.delete(sid);
        const entry = ambientTweets.get(sid);
        if (entry) {
          emitLiveBookmark(sid, entry, pending.bookmarkedAt, pending.op, pending.via);
        }
      }
    }
    const focal = statusId();
    if (focal && newlyCached.includes(focal)) captureSavedStatus(focal);
  }

  function validSnowflake(val) {
    if (val === null || val === undefined) return null;
    const s = String(val).trim();
    return /^\d+$/.test(s) ? s : null;
  }

  function extractTweetIdFromVars(vars) {
    if (!vars || typeof vars !== 'object') return null;
    return validSnowflake(vars.tweet_id !== undefined ? vars.tweet_id : vars.tweetId);
  }

  function extractTweetIdFromText(str) {
    if (typeof str !== 'string' || !str) return null;
    try {
      const obj = JSON.parse(str);
      if (obj && typeof obj === 'object') {
        if (typeof obj.variables === 'string') {
          try {
            const v = JSON.parse(obj.variables);
            const id = extractTweetIdFromVars(v);
            if (id) return id;
          } catch (_) {}
        } else if (obj.variables && typeof obj.variables === 'object') {
          const id = extractTweetIdFromVars(obj.variables);
          if (id) return id;
        }
        const topId = extractTweetIdFromVars(obj);
        if (topId) return topId;
      }
    } catch (_) {}

    try {
      const params = new URLSearchParams(str);
      const direct = validSnowflake(params.get('tweet_id') || params.get('tweetId'));
      if (direct) return direct;
      const vStr = params.get('variables');
      if (vStr) {
        const v = JSON.parse(vStr);
        const id = extractTweetIdFromVars(v);
        if (id) return id;
      }
    } catch (_) {}
    return null;
  }

  function extractTweetIdFromSignal(url, body) {
    try {
      if (typeof body === 'string') {
        const id = extractTweetIdFromText(body);
        if (id) return id;
      } else if (body && typeof body === 'object') {
        if (typeof body.get === 'function') {
          const direct = validSnowflake(body.get('tweet_id') || body.get('tweetId'));
          if (direct) return direct;
          const vStr = body.get('variables');
          if (typeof vStr === 'string') {
            const id = extractTweetIdFromText(vStr);
            if (id) return id;
          }
        } else if (
          typeof TextDecoder === 'function' &&
          (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
        ) {
          const text = new TextDecoder().decode(body);
          const id = extractTweetIdFromText(text);
          if (id) return id;
        }
      }
    } catch (_) {}

    if (typeof url === 'string' && url) {
      try {
        const u = new URL(url, 'https://x.com');
        const direct = validSnowflake(
          u.searchParams.get('tweet_id') || u.searchParams.get('tweetId')
        );
        if (direct) return direct;
        const vStr = u.searchParams.get('variables');
        if (vStr) {
          const id = extractTweetIdFromText(vStr);
          if (id) return id;
        }
      } catch (_) {}
    }
    return null;
  }

  function signalResponseSucceeded(text) {
    if (typeof text !== 'string' || !text.trim()) return true;
    try {
      const parsed = JSON.parse(text);
      if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray(parsed.errors) &&
        parsed.errors.length > 0 &&
        !parsed.data
      ) {
        return false;
      }
    } catch (_) {
      /* non-JSON 2xx stub is fine */
    }
    return true;
  }

  // An already-bookmarked post can arrive without a CreateBookmark request in
  // this tab. Only the exact status in the address bar is eligible for recovery.
  function captureSavedStatus(id) {
    const entry = ambientTweets.get(id);
    if (!entry || !hooked || (!entry.saved && entry.sentScore === undefined)) return;
    if (entry.sentScore >= entry.score) {
      sendMedia(entry.raw, { verify: true });
      return;
    }
    emitLiveBookmark(id, entry, null, 'TweetDetail', 'status');
  }

  function emitLiveBookmark(tweetId, entry, bookmarkedAt, op, via) {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawTweet = entry.raw;
    queue.push({
      v: CFG.wireVersion,
      kind: 'bookmark',
      captured_at: nowSec,
      bookmarked_at: bookmarkedAt,
      op: op || 'CreateBookmark',
      via: via,
      raw_tweet: rawTweet,
    });
    entry.sentScore = entry.score;
    render();
    recordArticleEmbeds(rawTweet);
    sendMedia(rawTweet, { verify: true });
    // The user can close the tab immediately after saving. Send the post now,
    // independently of thumbnail downloads and the timeline batch timer.
    void flush();
    log.info('captured live bookmark', tweetId, op || 'CreateBookmark');
  }

  function onBookmarkSignal(tweetId, url, responseText, via) {
    try {
      const sid = validSnowflake(tweetId);
      if (!sid) return;
      if (!signalResponseSucceeded(responseText)) {
        log.warn('bookmark mutation returned errors, ignored', sid);
        return;
      }

      const nowMs = Date.now();
      const bookmarkedAt = Math.floor(nowMs / 1000);
      const op = operationName(url) || 'CreateBookmark';
      const entry = ambientTweets.get(sid);
      if (entry) {
        emitLiveBookmark(sid, entry, bookmarkedAt, op, via);
        return;
      }

      prunePendingSignals(nowMs);
      if (pendingBookmarkSignals.has(sid)) pendingBookmarkSignals.delete(sid);
      pendingBookmarkSignals.set(sid, { bookmarkedAt, op, via, createdAtMs: nowMs });
      while (pendingBookmarkSignals.size > 200) {
        const oldest = pendingBookmarkSignals.keys().next().value;
        if (oldest === undefined) break;
        pendingBookmarkSignals.delete(oldest);
      }
      log.info('queued pending bookmark signal', sid);
    } catch (e) {
      log.warn('bookmark signal failed', e);
    }
  }

  function onBody(url, text, via) {
    try {
      if (typeof text !== 'string' || text.length === 0) return;
      if (text.length > CFG.maxBodyChars) {
        log.warn('body too large, skipped', text.length);
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        // A partial or non-JSON body is normal (aborted navigation, error
        // page). Never surfaced, never fatal.
        return;
      }

      cacheAmbientTweets(parsed);

      const kind = routeKind();
      const op = operationName(url) || 'Bookmarks';
      if (CFG.articleOpPattern.test(op) && !CFG.opPattern.test(op)) {
        if (hasArticleBody(parsed)) {
          recordArticleEmbeds(parsed);
          const hash = bodyHash(text);
          if (queue.firstSight(hash)) {
            queue.push({
              v: CFG.wireVersion,
              kind: 'page',
              captured_at: Math.floor(Date.now() / 1000),
              op: op,
              via: via,
              existing_only: true,
              raw: parsed,
            });
            render();
            log.info('captured full article enrichment', op);
          }
          sendMedia(parsed, { onlyArticles: true });
          scheduleFlush();
          return;
        }

        const matched = findMatchedEmbeds(parsed);
        if (matched.ids.length === 0) return;

        const hash = bodyHash(text);
        if (queue.firstSight(hash)) {
          queue.push({
            v: CFG.wireVersion,
            kind: 'page',
            captured_at: Math.floor(Date.now() / 1000),
            op: op,
            via: via,
            embed_ids: matched.ids,
            parent_post_id: matched.parentPostId || undefined,
            raw: parsed,
          });
          render();
          log.info('captured article embeds', op, matched.ids.length);
        }
        sendMedia(parsed, {
          allowPostIds: new Set(matched.ids),
          reportPostId: matched.parentPostId || null,
        });
        scheduleFlush();
        return;
      }

      if (kind !== 'bookmarks' || !CFG.opPattern.test(op)) {
        return;
      }

      const info = peek(parsed);
      if (!info.sawTimeline) {
        log.info('no timeline instructions, ignored');
        return;
      }

      const hash = bodyHash(text);
      if (queue.firstSight(hash)) {
        queue.push({
          v: CFG.wireVersion,
          kind: 'page',
          captured_at: Math.floor(Date.now() / 1000),
          op: op,
          via: via,
          raw: parsed,
        }, info.ids);
        render();

        log.info('captured', op, info.ids.length, 'posts, cursor', info.bottomCursor);
      } else {
        log.info('repeat page, ignored', hash);
      }

      // Thumbnails are collected for every page that carries a timeline, not
      // only the ones whose bytes are new. Re-opening the bookmarks page gives
      // the same page bodies — `firstSight` above rejects them — and that is
      // exactly the pass that fills in previews for posts already in the
      // library. Its own URL dedupe is what keeps the second pass cheap.
      sendMedia(parsed);

      scheduleFlush();
    } catch (e) {
      // The non-negotiable: a capture bug must never reach the page.
      log.warn('capture failed', e);
    }
  }

  // ── thumbnails ─────────────────────────────────────────────────────────────
  //
  // The one place in this script that requests something from X's CDN, and the
  // reason it is here rather than in the app: the app links no HTTP client and
  // holds no X credential (PRD §4.3, §7.5). The browser is the only place an
  // image request can legitimately originate, so it originates here.
  //
  // Each item is one request for the smallest variant X serves. That is a
  // deliberate trade — a few kilobytes per bookmark instead of the full picture
  // — and it is why this is bounded, rate-limited and switchable.

  const mediaQueue = [];
  const mediaInFlight = new Set();
  let mediaRunning = false;

  /** The preview URL we keep for a media item. */
  function thumbUrl(url) {
    if (!CFG.mediaThumbName) return String(url);
    const target = new URL(url);
    target.searchParams.set('name', CFG.mediaThumbName);
    return target.href;
  }

  /**
   * The URL that is actually fetched for a media item.
   *
   * A post's picture is asked for at the chosen variant; an avatar is kept as
   * the payload named it, because `profile_images` does not serve `?name=`.
   */
  function targetUrl(item) {
    return item.avatar ? String(item.url) : thumbUrl(item.url);
  }

  /**
   * The key a media item is remembered under: the URL fetched, not the URL
   * stored.
   *
   * Including the variant means changing `mediaThumbName` re-fetches media
   * already kept at the old size — without this, every preview saved before the
   * change would stay at the old resolution forever, because the remembered set
   * has no idea a better one exists.
   */
  function mediaKey(item) {
    return targetUrl(item);
  }

  function deliveredKey(url) {
    return 'delivered:' + CFG.mediaThumbName + ':' + url;
  }

  /**
   * Every media item on a captured page, deduped by URL.
   *
   * Walks the whole payload rather than only `instructions`: conversation
   * modules and quoted posts carry real tweets too, and a saved post that
   * quotes a photo should show both pictures.
   */
  function collectMedia(parsed, opts) {
    const onlyArticles = !!(opts && opts.onlyArticles);
    const allowPostIds = (opts && opts.allowPostIds) || null;
    const reportPostId = (opts && opts.reportPostId) || null;
    const out = [];
    const seen = new Set();

    const pushUrl = (postId, url, extra) => {
      if (!url || seen.has(url) || !/^https:\/\/pbs\.twimg\.com\//i.test(url)) return;
      seen.add(url);
      out.push(Object.assign({ postId: postId ? String(postId) : null, url: String(url) }, extra || {}));
    };

    const walk = (node, depth, currentPostId, inAllowed) => {
      if (depth > 24 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1, currentPostId, inAllowed);
        return;
      }

      const legacy = node.legacy;
      const ownId = node.rest_id || (legacy && legacy.id_str) || null;
      const postId = ownId || currentPostId || null;
      let allowed = inAllowed;
      if (allowPostIds) {
        if (ownId && (legacy || node.__typename === 'Tweet' || node.__typename === 'TweetWithVisibilityResults')) {
          allowed = allowPostIds.has(String(ownId));
        }
      }

      if (allowed) {
        const targetId = reportPostId || postId;
        if (!onlyArticles && legacy && typeof legacy === 'object') {
          let list = legacy.extended_entities && legacy.extended_entities.media;
          if (!Array.isArray(list) || list.length === 0) {
            list = legacy.entities && legacy.entities.media;
          }
          if (Array.isArray(list) && postId) {
            for (let i = 0; i < list.length; i++) {
              const m = list[i];
              const url = m && (m.media_url_https || m.media_url);
              pushUrl(targetId, url);
            }
          }
        }

        const art = node.article && node.article.article_results && node.article.article_results.result;
        const artObj = art || (node.cover_media || node.media_entities ? node : null);
        if (artObj && typeof artObj === 'object') {
          const cover =
            (artObj.cover_media && artObj.cover_media.media_info && artObj.cover_media.media_info.original_img_url) ||
            (artObj.cover_media && artObj.cover_media.media_url_https);
          pushUrl(targetId, cover);
          if (Array.isArray(artObj.media_entities)) {
            for (let i = 0; i < artObj.media_entities.length; i++) {
              const me = artObj.media_entities[i];
              const murl =
                (me && me.media_info && me.media_info.original_img_url) ||
                (me && me.media_url_https);
              pushUrl(targetId, murl);
            }
          }
        }

        if (!onlyArticles) {
          const avatar =
            (node.avatar && node.avatar.image_url) ||
            (legacy && legacy.profile_image_url_https);
          pushUrl(reportPostId, avatar, { avatar: true });
        }
      }

      for (const k in node) walk(node[k], depth + 1, postId, allowed);
    };

    try {
      walk(parsed, 0, null, !allowPostIds);
    } catch (_) {
      /* a shape we did not expect is never a reason to fail a capture */
    }
    return out;
  }

  /** Base64 of an ArrayBuffer, in chunks so a poster does not blow the stack. */
  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  /** `content-type` out of GM_xmlhttpRequest's raw header block. */
  function mimeOf(headers, fallback) {
    if (typeof headers !== 'string') return fallback;
    // Split on the newline's character code rather than a string literal: this
    // file is edited through tools that turn an escape sequence into a real
    // line break, and a real line break inside a literal is a syntax error.
    const lines = headers.split(String.fromCharCode(10));
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i].toLowerCase().indexOf('content-type:');
      if (at === -1) continue;
      const value = lines[i].slice(at + 13).split(';')[0].trim().toLowerCase();
      if (value) return value;
    }
    return fallback;
  }

  function mediaSeenSet() {
    const list = store.getJSON('mediaSeen', []);
    return new Set(Array.isArray(list) ? list : []);
  }

  function mediaSeenSave(set) {
    const all = Array.from(set);
    store.setJSON('mediaSeen', all.slice(Math.max(0, all.length - CFG.mediaSeenMax)));
  }

  function mediaWorks() {
    return !!store.get('mediaEnabled', CFG.mediaEnabled);
  }

  /** Fetch one thumbnail and turn it into a wire record. */
  async function fetchThumb(item) {
    const url = targetUrl(item);
    const request = {
      method: 'GET',
      url: url,
      responseType: 'arraybuffer',
      timeout: 20000,
    };
    let r = await gmRequest(request).catch(() => null);
    // One retry for a dropped connection or a transient CDN failure. Never
    // retry a rate limit, unavailable image or rejected content in a loop.
    if (!r || [0, 408, 500, 502, 503, 504].includes(r.status)) {
      await new Promise(resolve => setTimeout(resolve, 750));
      if (!mediaWorks()) return null;
      r = await gmRequest(request);
    }

    if (r.status !== 200 || !r.response) {
      log.warn('thumbnail failed', r.status, url);
      return null;
    }
    const size = r.response.byteLength || 0;
    if (size === 0 || size > CFG.mediaMaxBytes) {
      log.warn('thumbnail skipped, ' + size + ' bytes', url);
      return null;
    }

    // An error page is a 200 with HTML in it often enough to be worth one
    // check here. The app refuses these too — it is the authority — but there
    // is no reason to spend a base64 round trip on a message.
    const mime = mimeOf(r.responseHeaders, 'image/jpeg');
    if (mime.indexOf('image/') !== 0) {
      log.warn('thumbnail is not an image', mime, url);
      return null;
    }

    return {
      postId: item.postId,
      url: item.url,
      mime: mime,
      data: toBase64(r.response),
    };
  }

  /** Queue every thumbnail on this page that has not already been sent. */
  function sendMedia(parsed, opts) {
    if (!mediaWorks()) return;
    const items = collectMedia(parsed, opts);
    if (!items.length) return;

    const seen = mediaSeenSet();
    const added = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = mediaKey(item);
      if (queue.pendingMedia.has(item.url) || mediaInFlight.has(key)) continue;
      if (seen.has(deliveredKey(item.url))) continue;
      // Before 0.5.3 a seen URL meant downloaded, even if a closing tab lost
      // the handoff. Recheck legacy entries on a focused save or revisit.
      if (seen.has(key) && !opts?.verify) continue;
      mediaInFlight.add(key);
      added.push(item);
    }
    if (!added.length) return;
    if (opts?.verify) {
      // Start the saved post's photos before its avatar and background backfill.
      added.sort((a, b) => Number(!!a.avatar) - Number(!!b.avatar));
      mediaQueue.unshift(...added);
    } else {
      mediaQueue.push(...added);
    }
    log.info('thumbnails queued', added.length);
    drainMedia();
  }

  async function drainMedia() {
    if (mediaRunning || mediaQueue.length === 0) return;
    mediaRunning = true;

    let stored = 0;

    const worker = async () => {
      while (mediaQueue.length > 0) {
        const item = mediaQueue.shift();
        try {
          const rec = await fetchThumb(item);
          if (rec) {
            queue.push({
              v: CFG.wireVersion,
              kind: 'media',
              captured_at: Math.floor(Date.now() / 1000),
              post_id: rec.postId,
              url: rec.url,
              mime: rec.mime,
              data: rec.data,
            });
            stored++;
            if (ambientTweets.get(rec.postId)?.sentScore !== undefined) void flush();
            else scheduleFlush();
          }
        } catch (e) {
          log.warn('thumbnail error', e);
        } finally {
          mediaInFlight.delete(mediaKey(item));
        }

        if (CFG.mediaGapMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, CFG.mediaGapMs));
        }
      }
    };

    try {
      const workers = [];
      const n = Math.max(1, CFG.mediaConcurrency);
      for (let i = 0; i < n; i++) workers.push(worker());
      await Promise.all(workers);
    } finally {
      mediaRunning = false;
      if (stored) {
        render();
      }
      if (mediaQueue.length > 0) drainMedia();
    }
  }

  // ── interception ───────────────────────────────────────────────────────────

  function hookFetch() {
    try {
      const original = W.fetch;
      if (typeof original !== 'function') {
        loudly('window.fetch was not a function, so there was nothing to hook');
        return;
      }

      // `intoPage` matters more here than anywhere else: if the page cannot
      // call this, x.com cannot make a single request.
      W.fetch = intoPage(function (input, init) {
        let url = '';
        let mode = null;
        let signalId = null;
        let signalIdPromise = null;
        try {
          url = urlOf(input);
          mode = inspectRequest(url);
          if (mode === 'signal') {
            signalId = extractTweetIdFromSignal(url, init && init.body);
            if (!signalId && input && typeof input === 'object' && typeof input.clone === 'function') {
              try {
                const reqCopy = input.clone();
                if (reqCopy && typeof reqCopy.text === 'function') {
                  signalIdPromise = reqCopy.text().then(
                    intoPage(function (reqText) {
                      return extractTweetIdFromText(reqText);
                    }),
                    intoPage(function () {
                      return null;
                    })
                  );
                }
              } catch (_) {}
            }
          }
        } catch (_) {}

        const promise = callOriginal(original, this, arguments);
        try {
          if (mode === 'signal') {
            const syncId = signalId;
            const asyncIdPromise = signalIdPromise;
            promise.then(
              intoPage(function (response) {
                try {
                  if (!response || !response.ok) return;
                  const copy = response.clone();
                  copy.text().then(
                    intoPage(function (t) {
                      if (syncId) {
                        onBookmarkSignal(syncId, url, t, 'fetch');
                      } else if (asyncIdPromise && typeof asyncIdPromise.then === 'function') {
                        asyncIdPromise.then(
                          intoPage(function (tid) {
                            if (tid) onBookmarkSignal(tid, url, t, 'fetch');
                          }),
                          noop
                        );
                      }
                    }),
                    noop
                  );
                } catch (_) {}
              }),
              noop
            );
          } else if (mode === 'response') {
            promise.then(
              intoPage(function (response) {
                try {
                  if (!response || !response.ok) return;
                  // clone() FIRST, so the page's own consumer still gets a
                  // readable body. Reading the original would break x.com.
                  const copy = response.clone();
                  copy.text().then(
                    intoPage(function (t) {
                      onBody(url, t, 'fetch');
                    }),
                    noop
                  );
                } catch (_) {}
              }),
              noop
            );
          }
        } catch (_) {}
        return promise;
      });
    } catch (e) {
      // `loudly`, not `log.warn`. A hook that quietly fails to install is
      // capture that quietly does not happen, which is the exact failure this
      // script has spent the longest time concealing from itself.
      loudly('could not hook fetch', e);
    }
  }

  const xhrUrls = typeof WeakMap === 'function' ? new WeakMap() : null;
  const xhrSignalIds = typeof WeakMap === 'function' ? new WeakMap() : null;

  function hookXhr() {
    try {
      const proto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
      if (!proto) {
        loudly('XMLHttpRequest was not there to hook');
        return;
      }

      const originalOpen = proto.open;
      const originalSend = proto.send;

      proto.open = intoPage(function (method, url) {
        try {
          if (xhrUrls) xhrUrls.set(this, url);
          else this.__xdlUrl = url;
          if (xhrSignalIds) xhrSignalIds.delete(this);
          else this.__xdlSignalId = null;
        } catch (_) {}
        return callOriginal(originalOpen, this, arguments);
      });

      proto.send = intoPage(function (body) {
        try {
          const self = this;
          const url = (xhrUrls ? xhrUrls.get(self) : self.__xdlUrl) || '';
          if (isSignalOperation(url) && routeKind() !== null) {
            const tid = extractTweetIdFromSignal(url, body);
            if (tid) {
              if (xhrSignalIds) xhrSignalIds.set(self, tid);
              else self.__xdlSignalId = tid;
            }
          }
          self.addEventListener(
            'load',
            intoPage(function () {
              try {
                if (self.status < 200 || self.status >= 300) return;
                const reqUrl = (xhrUrls ? xhrUrls.get(self) : self.__xdlUrl) || '';
                const type = self.responseType;
                if (type && type !== 'text' && type !== 'json') return;
                if (isSignalOperation(reqUrl) && routeKind() !== null) {
                  const tid =
                    (xhrSignalIds ? xhrSignalIds.get(self) : self.__xdlSignalId) ||
                    extractTweetIdFromSignal(reqUrl, null);
                  if (!tid) return;
                  const text =
                    type === 'json' ? JSON.stringify(self.response) : self.responseText;
                  onBookmarkSignal(tid, reqUrl, text, 'xhr');
                  return;
                }
                if (!isObservedResponseOperation(reqUrl)) return;
                // responseText throws for arraybuffer/blob response types.
                const text =
                  type === 'json' ? JSON.stringify(self.response) : self.responseText;
                onBody(reqUrl, text, 'xhr');
              } catch (_) {}
            })
          );
        } catch (_) {}
        return callOriginal(originalSend, this, arguments);
      });
    } catch (e) {
      loudly('could not hook XMLHttpRequest', e);
    }
  }

  // ── hook lifetime, and the route gate ──────────────────────────────────────
  //
  // The hooks exist only while the bookmarks timeline is on screen, and are
  // removed when it is not. Two reasons, and the second is the important one:
  //
  //   1. They are only useful there. Every other route gets the risk and none
  //      of the benefit.
  //   2. They are the one thing in this file that can stop x.com loading, and
  //      a page-breaking bug that only shows up on routes you were not testing
  //      deserves more caution than a tidy implementation.

  let hooked = false;
  let savedOriginals = null;

  /**
   * Read `location.pathname` without assuming which compartment can.
   *
   * `unsafeWindow.location` is the page's own object, and on Firefox reading a
   * property off it can be refused across the Xray boundary — the same failure
   * that produced `Permission denied to access property "capture"`, one object
   * over. There is no need to reach through it: this compartment's `location`
   * is the same URL in the same document. So the page window is tried first,
   * the local one is the fallback, and a refusal is reported instead of being
   * mistaken for "not our route".
   *
   * That mistake is the specific bug this replaces. The gate swallowed every
   * error and answered `false`, so a compartment refusal looked exactly like an
   * ordinary page: no pill, no capture, and not one line in the console.
   */
  function pathname() {
    try {
      const p = W.location && W.location.pathname;
      if (typeof p === 'string') return p;
      loudly('unsafeWindow.location.pathname was not a string', p);
    } catch (e) {
      loudly('could not read unsafeWindow.location', e);
    }
    try {
      return location.pathname;
    } catch (e) {
      loudly('could not read location', e);
      return null;
    }
  }

  const NON_PROFILE_TOP_SEGMENTS = new Set([
    'i',
    'login',
    'logout',
    'signup',
    'account',
    'settings',
    'messages',
    'compose',
    'oauth',
    'sessions',
    'tos',
    'privacy',
    'rules',
    'about',
    'help',
    'jobs',
    'intent',
    'share',
    'download',
  ]);

  function routeKind() {
    const p = pathname();
    if (typeof p !== 'string') return null;
    if (CFG.activeRoutes.some((r) => p === r || p.startsWith(r + '/'))) {
      return 'bookmarks';
    }
    if (/^\/i\/article(\/|$)/.test(p) || /^\/(?:[^/]+|i\/web)\/(article|status)\/\d+/.test(p)) {
      return 'article';
    }
    if (p === '/' || CFG.liveRoutes.some((r) => p === r || p.startsWith(r + '/'))) {
      return 'live';
    }
    const profileMatch = p.match(
      /^\/([A-Za-z0-9_]{1,32})(?:\/(with_replies|highlights|articles|media|likes|lists))?\/?$/
    );
    if (profileMatch && !NON_PROFILE_TOP_SEGMENTS.has(profileMatch[1].toLowerCase())) {
      return 'live';
    }
    return null;
  }

  /** Is the current route one this script does any work on? */
  function routeIsActive() {
    return routeKind() !== null;
  }

  function installHooks() {
    if (hooked) return;
    // Captured before anything is replaced, so leaving the route can put back
    // exactly what was there rather than a wrapper around a wrapper.
    try {
      const proto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
      savedOriginals = {
        fetch: W.fetch,
        open: proto && proto.open,
        send: proto && proto.send,
      };
    } catch (_) {
      savedOriginals = null;
    }
    hookFetch();
    hookXhr();
    hooked = true;
    // Unconditional, and on `log` so the Logs filter shows it. "The hooks went
    // in" is the fact every other diagnosis is relative to, and it used to be a
    // debug-gated line: invisible in exactly the situation where it mattered.
    try {
      console.log(
        '[xitter-dl] hooks installed, exportFunction ' +
          (typeof exportFunction === 'function' ? 'available' : 'absent')
      );
    } catch (_) {}
  }

  function removeHooks() {
    if (!hooked) return;
    if (savedOriginals) {
      try {
        if (savedOriginals.fetch) W.fetch = savedOriginals.fetch;
      } catch (_) {}
      try {
        const proto = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
        if (proto && savedOriginals.open) proto.open = savedOriginals.open;
        if (proto && savedOriginals.send) proto.send = savedOriginals.send;
      } catch (_) {}
    }
    hooked = false;
    log.info('hooks removed');
  }

  /**
   * Run something when the route becomes active, and something else when it
   * stops being active.
   *
   * Polled rather than driven by `popstate`, because x.com's client-side
   * navigation does not reliably announce itself and a 500 ms lag is invisible
   * here: the timeline's first request happens after the route settles, so the
   * hooks are always installed before there is anything to catch.
   *
   * The capture gate needs only the path. The independent status button also
   * uses this tick to notice when X replaces its floating controls.
   */
  function watchRoute(onActive, onInactive) {
    let active = null;
    let lastPath = null;
    const check = () => {
      ui?.syncDock?.();
      let now;
      let path = null;
      try {
        now = routeIsActive();
        path = pathname();
      } catch (_) {
        return;
      }
      if (now === active) {
        if (path !== lastPath) {
          lastPath = path;
          // A single-page navigation can show a detail response cached before
          // the address bar changed, with no further network response.
          if (now) captureSavedStatus(statusId());
          if (ui && !ui.panel.hidden) render();
        }
        return;
      }
      active = now;
      lastPath = path;
      // Once per transition, so the gate's decision is on the record. Without
      // it, "the route is not ours" and "this script never ran" read the same.
      // `log`, not `info`, for the same reason as the beacon above.
      try {
        console.log('[xitter-dl] route ' + (now ? 'active' : 'inactive'), path);
      } catch (_) {}
      if (now) onActive();
      else onInactive();
    };
    check();
    setInterval(check, 500);
  }

  // ── transport: loopback only ───────────────────────────────────────────────

  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      try {
        GM_xmlhttpRequest({
          method: opts.method,
          url: opts.url,
          data: opts.data,
          headers: opts.headers || {},
          timeout: opts.timeout || 15000,
          // Only used for thumbnails. Without it a binary body arrives as a
          // lossy `responseText` and the image is corrupt before it is encoded.
          responseType: opts.responseType || undefined,
          onload: resolve,
          onerror: function () {
            reject(new Error('loopback request failed'));
          },
          ontimeout: function () {
            reject(new Error('loopback request timed out'));
          },
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function randomHex(bytes) {
    const a = new Uint8Array(bytes);
    try {
      const c =
        (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function'
          ? crypto
          : W.crypto) || null;
      if (c) c.getRandomValues(a);
    } catch (_) {
      for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    }
    return Array.prototype.map.call(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function portCandidates() {
    const cached = store.get('port', null);
    const all = [];
    for (let p = CFG.portFirst; p <= CFG.portLast; p++) all.push(p);
    if (cached && all.indexOf(cached) !== -1) {
      all.splice(all.indexOf(cached), 1);
      all.unshift(cached);
    }
    return all;
  }

  /**
   * Find the app and prove it is the app.
   *
   * The app answers `/v1/hello` with the `probe` value we just invented. That
   * echo is the whole point: without it we would have to send the install
   * secret to every port in the range to discover which one is listening, and
   * whichever unrelated process happened to be squatting on the wrong port
   * would receive it. The app discloses nothing here that we did not supply.
   */
  async function findPort() {
    for (const port of portCandidates()) {
      try {
        const probe = randomHex(8);
        const r = await gmRequest({
          method: 'GET',
          url: 'http://127.0.0.1:' + port + '/v1/hello?probe=' + probe,
          timeout: 2500,
        });
        if (r.status !== 200) continue;
        const j = JSON.parse(r.responseText);
        if (j && j.app === 'xitter-dl' && j.probe === probe) {
          if (store.get('port', null) !== port) store.set('port', port);
          return port;
        }
      } catch (_) {
        /* next port */
      }
    }
    return null;
  }

  let flushTimer = null;
  let flushing = false;

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      flush();
    }, CFG.flushDelayMs);
  }

  async function flush() {
    if (flushing || queue.size() === 0) return;
    const secret = store.get('secret', null);
    if (!secret) {
      // Buffered until the user pairs. Nothing is lost.
      return;
    }

    flushing = true;
    try {
      const port = await findPort();
      if (store.get('secret', null) !== secret) return;
      if (!port) {
        setStatus('app-not-running');
        return;
      }

      while (queue.size() > 0) {
        const batch = queue.takeWithin(CFG.batchMax, CFG.batchMaxChars);
        const body = batch.join('\n') + '\n';
        let r;
        try {
          r = await gmRequest({
            method: 'POST',
            url: 'http://127.0.0.1:' + port + '/v1/capture',
            data: body,
            headers: {
              Authorization: 'Bearer ' + secret,
              'Content-Type': 'application/x-ndjson',
              // The window shows this next to "Connected". The pairing label is
              // frozen at pairing time, so without it the app can only report
              // whatever version happened to pair — often not the one running.
              'X-Xdl-Version': CFG.scriptVersion,
            },
          });
        } catch (e) {
          if (store.get('secret', null) === secret) setStatus('app-not-running');
          return; // keep the batch queued
        }

        if (store.get('secret', null) !== secret) return;
        if (r.status === 200) {
          let report = {};
          try {
            report = JSON.parse(r.responseText);
          } catch (_) {}
          if (report?.ok !== true) {
            setStatus('error');
            return;
          }
          queue.delivered(batch, report);
          recordReceipt(report);
          if (typeof report.bundledScriptVersion === 'string' && report.bundledScriptVersion.trim()) {
            appScriptVersion = report.bundledScriptVersion.trim();
          }
          setStatus('ok');
        } else if (r.status === 401) {
          // The secret was revoked, or belongs to a previous install.
          forgetPairing();
          setStatus('needs-pairing');
          return;
        } else {
          setStatus('error');
          return; // keep the batch queued and retry later
        }
      }
    } finally {
      flushing = false;
    }
  }

  // ── pairing ────────────────────────────────────────────────────────────────

  function forgetPairing() {
    store.set('secret', null);
    store.set('lastBookmarkSavedAt', null);
    importedBookmarks = 0;
    incompleteCapture = false;
  }

  async function redeem(code) {
    const port = await findPort();
    if (!port) throw new Error('The xitter-dl app is not running.');

    const r = await gmRequest({
      method: 'POST',
      url: 'http://127.0.0.1:' + port + '/v1/pair',
      data: JSON.stringify({ code: code, label: 'userscript ' + CFG.scriptVersion }),
      headers: { 'Content-Type': 'application/json' },
    });

    let j = {};
    try {
      j = JSON.parse(r.responseText);
    } catch (_) {}

    if (r.status !== 200 || !j.secret) {
      throw new Error(j.error || 'That code was not accepted.');
    }

    store.set('secret', j.secret);
    if (j.port) store.set('port', j.port);
    setStatus('ok');
    flush();
    return j;
  }

  let statusCheckInFlight = null;

  async function checkBridgeStatus() {
    const secret = store.get('secret', null);
    if (!secret) return false;
    if (statusCheckInFlight) return statusCheckInFlight;
    statusCheckInFlight = (async () => {
      try {
        const port = await findPort();
        if (store.get('secret', null) !== secret) return false;
        if (!port) {
          setStatus('app-not-running');
          return false;
        }
        const r = await gmRequest({
          method: 'GET',
          url: 'http://127.0.0.1:' + port + '/v1/status',
          headers: {
            Authorization: 'Bearer ' + secret,
            'X-Xdl-Version': CFG.scriptVersion,
          },
          timeout: 3000,
        });
        if (store.get('secret', null) !== secret) return false;
        if (r.status === 200) {
          let j = {};
          try {
            j = JSON.parse(r.responseText);
          } catch (_) {}
          if (typeof j.bundledScriptVersion === 'string' && j.bundledScriptVersion.trim()) {
            appScriptVersion = j.bundledScriptVersion.trim();
          }
          setStatus('ok');
          return true;
        }
        if (r.status === 401) {
          forgetPairing();
          setStatus('needs-pairing');
          return false;
        }
        setStatus('error');
        return false;
      } catch (_) {
        if (store.get('secret', null) === secret) setStatus('app-not-running');
        return false;
      } finally {
        statusCheckInFlight = null;
      }
    })();
    return statusCheckInFlight;
  }

  let oneClickCancel = null;

  async function requestOneClickPair(onState) {
    if (oneClickCancel) oneClickCancel();
    let cancelled = false;
    oneClickCancel = () => {
      cancelled = true;
    };

    const port = await findPort();
    if (!port) throw new Error('The xitter-dl app is not running.');

    onState('Asking the xitter-dl app\u2026');
    const req = await gmRequest({
      method: 'POST',
      url: 'http://127.0.0.1:' + port + '/v1/pair/request',
      data: JSON.stringify({ label: 'userscript ' + CFG.scriptVersion }),
      headers: { 'Content-Type': 'application/json' },
    });

    let j = {};
    try {
      j = JSON.parse(req.responseText);
    } catch (_) {}

    if (req.status === 404 || req.status === 405) {
      throw new Error('This app build needs the 8-character code below.');
    }
    if (req.status !== 200 || !j.requestId) {
      throw new Error(j.error || 'Could not start pairing.');
    }

    onState('Click Approve in the xitter-dl window\u2026');
    const deadline = Date.now() + (j.expiresIn || 120) * 1000;
    while (!cancelled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      if (cancelled) return;
      const poll = await gmRequest({
        method: 'POST',
        url: 'http://127.0.0.1:' + port + '/v1/pair/poll',
        data: JSON.stringify({ requestId: j.requestId }),
        headers: { 'Content-Type': 'application/json' },
      });
      let p = {};
      try {
        p = JSON.parse(poll.responseText);
      } catch (_) {}

      if (poll.status === 200 && p.status === 'approved' && p.secret) {
        store.set('secret', p.secret);
        if (p.port) store.set('port', p.port);
        setStatus('ok');
        flush();
        return;
      }
      if (poll.status === 200 && p.status === 'denied') {
        throw new Error('Connection was denied in xitter-dl.');
      }
      if (poll.status === 404) {
        throw new Error('Connection request expired \u2014 try again.');
      }
    }
    if (!cancelled) throw new Error('Timed out waiting for approval in xitter-dl.');
  }

  // ── the capture menu ──────────────────────────────────────────────────────

  let ui = null;
  let statusKind = 'idle';
  let appScriptVersion = null;

  function versionIsOlder(installed, bundled) {
    if (typeof installed !== 'string' || typeof bundled !== 'string') return false;
    const parse = (s) => {
      const parts = s.trim().replace(/^[vV]/, '').split('.');
      if (!parts.length || parts.some((p) => !/^\d+$/.test(p))) return null;
      return parts.map((p) => Number(p));
    };
    const a = parse(installed);
    const b = parse(bundled);
    if (!a || !b) return false;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x < y) return true;
      if (x > y) return false;
    }
    return false;
  }

  function setStatus(kind) {
    statusKind = kind;
    render();
  }

  // A remembered pairing is distinct from a successful connection. A delayed
  // bridge response must also respect a route change or disabled capture.
  function captureStatus() {
    if (!routeIsActive()) {
      return { label: 'Paused', note: 'Capture is paused on this page' };
    }
    if (started && !canHook) {
      return { label: 'Capture off', tone: 'bad', note: 'Firefox cannot patch fetch safely' };
    }
    if (!hooked && started) {
      return { label: 'Capture off', note: 'Capture is disabled in the userscript menu' };
    }
    switch (statusKind) {
      case 'ok':
        if (incompleteCapture) return { label: 'Sync issue', tone: 'warn', note: 'Some items didn’t sync. Reopen Bookmarks to retry.' };
        return { label: 'Connected', tone: 'ok' };
      case 'needs-pairing':
        return { label: 'Not paired', tone: 'unpaired', note: 'Connect with the app or enter a code' };
      case 'app-not-running':
        return { label: 'App offline', tone: 'warn', note: 'Open the desktop app to reconnect' };
      case 'error':
        return { label: 'Sync failed', tone: 'bad', note: 'Check that xitter-dl is running' };
      default:
        return { label: 'Checking…' };
    }
  }

  // Body specifically, never `documentElement`.
  //
  // At `@run-at document-start` the parser has not created `<body>` yet, and
  // falling back to `documentElement` meant the pill got appended directly to
  // `<html>` — outside the body box, in a position the HTML parser never
  // produces and X's own bundle has no reason to preserve. Waiting for `body`
  // costs nothing and puts the pill where every other element on the page
  // lives.
  function host() {
    try {
      const d = pageDoc();
      return (d && d.body) || null;
    } catch (e) {
      loudly('could not read document.body', e);
      return null;
    }
  }

  function append(parent, tag, className, text) {
    const el = pageDoc().createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    if (tag === 'button') el.type = 'button';
    parent.appendChild(el);
    return el;
  }

  // Same quill as ui/public/xitter-dl.svg, embedded so the button works offline.
  function appendMark(button) {
    const D = pageDoc();
    const ns = 'http://www.w3.org/2000/svg';
    const svg = D.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const quill = D.createElementNS(ns, 'path');
    quill.setAttribute('d', 'M1.5 17.5 8.15 7.44C10.1 4.49 13.13 3 16.58 3H23l-5.19 6.75h-5.26l3.32 2.12C13.85 14.18 11.3 15 8.44 15H6.09l-1.78 2.5H1.5ZM1 19.5h19L18.16 22H1z');
    quill.setAttribute('fill', 'currentColor');
    svg.appendChild(quill);
    button.appendChild(svg);
  }

  // X's floating controls are outside the feed. Probe the narrow strip where
  // they live, even when our own button covers a newly inserted control.
  // This works across locales without relying on X's generated class names.
  function findDockStack(D, wrap, width, height, previous) {
    const stack = [];
    const x = width - 44;
    const fixed = el => {
      for (let node = el; node && node !== D.body; node = node.parentElement) {
        if (D.defaultView.getComputedStyle(node).position === 'fixed') return true;
      }
      return false;
    };
    // On a docked stream the player has its own buttons. Skip the entire
    // player, including its header, and start with the row above it.
    const prior = previous[0]?.isConnected ? previous[0].getBoundingClientRect() : null;
    const known = prior?.width && prior.top > 0 && prior.bottom <= height;
    let player = null;
    for (const el of known ? [] : D.elementsFromPoint(x, height - 32)) {
      if (el === wrap || el === D.body || el === D.documentElement) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 160 || r.height < 90 || r.top < 8 || width - r.right > 56) continue;
      // Include the stream's title bar, but not the whole column of controls.
      if (player && player.top - r.top > 84) break;
      if (el.querySelector('video, [data-testid="videoPlayer"]') && fixed(el)) {
        player = r;
      }
    }
    const start = known ? prior.top + prior.height / 2 : (player?.top ?? height) - 32;
    let below = null;
    for (let y = start; y > 0 && y > start - 720; y -= 34) {
      let found = false;
      for (const el of D.elementsFromPoint(x, y)) {
        if (el === wrap || el === D.body || el === D.documentElement) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.width > 76 || Math.abs(r.width - r.height) > 5 ||
            width - r.right > 42 || r.right > width + 1) continue;
        if (el.closest('article, [data-testid="videoPlayer"], [data-testid="videoComponent"]')) continue;
        if (!el.matches('button, a, [role="button"], [role="link"]') && !el.querySelector('svg')) continue;
        if (!fixed(el)) continue;
        if (below && (Math.abs(below.right - r.right) > 5 || below.top - r.bottom > 26)) continue;
        stack.push(el);
        below = r;
        y = r.top;
        found = true;
        break;
      }
      if (stack.length && !found) break;
    }
    return { stack, player };
  }

  function followDock(D, wrap, dock) {
    const view = D.defaultView;
    if (!view || !D.elementsFromPoint) return;
    let stack = [];
    let player = null;
    let frame = 0;
    let until = 0;
    let last = '';
    let watched = null;
    let band = '';
    let observer;

    // A player can pop in without any transition or resize event. Watch just
    // the top button in a narrow horizontal band so a jump wakes us at once.
    function watchButton(button, rect, height) {
      if (typeof IntersectionObserver !== 'function') return;
      const margin = button
        ? (1 - Math.floor(rect.top)) + 'px 0px ' + (1 - Math.floor(height - rect.bottom)) + 'px 0px'
        : '';
      if (button === watched && margin === band) return;
      observer?.disconnect();
      watched = button;
      band = margin;
      if (!button) return;
      observer = new IntersectionObserver(([entry]) => {
        if (entry.target === watched && Math.abs(entry.boundingClientRect.top - rect.top) > 1) wake();
      }, { rootMargin: margin, threshold: 1 });
      observer.observe(button);
    }

    function place(discover) {
      if (D.hidden || !wrap.isConnected) return;
      const width = D.documentElement.clientWidth;
      const height = D.documentElement.clientHeight;
      if (!width || !height) return;
      if (discover) ({ stack, player } = findDockStack(D, wrap, width, height, stack));
      const button = stack[stack.length - 1];
      const top = button?.getBoundingClientRect() || player;
      if (discover) watchButton(button, top, height);
      const next = stack[stack.length - 2]?.getBoundingClientRect();
      if (!top?.width) {
        if (last) {
          dock.style.cssText = '';
          dock.removeAttribute('data-side');
          last = '';
        }
        return;
      }

      const size = top === player ? (width <= 480 ? 44 : 56) : top.width;
      const spacing = next ? next.top - top.bottom : 12;
      const gap = spacing >= 4 && spacing <= 26 ? spacing : 12;
      let edge = width - top.right;
      let base = height - top.top + gap;
      // A short window can run out of space above the stack. Only then
      // share the top row, keeping both controls clickable.
      if (height - base - size < 8 && top !== player) {
        edge = width - top.left + gap;
        base = height - top.bottom;
      }
      base = Math.max(8, Math.min(base, height - size - 8));
      const css = '--edge:' + edge + 'px;--base:' + base + 'px;--size:' + size + 'px';
      const side = height - base - size < 320;
      if (last === css + side) return;
      last = css + side;
      dock.style.cssText = css;
      dock.toggleAttribute('data-side', side);
    }

    // Follow the actual rendered position through X's player transitions.
    // Only read the known buttons during motion, then stop requesting frames.
    function track(now) {
      frame = 0;
      if (D.hidden || !wrap.isConnected) return;
      const done = now >= until || !stack[0]?.isConnected;
      if (done) sync();
      else {
        place(false);
        frame = requestAnimationFrame(track);
      }
    }
    function wake() {
      if (D.hidden || !wrap.isConnected) return;
      until = performance.now() + 600;
      if (!frame) {
        sync();
        if (stack.length) frame = requestAnimationFrame(track);
      }
    }
    function onMotion(event) {
      if (event.type === 'transitionrun' && !/^(transform|translate|bottom|top|height|margin-bottom)$/.test(event.propertyName)) return;
      if (event.target !== wrap && stack.some(button => event.target.contains(button))) wake();
    }
    D.addEventListener('transitionrun', onMotion, true);
    D.addEventListener('animationstart', onMotion, true);
    for (const type of ['playing', 'ended', 'emptied', 'fullscreenchange', 'visibilitychange']) {
      D.addEventListener(type, wake, true);
    }
    view.addEventListener('resize', wake);
    function sync() {
      // A transient layout or a restricted DOM must never interrupt capture.
      try {
        if (!frame) place(true);
      } catch (_) {}
    }
    sync();
    return sync;
  }

  function smoothStep(lo, hi, value) {
    const t = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
    return t * t * (3 - 2 * t);
  }

  // Trace one continuous silhouette from the fixed lower-right corner.
  // The leading edge swells, briefly pulls a neck behind it, then settles
  // into the same round rectangle the panel uses at rest.
  function liquidOutline(progress, size, width, height, radius, clearance) {
    const reach = smoothStep(0, .62, progress);
    const stretch = smoothStep(.02, .28, progress) * (1 - smoothStep(.28, .59, progress));
    const settle = smoothStep(.48, .65, progress) * (1 - smoothStep(.65, 1, progress));
    const w = size + (width - size) * reach + Math.min(clearance, 8) * settle;
    const h = size + (height - size) * smoothStep(.12, .68, progress) + 5 * stretch + 2 * settle;
    const r = Math.min(h / 2 - 1, radius + (20 - radius) * reach + 12 * stretch) - .5;
    const left = .5, right = w - .5, bottom = .5, top = h - .5;
    const a = left + r, b = right - r;
    const neck = a + (b - a) * (.5 - .13 * stretch);
    const depth = Math.min(21, h * .32) * stretch;
    const low = bottom + depth, high = top - depth;
    // Horizontal tangents at the waist keep the two lobes joined smoothly.
    return [
      'M', a, bottom,
      'C', a + (neck - a) * .54, bottom, neck - (neck - a) * .44, low, neck, low,
      'C', neck + (b - neck) * .37, low, b - (b - neck) * .56, bottom, b, bottom,
      'A', r, r, 0, 0, 1, right, bottom + r,
      'V', top - r, 'A', r, r, 0, 0, 1, b, top,
      'C', b - (b - neck) * .56, top, neck + (b - neck) * .37, high, neck, high,
      'C', neck - (neck - a) * .44, high, a + (neck - a) * .54, top, a, top,
      'A', r, r, 0, 0, 1, left, top - r,
      'V', bottom + r, 'A', r, r, 0, 0, 1, a, bottom, 'Z',
    ].join(' ');
  }

  function liquidMenu(D, dock, pill, panel, dot, stateDot, onClosed) {
    const ns = 'http://www.w3.org/2000/svg';
    const surface = D.createElementNS(ns, 'svg');
    surface.setAttribute('class', 'liquid');
    surface.setAttribute('aria-hidden', 'true');
    const path = D.createElementNS(ns, 'path');
    path.setAttribute('transform', 'scale(-1 -1)');
    surface.appendChild(path);
    dock.appendChild(surface);

    let frame = 0;
    let progress = 0;
    let opening = false;
    let last = 0;
    let geometry;
    let startX, startY, endX, endY;
    function measure() {
      const size = pill.offsetWidth;
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const radius = parseFloat(D.defaultView.getComputedStyle(pill).borderRadius);
      const box = panel.getBoundingClientRect();
      geometry = [size, width, height, radius, Math.max(0, box.left - 4)];
      // Measure the two status positions relative to the same bottom-right
      // corner. No layout reads are needed while drawing the moving dot.
      const dest = stateDot.getBoundingClientRect();
      startX = pill.clientLeft + dot.offsetLeft + dot.offsetWidth / 2 - size;
      startY = pill.clientTop + dot.offsetTop + dot.offsetHeight / 2 - size;
      endX = dest.left + dest.width / 2 - box.right;
      endY = dest.top + dest.height / 2 - box.bottom;
    }
    function finish() {
      frame = 0;
      progress = opening ? 1 : 0;
      dock.removeAttribute('data-flow');
      pill.style.cssText = '';
      panel.style.opacity = panel.style.transform = '';
      dot.style.opacity = dot.style.transform = '';
      if (!opening) {
        panel.hidden = true;
        onClosed();
      }
    }
    function draw(now) {
      const delta = Math.max(0, now - last);
      last = now;
      // Reversing uses the current outline, even on a second click mid-lift.
      progress += delta * (opening ? 1 / 410 : -1 / 275);
      if (opening ? progress >= 1 : progress <= 0) return finish();
      path.setAttribute('d', liquidOutline(progress, ...geometry));
      const lift = smoothStep(0, .65, progress);
      pill.style.cssText = '--lifted:' + lift + ';--pull:' + Math.sin(Math.PI * lift);
      const reveal = smoothStep(.50, .78, progress);
      panel.style.opacity = String(reveal);
      panel.style.transform = 'translateX(' + (1 - reveal) * 10 + 'px)';
      // Skim under the quill, then flow through the neck before the text
      // arrives. A scrolled-out header has no visible landing point.
      const travel = smoothStep(.17, .64, progress);
      const dx = (endX - startX) * travel;
      const dy = (-28 - startY) * smoothStep(.24, .40, progress)
        + (endY + 28) * smoothStep(.38, .65, progress);
      const scale = 1 - .25 * travel;
      const pull = .52 * Math.sin(Math.PI * travel);
      dot.style.opacity = endY < -geometry[2] + 4 ? String(1 - travel) : '1';
      dot.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' +
        (scale + pull) + ',' + (scale - pull * .32) + ')';
      frame = requestAnimationFrame(draw);
    }
    return {
      set(open) {
        opening = open;
        if (frame) cancelAnimationFrame(frame);
        panel.inert = !open;
        if (typeof requestAnimationFrame !== 'function' || !pill.offsetWidth ||
            D.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          finish();
          return;
        }
        dock.setAttribute('data-flow', '');
        measure();
        last = performance.now();
        draw(last);
      },
      resize() {
        if (frame) measure();
      },
    };
  }

  function ensureUi() {
    if (ui && ui.pill.isConnected) return true;
    const parent = host();
    if (!parent) return false;
    const D = pageDoc();

    try {
      const wrap = D.createElement('div');
      wrap.id = CFG.uiAnchorId;
      wrap.style.cssText = 'all:initial;position:fixed;z-index:2147483647;';
      const shadow = wrap.attachShadow(toPageObj({ mode: 'open' }));
      const style = append(shadow, 'style');
      style.textContent = `
        :host { all: initial; }
        * { box-sizing: border-box; }
        [hidden] { display: none !important; }
        .dock {
          --edge: 20px;
          --base: 12px;
          --size: 56px;
          --surface: #000;
          --border: #2f3336;
          --ink: #e7e9ea;
          --muted: #969fa6;
          --hover: #16181c;
          --accent: #1d9bf0;
          --ease: cubic-bezier(.2, .7, .2, 1);
          --shadow: 0 0 12px rgb(128 128 128 / 30%);
          --room: max(var(--size), 100dvh - var(--base) - 8px);
          --lift: min(0px, (var(--size) - min(72px, var(--room))) / 2);
          position: fixed;
          right: var(--edge);
          bottom: var(--base);
          color: var(--ink);
          font: 400 13px/20px TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          font-variant-numeric: tabular-nums;
          color-scheme: dark;
          direction: ltr;
          text-align: left;
        }
        .dock.dim {
          --surface: #15202b;
          --border: #38444d;
          --ink: #fff;
          --muted: #a5b4c0;
          --hover: #1e2d3b;
        }
        .dock.light {
          --surface: #fff;
          --border: #cfd9de;
          --ink: #0f1419;
          --muted: #536471;
          --hover: #eff3f4;
          color-scheme: light;
        }
        button, input {
          margin: 0;
          padding: 0;
          border: 0;
          background: none;
          color: inherit;
          font: inherit;
        }
        button {
          cursor: pointer;
          font-weight: 500;
          transition: color 120ms var(--ease), background-color 120ms var(--ease), border-color 120ms var(--ease);
        }
        button:focus-visible, input:focus-visible {
          outline: 2px solid var(--accent);
          outline-offset: 2px;
        }
        button:disabled { opacity: .55; cursor: default; }
        .pill {
          --mark: 28px;
          --large: 34px;
          --growth: .2143;
          position: relative;
          z-index: 2;
          display: grid;
          place-items: center;
          width: var(--size);
          height: var(--size);
          border-radius: 16px;
          border: 1px solid var(--border);
          background: var(--surface);
          box-shadow: var(--shadow);
          transition: none;
        }
        .pill:hover { background: var(--hover); }
        .pill svg {
          display: block;
          width: var(--mark);
          height: var(--mark);
        }
        .pill[aria-expanded="true"] svg {
          width: var(--large);
          height: var(--large);
          transform: translate(-4px, var(--lift));
        }
        .dock[data-flow] .pill svg {
          width: var(--mark);
          height: var(--mark);
          transform: translate(calc(-4px * var(--lifted)), calc(var(--lift) * var(--lifted)))
            rotate(calc(-7deg * var(--pull)))
            scale(calc(1 + var(--growth) * var(--lifted) + .08 * var(--pull)));
        }
        .pill[aria-expanded="true"], .dock[data-flow] .pill, .dock[data-flow] .panel {
          background: transparent;
          border-color: transparent;
          box-shadow: none;
        }
        .liquid {
          display: none;
          position: absolute;
          left: 100%;
          top: 100%;
          width: 1px;
          height: 1px;
          overflow: visible;
          pointer-events: none;
        }
        .liquid path {
          fill: var(--surface);
          stroke: var(--border);
          filter: drop-shadow(0 0 6px rgb(128 128 128 / 30%));
        }
        .dock[data-flow] .liquid { display: block; }
        .dot {
          display: inline-block;
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: var(--muted);
          flex: none;
        }
        .pill .dot {
          position: absolute;
          bottom: 5px;
          right: 5px;
          box-shadow: 0 0 0 2px var(--surface);
        }
        .pill[aria-expanded="true"] .dot, .dock[data-flow] .state .dot { opacity: 0; }
        .dot.ok { background: #00c587; }
        .dot.warn { background: #ffbf47; }
        .dot.unpaired { background: var(--surface); border: 2px solid #ffbf47; }
        .dot.bad { background: #ff637b; }
        .tooltip {
          position: absolute;
          right: calc(100% + 8px);
          top: 50%;
          transform: translateY(-50%);
          width: max-content;
          max-width: calc(100vw - var(--edge) - var(--size) - 20px);
          padding: 6px 12px;
          border-radius: 8px;
          background: #242c33;
          color: #eff3f4;
          pointer-events: none;
          visibility: hidden;
          opacity: 0;
          transition: opacity 120ms var(--ease);
        }
        .dock:not([data-flow]) .pill[aria-expanded="false"]:is(:hover, :focus-visible) + .tooltip {
          visibility: visible;
          opacity: 1;
          transition-delay: 240ms;
        }
        .panel {
          position: absolute;
          z-index: 1;
          right: 0;
          bottom: 0;
          width: min(280px, 100vw - var(--edge) - 8px);
          min-height: min(72px, var(--room));
          max-height: var(--room);
          overflow: auto;
          overscroll-behavior: contain;
          overflow-wrap: anywhere;
          scrollbar-width: thin;
          padding: 10px calc(var(--size) + 8px) 12px 16px;
          border-radius: 20px;
          background: var(--surface);
          border: 1px solid var(--border);
          box-shadow: var(--shadow);
        }
        .header, .state, .row {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .header { min-height: 28px; }
        .brand { font-size: 15px; font-weight: 700; flex: none; }
        .state { gap: 6px; color: var(--muted); line-height: 16px; }
        .state .dot { width: 6px; height: 6px; }
        p { margin: 0; color: var(--muted); line-height: 18px; }
        p:empty, .pairing:empty { display: none; }
        .note { margin-top: 2px; }
        .update, .pairing { margin-top: 8px; }
        .update { color: var(--ink); }
        .pairing p { margin-top: 4px; }
        .primary, input {
          height: 36px;
          min-width: 0;
          padding: 0 12px;
          border-radius: 8px;
        }
        .primary { background: var(--ink); color: var(--surface); font-weight: 600; }
        .primary:hover { opacity: .88; }
        .connect { width: 100%; }
        .row { margin-top: 8px; }
        input { flex: 1; border: 1px solid var(--border); background: var(--surface); }
        input::placeholder { color: var(--muted); }
        .row button { color: var(--ink); background: var(--hover); }
        .err { color: #ff8292; }
        .light .err { color: #b81932; }
        .more {
          display: grid;
          place-items: center;
          flex: none;
          width: 28px;
          height: 28px;
          margin: 0 -5px 0 auto;
          color: var(--muted);
          border-radius: 50%;
        }
        .more::before {
          content: "";
          width: 3px;
          height: 3px;
          border-radius: 50%;
          background: currentColor;
          box-shadow: -6px 0, 6px 0;
        }
        .more:hover, .more[aria-expanded="true"] {
          color: var(--accent);
          background: rgb(29 155 240 / 10%);
        }
        .options { border-top: 1px solid var(--border); margin: 10px -4px -6px -10px; padding-top: 4px; }
        .options button {
          display: block;
          width: 100%;
          padding: 7px 10px;
          border-radius: 10px;
          text-align: left;
          font-weight: 600;
        }
        .options button:hover { background: var(--hover); }
        .unpair { color: #f4212e; }
        @media (max-width: 480px) {
          .dock { --edge: 16px; --base: 72px; --size: 44px; }
          .pill { border-radius: 12px; --mark: 24px; --large: 30px; --growth: .25; }
          .pill .dot { right: 3px; bottom: 3px; }
        }
        @media (prefers-reduced-motion: reduce) {
          button, .tooltip, .pill svg { transition: none; }
        }
      `;

      const dock = append(shadow, 'div', 'dock');
      // X's display choice can differ from the operating system theme.
      function matchSurface() {
        const color = D.defaultView?.getComputedStyle(parent).backgroundColor;
        if (color === 'rgb(255, 255, 255)') dock.className = 'dock light';
        else if (color === 'rgb(21, 32, 43)') dock.className = 'dock dim';
        else dock.className = 'dock';
      }
      matchSurface();
      if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', matchSurface);
      const pill = append(dock, 'button', 'pill');
      pill.setAttribute('aria-controls', 'capture-panel');
      pill.setAttribute('aria-expanded', 'false');
      appendMark(pill);
      const dot = append(pill, 'span', 'dot');
      const tooltip = append(dock, 'span', 'tooltip');
      tooltip.setAttribute('aria-hidden', 'true');
      const panel = append(dock, 'section', 'panel');
      panel.id = 'capture-panel';
      panel.setAttribute('aria-label', 'xitter-dl capture');
      panel.hidden = true;

      const header = append(panel, 'div', 'header');
      append(header, 'span', 'brand', 'xitter-dl');
      const state = append(header, 'span', 'state');
      state.setAttribute('role', 'status');
      const stateDot = append(state, 'span', 'dot');
      const label = append(state, 'span');
      const more = append(header, 'button', 'more');
      more.setAttribute('aria-label', 'More options');
      more.setAttribute('aria-expanded', 'false');
      more.setAttribute('aria-controls', 'capture-options');
      const note = append(panel, 'p', 'note');
      note.setAttribute('aria-live', 'polite');
      const update = append(panel, 'p', 'update');
      const pairing = append(panel, 'div', 'pairing');
      const options = append(panel, 'div', 'options');
      options.id = 'capture-options';
      options.hidden = true;
      const copy = append(options, 'button', 'copy', 'Copy diagnostics');
      const unpair = append(options, 'button', 'unpair', 'Unpair browser');
      const motion = liquidMenu(D, dock, pill, panel, dot, stateDot, () => setOptions(false));
      ui = {
        pill, dot, tooltip, panel, stateDot, label, note, update, pairing,
        unpair, motion, paired: null,
      };

      function setOptions(open) {
        options.hidden = !open;
        more.setAttribute('aria-expanded', String(open));
        copy.textContent = 'Copy diagnostics';
        motion.resize();
      }
      let refreshTimer;
      function dismissOutside(event) {
        if (event.target !== wrap) setOpen(false);
      }
      function setOpen(open) {
        pill.setAttribute('aria-expanded', String(open));
        if (open) {
          panel.hidden = false;
          panel.inert = false;
          matchSurface();
          render();
          D.addEventListener('pointerdown', dismissOutside, true);
          refreshTimer = setInterval(render, 15000);
          if (routeIsActive() && hooked && store.get('secret', null)) void checkBridgeStatus();
        } else {
          D.removeEventListener('pointerdown', dismissOutside, true);
          clearInterval(refreshTimer);
        }
        motion.set(open);
      }
      pill.addEventListener('click', () => setOpen(pill.getAttribute('aria-expanded') !== 'true'));
      shadow.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape' || pill.getAttribute('aria-expanded') !== 'true') return;
        event.preventDefault();
        event.stopPropagation();
        if (!options.hidden) {
          setOptions(false);
          more.focus();
        } else {
          setOpen(false);
          pill.focus();
        }
      });
      more.addEventListener('click', () => setOptions(options.hidden));
      copy.addEventListener('click', async () => {
        // Explicitly requested, local clipboard only. No post IDs, paths,
        // network operation names, URLs or credentials.
        const report = [
          'xitter-dl ' + CFG.scriptVersion,
          captureStatus().label,
          'Capture: ' + (hooked ? 'on' : 'off'),
          'Pending bookmarks: ' + queue.bookmarkCount(),
          'Pending previews: ' + queue.pendingMedia.size,
        ].join('\n');
        try {
          await navigator.clipboard.writeText(report);
          copy.textContent = 'Copied';
        } catch (_) {
          copy.textContent = 'Clipboard unavailable';
        }
      });
      unpair.addEventListener('click', () => {
        setOptions(false);
        forgetPairing();
        setStatus('needs-pairing');
      });
      parent.appendChild(wrap);
      ui.syncDock = followDock(D, wrap, dock);
      return true;
    } catch (e) {
      loudly('could not build the pill', e);
      return false;
    }
  }

  function buildPairingForm(parent) {
    const connect = append(parent, 'button', 'primary connect', 'Connect to xitter-dl');
    const row = append(parent, 'div', 'row');
    const input = append(row, 'input');
    input.placeholder = 'ABCD-2345';
    input.setAttribute('aria-label', 'Pairing code');
    input.maxLength = 12;
    input.autocomplete = 'off';
    input.spellcheck = false;
    const pair = append(row, 'button', 'primary', 'Pair');
    const msg = append(parent, 'p');
    msg.setAttribute('role', 'status');

    connect.addEventListener('click', async () => {
      connect.disabled = true;
      msg.className = '';
      msg.textContent = 'Looking for xitter-dl…';
      try {
        await requestOneClickPair((text) => {
          msg.textContent = text;
        });
      } catch (e) {
        msg.className = 'err';
        msg.textContent = e.message || String(e);
      } finally {
        connect.disabled = false;
      }
    });

    async function submit() {
      if (pair.disabled) return;
      if (oneClickCancel) {
        oneClickCancel();
        oneClickCancel = null;
      }
      pair.disabled = true;
      connect.disabled = true;
      msg.className = '';
      msg.textContent = 'Checking…';
      try {
        await redeem(input.value);
      } catch (e) {
        msg.className = 'err';
        msg.textContent = e.message || String(e);
      } finally {
        pair.disabled = false;
        connect.disabled = false;
      }
    }
    pair.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      // Pairing codes look like hostnames. Keep Enter inside the userscript.
      event.preventDefault();
      event.stopPropagation();
      submit();
    });
    input.focus();
  }

  function bookmarkText(n) {
    return n.toLocaleString() + (n === 1 ? ' bookmark' : ' bookmarks');
  }

  function savedAgo(timestamp) {
    const minutes = Math.floor((Date.now() - timestamp) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    if (minutes < 1440) return Math.floor(minutes / 60) + 'h ago';
    return Math.floor(minutes / 1440) + 'd ago';
  }

  function statusNote(status) {
    const offline = statusKind === 'app-not-running' && status.tone === 'warn';
    if (offline || status.tone === 'ok') {
      const pending = queue.bookmarkCount();
      if (pending) return bookmarkText(pending) + ' waiting to sync';
      if (offline && queue.pendingMedia.size) {
        const n = queue.pendingMedia.size;
        return n.toLocaleString() + (n === 1 ? ' preview' : ' previews') + ' waiting to sync';
      }
    }
    if (status.tone !== 'ok') return status.note || '';
    if (routeKind() === 'bookmarks' && importedBookmarks) {
      return bookmarkText(importedBookmarks) + ' imported this session';
    }
    const last = store.get('lastBookmarkSavedAt', null);
    return last ? 'Last bookmark saved ' + savedAgo(last) : 'Ready for new bookmarks';
  }

  function render() {
    if (!ensureUi()) return false;
    try {
      const status = captureStatus();
      const outdated = versionIsOlder(CFG.scriptVersion, appScriptVersion);
      const summary = ['xitter-dl', status.label];
      if (outdated) summary.push('Update available');
      const description = summary.join(' · ');
      ui.dot.className = 'dot ' + (status.tone || '');
      ui.pill.setAttribute('aria-label', description);
      ui.tooltip.textContent = description;
      if (ui.panel.hidden) return true;

      ui.stateDot.className = ui.dot.className;
      if (ui.label.textContent !== status.label) ui.label.textContent = status.label;
      const note = statusNote(status);
      if (ui.note.textContent !== note) ui.note.textContent = note;
      ui.update.textContent = outdated
        ? 'Userscript ' + appScriptVersion + ' is available. Choose Update userscript in xitter-dl.'
        : '';
      // Preserve the pairing input and options while status changes.
      const paired = !!store.get('secret', null);
      if (ui.paired !== paired) {
        if (paired && ui.paired === false) ui.pill.focus();
        ui.paired = paired;
        ui.unpair.hidden = !paired;
        ui.pairing.textContent = '';
        if (!paired) buildPairingForm(ui.pairing);
      }
      ui.motion.resize();
    } catch (e) {
      loudly('could not refresh the capture menu', e);
    }
    return true;
  }

  // ── start ──────────────────────────────────────────────────────────────────

  /**
   * Tampermonkey's own menu — reachable from the toolbar icon, so it still
   * works when the page is too broken to show the pill. That is the whole
   * point: the hooks are the one thing here that can take x.com down, and
   * turning them off must not require editing a file and finding a way back.
   */
  function menus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    const label = (on) => (on ? 'ON — click to turn OFF' : 'OFF — click to turn ON');
    try {
      GM_registerMenuCommand(
        'xitter-dl network hooks: ' + label(store.get('hookNetwork', CFG.hookNetwork)) + ' (reload after)',
        function () {
          store.set('hookNetwork', !store.get('hookNetwork', CFG.hookNetwork));
          try {
            alert('xitter-dl: reload the page for this to take effect.');
          } catch (_) {}
        }
      );
      GM_registerMenuCommand(
        'xitter-dl debug logging: ' + label(!!store.get('debug', false)) + ' (reload after)',
        function () {
          store.set('debug', !store.get('debug', false));
          try {
            alert('xitter-dl: reload the page for this to take effect.');
          } catch (_) {}
        }
      );
      // The one switch that stops this script requesting anything from X's
      // CDN. Hooks off is not the same thing: capture would still work.
      GM_registerMenuCommand(
        'xitter-dl thumbnails: ' + label(mediaWorks()) + ' (reload after)',
        function () {
          store.set('mediaEnabled', !mediaWorks());
          try {
            alert('xitter-dl: reload the page for this to take effect.');
          } catch (_) {}
        }
      );
    } catch (_) {}
  }

  let started = false;
  let canHook = false;

  /**
   * One-time, per-document setup. Runs on the first active route.
   *
   * Leaving the route and coming back does not re-run this, because the
   * interval set up here is per-document, not per-route; re-running would stack
   * a second flush timer on every visit. Arming and disarming the hooks is
   * per-route, and lives in `armCapture`/`disarmCapture` below.
   */
  function startCapture() {
    if (started) return;
    started = true;

    // Debug logging is a stored preference so it can be flipped from the
    // Tampermonkey menu, including when the page will not load.
    log.on = !!store.get('debug', false);

    try {
      // Whether hooking is safe is decided at runtime, not from CFG.
      //
      // On Firefox the hooks are only safe when `exportFunction` exists to
      // carry them across compartments. Without it, patching `fetch` stops
      // x.com loading entirely — every request the page makes goes through the
      // wrapper. Refusing to hook is strictly better than taking the site down,
      // so the check is a gate, not a warning.
      //
      // The other half of the decision — the stored on/off flag that lets the
      // Tampermonkey menu turn the hooks off without editing this file, which
      // matters precisely when the page is too broken to reach the pill — is
      // applied per route in `armCapture`, because it has to be re-read every
      // time the route comes back.
      const isFirefox = /firefox|fxios/i.test(W.navigator && W.navigator.userAgent);
      const canExport = typeof exportFunction === 'function';
      canHook = ! (isFirefox && ! canExport);

      if (!canHook) {
        loudly(
          'not hooking fetch',
          'Firefox without `exportFunction`: assigning a sandbox function to ' +
            'window.fetch is what stops x.com loading. Capture is off; the page is fine.'
        );
      }

      // A pairing code is short-lived; if the user pairs while we are idle this
      // catches it on the next tick.
      setInterval(() => {
        if (queue.size() > 0) flush();
      }, 20000);

      // Re-verify live connection with the desktop app so launch state and
      // version updates surface immediately without waiting for a scroll batch.
      setInterval(() => {
        if (routeIsActive() && store.get('secret', null)) void checkBridgeStatus();
      }, 60000);
      try {
        const D = pageDoc();
        D.addEventListener('visibilitychange', () => {
          if (
            D.visibilityState === 'visible' &&
            routeIsActive() &&
            store.get('secret', null)
          ) {
            void checkBridgeStatus();
          }
        });
      } catch (_) {}
    } catch (e) {
      loudly('boot failed', e);
    }
  }

  /**
   * Arm capture for the route we are on now, and say so on the pill.
   *
   * Runs on *every* activation, not only the first, because `disarmCapture`
   * takes the hooks back out when the route is left. Arming once meant that
   * navigating away from the bookmarks timeline and back left the hooks removed
   * for the rest of the document's life: capture stopped at the first
   * navigation and never resumed, which from the outside looks exactly like X
   * having nothing new to send.
   */
  function armCapture() {
    try {
      const wanted = store.get('hookNetwork', CFG.hookNetwork);

      if (!canHook) {
        // The reason capture is off matters more than the pairing state, so
        // this case sets the error rather than falling through to it.
        setStatus('error');
      } else if (wanted) {
        installHooks();
        const hasSecret = !!store.get('secret', null);
        setStatus(hasSecret ? 'checking' : 'needs-pairing');
        if (hasSecret) void checkBridgeStatus();
      } else {
        log.info('hooks off by choice');
        setStatus('hooks-off');
      }

      // Anything left over from a previous session goes now, if the app is up.
      if (queue.size() > 0) scheduleFlush();
    } catch (e) {
      loudly('arm failed', e);
    }
  }

  function disarmCapture() {
    removeHooks();
    setStatus('idle');
  }

  /**
   * Put the pill on the page, once there is a page to put it on.
   *
   * `@run-at document-start` means `<body>` does not exist yet, which is
   * normal and temporary. What is not normal is how the previous version
   * waited: a `MutationObserver` over the whole document subtree with
   * `subtree: true`, disconnected only once the pill had been built. A pill
   * that could not be built therefore left a subtree observer running on x.com
   * for the life of the tab, firing on every DOM change the site makes — which
   * is what "the page will not load" looked like from the outside.
   *
   * So: bounded, and it always stops. No observer at all, because the only
   * question is whether `<body>` exists yet and a short poll answers it.
   */
  function attachUi() {
    if (render()) return;

    let tries = 0;
    const timer = setInterval(function () {
      tries += 1;
      if (render()) {
        clearInterval(timer);
      } else if (tries >= 40) {
        clearInterval(timer);
        // Announced, because giving up quietly is what made a missing pill
        // look like a missing script.
        loudly('gave up waiting for <body>; no pill was built');
      }
    }, 250);

    const D = pageDoc();
    const onReady = function () {
      try {
        D.removeEventListener('DOMContentLoaded', onReady);
      } catch (_) {}
      if (render()) clearInterval(timer);
    };

    // No options dictionary here, deliberately. Firefox reads `capture` off it
    // in the *page's* compartment, and a dictionary built in this one is
    // refused: `Permission denied to access property "capture"`. That threw out
    // of `boot`, which is how a missing `<body>` turned into a boot failure.
    try {
      D.addEventListener('DOMContentLoaded', onReady);
    } catch (_) {}
  }

  function installProbeInfo() {
    let loc = null;
    try {
      loc = W.location;
    } catch (_) {}
    if (!loc || typeof loc.pathname !== 'string') {
      try {
        loc = typeof location !== 'undefined' ? location : null;
      } catch (_) {
        loc = null;
      }
    }
    if (!loc) return null;
    try {
      if (loc.protocol !== 'http:' || loc.hostname !== '127.0.0.1') return null;
      const port = Number(loc.port);
      if (!Number.isInteger(port) || port <= 0) return null;
      const m = String(loc.pathname || '').match(/^\/install\/([^/]+)(?:\/probe)?$/);
      if (!m) return null;
      return { port: port, token: m[1] };
    } catch (_) {
      return null;
    }
  }

  function acknowledgeInstall(port, token) {
    try {
      gmRequest({
        method: 'POST',
        url: 'http://127.0.0.1:' + port + '/install/' + encodeURIComponent(token) + '/ack',
        data: JSON.stringify({ version: CFG.scriptVersion }),
        headers: { 'Content-Type': 'application/json' },
        timeout: 3000,
      }).catch(function () {});
    } catch (_) {}
    try {
      const secret = store.get('secret', null);
      if (secret) {
        gmRequest({
          method: 'GET',
          url: 'http://127.0.0.1:' + port + '/v1/status',
          headers: {
            Authorization: 'Bearer ' + secret,
            'X-Xdl-Version': CFG.scriptVersion,
          },
          timeout: 3000,
        }).catch(function () {});
      }
    } catch (_) {}
  }

  function boot() {
    const probe = installProbeInfo();
    if (probe) {
      acknowledgeInstall(probe.port, probe.token);
      return;
    }

    // Registered on every route on purpose. This is the control you reach for
    // when a page will not load, so it must not depend on one having loaded.
    menus();

    // The pill is attached on every route too, and for the same reason. It is
    // where capture status and pairing state are visible, and a pill that only
    // exists on one route cannot tell you why it is missing on another.
    //
    // Gating it was the regression. This call used to sit behind the route
    // check, which widened that check's blast radius from "the hooks" to "the
    // entire script": one answer of `no`, for any reason, and there was no pill,
    // no capture and nothing in the console — the exact symptom of a script that
    // was never installed. It builds one shadow-DOM node and nothing else, and
    // the document-wide observer that once made attaching it dangerous is gone.
    attachUi();

    // Capture itself still waits for a route this script actually works on, and
    // is re-armed every time that route comes back.
    watchRoute(
      () => {
        startCapture();
        armCapture();
      },
      disarmCapture
    );
  }

  boot();
})();
