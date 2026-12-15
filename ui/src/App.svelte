<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import {
    UNFILED_FILTER,
    type LibraryStats,
    type LightboxItem,
    type PostView,
    type SearchHit,
    type SearchSort,
    type SortOrder,
    type Tweet as TweetModel,
  } from './lib/types';
  import Tweet from './lib/Tweet.svelte';
  import Icon from './lib/Icon.svelte';
  import Snippet from './lib/Snippet.svelte';
  import RailSection from './lib/RailSection.svelte';
  import Pairing from './lib/Pairing.svelte';
  import Categories from './lib/Categories.svelte';
  import Settings from './lib/Settings.svelte';
  import CategoryTabs from './lib/CategoryTabs.svelte';
  import TagModal from './lib/TagModal.svelte';
  import ArticleModal from './lib/ArticleModal.svelte';
  import Lightbox from './lib/Lightbox.svelte';
  import DragTweet from './lib/DragTweet.svelte';
  import * as api from './lib/api';
  import {
    activePostDrag,
    beginPostDrag,
    cancelPostDrag,
    endPostDrag,
    movePostDrag,
    pulseDropCategory,
    updateDragModifier,
  } from './lib/postDrag.svelte';
  import {
    applyTheme,
    loadThemeChoice,
    saveThemeChoice,
    THEME_CHOICES,
    type ThemeChoice,
  } from './lib/theme';
  import { formatCount } from './lib/format';

  let posts = $state<PostView[]>([]);
  let hits = $state<SearchHit[] | null>(null);
  let query = $state('');
  let libraryStats = $state<LibraryStats | null>(null);
  let themeChoice = $state<ThemeChoice>(loadThemeChoice());
  let error = $state<string | null>(null);
  let loading = $state(true);
  /**
   * Rows per request.
   *
   * The whole library is 1,352 posts and growing; six hundred of them in one
   * IPC reply means the first paint waits on every avatar, preview and text
   * clamp before anything appears. Sixty is roughly one screen and a bit, so
   * the tab switches immediately and the rest arrives while you read.
   */
  const PAGE = 60;
  let complete = $state(false);
  let loadingMore = $state(false);
  let sentinel = $state<HTMLElement | null>(null);
  /**
   * The folder the feed is showing, or null for the whole library. The filter
   * runs in SQL rather than over the loaded list, so opening a folder is one
   * query, not a client-side pass over five hundred rows.
   */
  let activeCategory = $state<string | null>(null);
  let activeLabel = $state<string | null>(null);
  let sortOrder = $state<SortOrder>('bookmarkOrder');
  let searchSort = $state<SearchSort>('relevance');
  let searchAllFolders = $state(false);
  let toast = $state<{ text: string; undo?: () => Promise<void> } | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped when the classifier settings change, so the panel re-reads them. */
  let inferenceRevision = $state(0);
  /** Bumped by the rail panel after a folder edit, so the strip re-reads. */
  let categoriesRevision = $state(0);
  /** The strip's `+` opens the rail panel's form rather than a second one. */
  let addFolderSignal = $state(0);

  // Paste-to-import. The quickest route to "one tweet in the library" and it
  // needs no file dialog, no clipboard and no browser involvement.
  let showSettings = $state(false);
  let showImport = $state(false);
  let importText = $state('');
  let importBusy = $state(false);
  let importNote = $state<string | null>(null);

  // Any control outside the rail can ask the connection panel to open its code;
  // bumping this counter is the whole protocol.
  let connectSignal = $state(0);

  /**
   * The post the ctrl-click tagger is open for.
   *
   * Ctrl (or Cmd) plus a click on a row is the shortcut because it is the one
   * modifier a reader does not already use inside the app: a plain click is
   * inert here, and a click on a link or a button must keep doing its own job.
   */
  let tagging = $state<PostView | null>(null);
  let removeDialog: HTMLDialogElement;
  let removeTarget = $state<PostView | null>(null);
  let removeBusy = $state(false);
  let removeError = $state('');
  let bookmarkRevision = $state(0);
  let readingArticle = $state<{ post: PostView; target: TweetModel; isQuoted: boolean } | null>(
    null,
  );
  let lightbox = $state<{ items: LightboxItem[]; index: number } | null>(null);

  // The window-spanning scroller, so the "Bookmarks" rail item can double as
  // scroll-to-top the way X's own nav items do.
  let scroller = $state<HTMLElement | null>(null);

  const list = $derived(hits ? hits.map((h) => h.post) : posts);
  const snippetFor = $derived((id: string) => hits?.find((h) => h.post.id === id)?.snippet ?? null);
  const dragActive = $derived(activePostDrag());
  const quotePair = $derived(query.trim().match(/^(?:"([^"]+)"|“([^“”]+)”)$/s));
  const quotedPhrase = $derived((quotePair?.[1] ?? quotePair?.[2])?.trim() || null);

  // ── theme ────────────────────────────────────────────────────────────────
  $effect(() => {
    applyTheme(themeChoice);
    saveThemeChoice(themeChoice);
  });

  // Follow the OS live while "system" is selected, rather than only on boot.
  $effect(() => {
    if (themeChoice !== 'system' || typeof matchMedia !== 'function') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  });

  // ── data ─────────────────────────────────────────────────────────────────
  let feedGen = 0;
  let searchGen = 0;

  interface FolderSnapshot {
    scrollTop: number;
    posts: PostView[];
    complete: boolean;
    sortOrder: SortOrder;
  }
  const folderCache = new Map<string, FolderSnapshot>();
  const cacheKey = (cat: string | null) => cat ?? '__all__';
  let pendingScrollTop: number | null = null;
  let lastSortOrder: SortOrder = 'bookmarkOrder';

  /** Open a folder, saving & restoring each folder's loaded list and scroll position. */
  function pickCategory(id: string | null, label: string | null) {
    if (id !== activeCategory) {
      if (!query.trim() && scroller) {
        folderCache.set(cacheKey(activeCategory), {
          scrollTop: scroller.scrollTop,
          posts,
          complete,
          sortOrder,
        });
      }
      const saved = folderCache.get(cacheKey(id));
      if (saved && saved.sortOrder === sortOrder) {
        posts = saved.posts;
        complete = saved.complete;
        loading = false;
        pendingScrollTop = saved.scrollTop;
      } else {
        posts = [];
        complete = false;
        pendingScrollTop = 0;
      }
      searchAllFolders = false;
    }
    activeCategory = id;
    activeLabel = label;
    if (query) query = '';
    hits = null;
  }

  async function refresh(reset = false) {
    const gen = ++feedGen;
    const cat = activeCategory;
    const sort = sortOrder;
    // Only a window with nothing on screen gets the skeleton. A live capture
    // arrives while you are reading, and swapping the feed for placeholder
    // tiles on every batch reads as the app going black and redrawing.
    if (reset || list.length === 0) loading = true;
    error = null;
    try {
      if (api.isTauri()) {
        // Keep whatever has been scrolled into view: a capture arriving must
        // not collapse a 240-row feed back to the first 60 under the reader.
        const want = reset ? PAGE : Math.max(PAGE, posts.length);
        const [nextPosts, nextStats] = await Promise.all([
          api.listBookmarks(want, 0, cat, sort),
          api.stats(),
        ]);
        if (gen !== feedGen) return;
        posts = nextPosts;
        complete = nextPosts.length < want;
        libraryStats = nextStats;
        if (readingArticle) {
          const updated = nextPosts.find((p) => p.id === readingArticle!.post.id);
          if (updated) {
            const target = readingArticle.isQuoted && updated.quoted ? updated.quoted : updated;
            readingArticle = { post: updated, target, isQuoted: readingArticle.isQuoted };
          }
        }
      } else {
        error =
          'Not running inside the app shell. Start it with `pnpm tauri dev` — ' +
          'the frontend has no built-in mock data on purpose, so that the ' +
          'Rust model stays the single source of truth.';
      }
    } catch (e) {
      if (gen === feedGen) error = String(e);
    } finally {
      if (gen === feedGen) loading = false;
    }
  }

  /**
   * Ctrl-click a row to file it.
   *
   * Anything inside the row that is already a control keeps its behaviour:
   * links, action buttons, media players and the search field are not
   * shortcuts for the tagger.
   */
  function maybeTag(event: MouseEvent, post: PostView) {
    if (!(event.ctrlKey || event.metaKey)) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('a, button, input, textarea, video, audio, [role="link"]')) return;
    event.preventDefault();
    tagging = post;
  }

  function spliceUpdatedPost(view: PostView) {
    const at = posts.findIndex((p) => p.id === view.id);
    if (at >= 0) posts[at] = view;
    if (hits) {
      const hit = hits.find((h) => h.post.id === view.id);
      if (hit) hit.post = view;
    }
    for (const [key, snap] of folderCache) {
      if (key === cacheKey(UNFILED_FILTER) && (view.filings?.length || view.filed)) {
        snap.posts = snap.posts.filter((p) => p.id !== view.id);
      } else {
        const idx = snap.posts.findIndex((p) => p.id === view.id);
        if (idx >= 0) snap.posts[idx] = view;
      }
    }
    if (tagging?.id === view.id) tagging = view;
    if (readingArticle?.post.id === view.id) {
      const target = readingArticle.isQuoted && view.quoted ? view.quoted : view;
      readingArticle = { post: view, target, isQuoted: readingArticle.isQuoted };
    }
    categoriesRevision += 1;
    inferenceRevision += 1;
    if (api.isTauri()) {
      void api.stats().then((s) => (libraryStats = s)).catch(() => {});
    }
  }

  function showToast(text: string, undo?: () => Promise<void>) {
    toast = { text, undo };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = null;
    }, 5000);
  }

  /** Splice the re-read row in while keeping TagModal open for multi-tagging. */
  function onFiled(view: PostView) {
    spliceUpdatedPost(view);
    if (activeCategory) untrack(() => void refresh());
  }

  async function removeTag(post: PostView, categoryId: string) {
    try {
      const view = await api.unfilePostFrom(post.id, categoryId);
      spliceUpdatedPost(view);
      if (activeCategory) void refresh();
    } catch (e) {
      error = String(e);
    }
  }

  function askRemoveBookmark(post: PostView) {
    removeTarget = post;
    removeError = '';
    removeDialog.showModal();
  }

  async function confirmRemoveBookmark() {
    if (!removeTarget || removeBusy) return;
    const id = removeTarget.id;
    removeBusy = true;
    removeError = '';
    try {
      await api.removeBookmark(id);
      removeDialog.close();
      posts = posts.filter((p) => p.id !== id);
      if (hits) hits = hits.filter((h) => h.post.id !== id);
      for (const snap of folderCache.values()) {
        snap.posts = snap.posts.filter((p) => p.id !== id);
      }
      bookmarkRevision += 1;
      categoriesRevision += 1;
      inferenceRevision += 1;
      void refresh();
      showToast('Bookmark removed from this device');
    } catch (e) {
      removeError = `Couldn’t remove this bookmark. ${e}`;
    } finally {
      removeBusy = false;
    }
  }

  async function handlePostDrop(event: PointerEvent) {
    const dropped = endPostDrag(event);
    if (!dropped) return;
    const { post, categoryId, categoryLabel, shiftKey } = dropped;
    const wasAlready =
      post.filings?.some((f) => f.categoryId === categoryId) ??
      post.filed?.categoryId === categoryId;
    const moveFrom =
      shiftKey && activeCategory && activeCategory !== UNFILED_FILTER && activeCategory !== categoryId
        ? activeCategory
        : null;

    try {
      let view = await api.filePost(post.id, categoryId);
      if (moveFrom) {
        view = await api.unfilePostFrom(post.id, moveFrom);
      }
      spliceUpdatedPost(view);
      pulseDropCategory(categoryId);
      if (activeCategory === UNFILED_FILTER || moveFrom) {
        void refresh();
      }
      const actionLabel = moveFrom ? 'Moved to' : wasAlready ? 'Already in' : 'Added to';
      const canUndo = !wasAlready || !!moveFrom;
      showToast(
        `${actionLabel} “${categoryLabel}”`,
        canUndo
          ? async () => {
              let reverted: PostView | null = null;
              if (!wasAlready) {
                reverted = await api.unfilePostFrom(post.id, categoryId);
              }
              if (moveFrom) {
                reverted = await api.filePost(post.id, moveFrom);
              }
              if (reverted) spliceUpdatedPost(reverted);
              if (activeCategory) void refresh();
            }
          : undefined,
      );
    } catch (e) {
      error = String(e);
    }
  }

  /** The next window, appended. Called by the sentinel and by "Load more". */
  async function more() {
    if (!api.isTauri() || complete || loadingMore || hits !== null) return;
    const gen = feedGen;
    const cat = activeCategory;
    const sort = sortOrder;
    loadingMore = true;
    try {
      const next = await api.listBookmarks(PAGE, posts.length, cat, sort);
      if (gen !== feedGen) return;
      if (next.length < PAGE) complete = true;
      // A capture landing between two pages shifts the offset by one; keyed
      // rows make a repeat harmless, a duplicate is not.
      const seen = new Set(posts.map((p) => p.id));
      posts = posts.concat(next.filter((p) => !seen.has(p.id)));
    } catch (e) {
      if (gen === feedGen) error = String(e);
    } finally {
      loadingMore = false;
    }
  }

  // Load the next window when the end of the feed comes into view, and again
  // when the shorter list puts a new end there. `untrack` keeps the observer
  // from depending on the list it appends to.
  $effect(() => {
    const el = sentinel;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) untrack(() => void more());
      },
      { rootMargin: '800px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  });

  // Refresh when the open folder changes — and only then.
  //
  // `untrack` is the whole point: `refresh()` reads the list to decide whether
  // to raise the skeleton, so an effect that calls it directly both reads and
  // writes `posts`, re-runs itself, and spins. With a non-empty list the spin
  // was invisible (same rows, keyed, redrawn in place); on an empty folder it
  // alternated skeleton and empty state at frame rate, and the window never
  // got a quiet moment. Reading `activeCategory` and running the body
  // untracked leaves one dependency: the folder.
  $effect(() => {
    const cat = activeCategory;
    const sort = sortOrder;
    const sortChanged = sort !== lastSortOrder;
    lastSortOrder = sort;

    untrack(() => {
      if (sortChanged) {
        folderCache.delete(cacheKey(cat));
        pendingScrollTop = 0;
        if (scroller) scroller.scrollTop = 0;
        void refresh(true);
        return;
      }
      const targetScroll = pendingScrollTop;
      pendingScrollTop = null;
      if (targetScroll !== null) {
        void tick().then(() => {
          if (scroller && activeCategory === cat) scroller.scrollTop = targetScroll;
        });
      }
      void refresh(posts.length === 0);
    });
  });

  // A batch names the posts it touched, so the feed re-reads those rows
  // instead of reloading five hundred of them — the reload was what made the
  // window stutter every time a preview arrived. `changed` is empty when there
  // were too many to list, and only then is a full refresh the right answer.
  const pendingIds = new Set<string>();
  let patchTimer: ReturnType<typeof setTimeout> | undefined;

  function queuePatch(ids: string[]) {
    if (!ids.length) return;
    for (const id of ids) pendingIds.add(id);
    clearTimeout(patchTimer);
    patchTimer = setTimeout(async () => {
      const batch = [...pendingIds];
      pendingIds.clear();
      try {
        const views = await api.postsByIds(batch);
        if (!views.length) return;
        const byId = new Map(views.map((v) => [v.id, v]));
        // Patch only what is on screen (feed, search results, folder cache,
        // and any open article modal) without resetting scroll position.
        posts = posts.map((p) => byId.get(p.id) ?? p);
        if (hits) {
          hits = hits.map((h) => ({ ...h, post: byId.get(h.post.id) ?? h.post }));
        }
        for (const snap of folderCache.values()) {
          snap.posts = snap.posts.map((p) => byId.get(p.id) ?? p);
        }
        if (readingArticle) {
          const updated = byId.get(readingArticle.post.id);
          if (updated) {
            const target = readingArticle.isQuoted && updated.quoted ? updated.quoted : updated;
            readingArticle = { post: updated, target, isQuoted: readingArticle.isQuoted };
          }
        }
      } catch (e) {
        error = String(e);
      }
    }, 220);
  }

  // Live capture. Without this the list would be stale exactly when it matters
  // most: you scroll x.com, the receiver files twenty bookmarks, and the window
  // you are looking at shows none of them.
  onMount(() => {
    // A finished run changes both the folder counts and, when a folder is
    // open, which posts the feed should show.
    let alive = true;
    let offClassify: (() => void) | undefined;
    void api
      .onClassifyDone(() => {
        if (!alive) return;
        folderCache.clear();
        void refresh();
      })
      .then((off) => {
        if (alive) offClassify = off;
        else off();
      })
      .catch(() => {});

    let off: (() => void) | undefined;
    void api
      .onBridgeEvent((event) => {
        if (!alive) return;
        if (event.type !== 'captured') return;
        // New bookmarks change the list itself — a page of them has to be
        // merged, not patched — so those still take a full read. Everything
        // else re-reads by id: that is what stops a scroll filing twenty pages
        // from re-parsing five hundred posts every couple of seconds.
        if (event.new > 0) {
          folderCache.delete(cacheKey(null));
          folderCache.delete(cacheKey(UNFILED_FILTER));
          bookmarkRevision += 1;
          categoriesRevision += 1;
          inferenceRevision += 1;
          void refresh();
        }
        else if (event.changed.length) queuePatch(event.changed);
        // Changed ids are dropped past the cap, and media can arrive without
        // one; both cases mean "too much to describe", so reload.
        else if (event.media > 0) void refresh();
      })
      .then((f) => {
        if (alive) off = f;
        else f();
      })
      .catch(() => {
        // Not running in the shell; nothing to subscribe to.
      });
    return () => {
      alive = false;
      offClassify?.();
      off?.();
    };
  });

  // Debounce: search runs on every keystroke in Rust, scoped to the open folder
  // by default (or across all bookmarks when toggled) and sorted by searchSort.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSearchQuery = '';
  let lastBookmarkRevision = 0;
  $effect(() => {
    const q = query.trim();
    const scope = searchAllFolders ? null : activeCategory;
    const sort = searchSort;
    const bookmarksChanged = bookmarkRevision !== lastBookmarkRevision;
    lastBookmarkRevision = bookmarkRevision;
    const gen = ++searchGen;
    clearTimeout(searchTimer);
    if (!q) {
      lastSearchQuery = '';
      hits = null;
      return;
    }
    const onlyControlsChanged = q === lastSearchQuery;
    lastSearchQuery = q;
    if (onlyControlsChanged && !bookmarksChanged && scroller) scroller.scrollTop = 0;
    searchTimer = setTimeout(
      async () => {
        try {
          const res = await api.search(q, 200, scope, sort);
          if (gen === searchGen) hits = res;
        } catch (e) {
          if (gen === searchGen) error = String(e);
        }
      },
      onlyControlsChanged ? 0 : 150,
    );
    return () => clearTimeout(searchTimer);
  });

  async function doImport() {
    if (!importText.trim()) return;
    importBusy = true;
    importNote = null;
    try {
      const result = await api.importJson(importText);
      importNote =
        result.new > 0
          ? `Imported ${result.new} new post${result.new === 1 ? '' : 's'}.`
          : result.seen > 0
            ? 'Already in your library.'
            : 'No tweets found in that payload.';
      if (result.new > 0) {
        importText = '';
        await refresh();
      }
    } catch (e) {
      importNote = `Could not import: ${e}`;
    } finally {
      importBusy = false;
    }
  }

  function openLink(url: string) {
    void api.openExternal(url).catch((e) => (error = String(e)));
  }

  function goHome() {
    query = '';
    scroller?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function onKeydown(event: KeyboardEvent) {
    updateDragModifier(event);
    if (dragActive && event.key === 'Escape') {
      event.preventDefault();
      cancelPostDrag();
      return;
    }
    if (showSettings || tagging || readingArticle || lightbox || removeDialog?.open) return;
    if (event.key === 'Escape') {
      if (showImport) showImport = false;
      else if (query) query = '';
    }
    // "/" focuses search, exactly as it does on X.
    if (event.key === '/' && document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA') {
      event.preventDefault();
      document.getElementById('xdl-search')?.focus();
    }
  }
</script>

<svelte:window
  onpointermove={movePostDrag}
  onpointerup={handlePostDrop}
  onpointercancel={(e) => cancelPostDrag(e.pointerId)}
  onblur={() => cancelPostDrag()}
  onkeydown={onKeydown}
  onkeyup={updateDragModifier}
/>

<!--
  The whole frame scrolls as one, so the scrollbar lands on the window edge
  where X puts it, and the rails pin themselves with `position: sticky` the
  way X's nav and sidebar do.
-->
<div class="shell scroll" bind:this={scroller}>
  <div class="frame">
    <!--
      Left rail: X's nav column, put to work. This used to be empty gutter;
      X fills the same space with navigation and its primary action, so the
      brand, the one "page" this app has, and the two commands live here.
    -->
    <aside class="rail">
      <div class="pin left-pin scroll">
        <div class="brand">
          <img src="/xitter-dl.svg" width="32" height="32" alt="" />
          <span class="wordmark">xitter-dl</span>
        </div>

        <nav class="nav">
          <!-- 20px text, bold when current: X's nav-item scale exactly. -->
          <button class="navitem" class:active={!query} onclick={goHome} title="Bookmarks">
            <Icon name="bookmark" size={24} />
            <span class="navlabel">Bookmarks</span>
          </button>
        </nav>

        <div class="rail-actions">
          <Pairing openSignal={connectSignal} />
          <button class="rail-link" aria-expanded={showImport} onclick={() => (showImport = !showImport)}>
            <Icon name="importFile" size={21} /> Import JSON
          </button>
          <button class="rail-link" onclick={() => (showSettings = true)}>
            <Icon name="settings" size={21} /> Settings
          </button>
        </div>

        <div class="rail-foot">
          <RailSection title="Theme" id="theme-options" icon="theme">
            <div class="theme-picker" role="radiogroup" aria-label="Theme">
              {#each THEME_CHOICES as t (t.value)}
                <button
                  class="theme-opt"
                  class:active={themeChoice === t.value}
                  role="radio"
                  aria-checked={themeChoice === t.value}
                  title={t.label}
                  onclick={() => (themeChoice = t.value)}
                >
                  {t.value === 'system'
                    ? 'Auto'
                    : t.value === 'light'
                      ? 'Light'
                      : t.value === 'lights-out'
                        ? 'Black'
                        : t.label}
                </button>
              {/each}
            </div>
          </RailSection>
        </div>
      </div>
    </aside>

    <!--
      600px is X's own timeline width, and this column *is* the app. The side
      borders are X's too, and they are not decoration — they are what makes
      the rails read as gutter furniture and the column read as the feed.
    -->
    <main class="column">
      <!-- X's column header: 20px title, 13px meta line, blurred and sticky. -->
      <!--
        The title block and the folder strip share one sticky pane. Two sticky
        elements would need the header's height hard-coded as the strip's
        offset, and that number changes with the meta line.
      -->
      <div class="feedhead">
      <header class="listhead" class:hairline={!!query}>
        <div class="listhead-top">
          <div>
            <h1>{query ? 'Search' : (activeLabel ?? 'Bookmarks')}</h1>
            <p class="meta">
              {#if query}
                {list.length} {quotedPhrase !== null ? 'exact ' : ''}result{list.length === 1 ? '' : 's'} for “{quotedPhrase ?? query}”{#if activeCategory && !searchAllFolders} in {activeLabel}{/if}
              {:else if activeCategory}
                {list.length}{!complete ? '+' : ''} in this folder
              {:else if libraryStats}
                {formatCount(libraryStats.bookmarks)} bookmark{libraryStats.bookmarks === 1 ? '' : 's'}
                {#if libraryStats.removed > 0}
                  · {libraryStats.removed} no longer present
                {/if}
              {:else}
                Your local archive
              {/if}
            </p>
          </div>
          {#if !query.trim()}
            <select class="sort-select" bind:value={sortOrder} aria-label="Sort bookmarks">
              <option value="bookmarkOrder">Bookmark order</option>
              <option value="newestPosted">Newest posted</option>
              <option value="oldestPosted">Oldest posted</option>
              <option value="mostLiked">Most liked</option>
              <option value="mostViewed">Most viewed</option>
              <option value="recentlyFiled">Recently filed</option>
            </select>
          {:else}
            <select class="sort-select" bind:value={searchSort} aria-label="Sort search results">
              <option value="relevance">Best match</option>
              <option value="newestPosted">Newest posted</option>
              <option value="oldestPosted">Oldest posted</option>
              <option value="bookmarkOrder">Bookmark order</option>
              <option value="mostLiked">Most liked</option>
              <option value="mostViewed">Most viewed</option>
              <option value="recentlyFiled">Recently filed</option>
            </select>
          {/if}
        </div>
      </header>

      {#if !query}
        <CategoryTabs
          active={activeCategory}
          revision={categoriesRevision}
          unfiled={libraryStats?.unfiled ?? 0}
          onpick={pickCategory}
          onadd={() => (addFolderSignal += 1)}
        />
      {/if}
      </div>

      {#if error}
        <div class="banner error">
          <span class="banner-text">{error}</span>
          <button class="banner-x" onclick={() => (error = null)} title="Dismiss">×</button>
        </div>
      {/if}

      {#if loading}
        <!-- Skeleton rows shaped like the tweet they stand in for, so nothing
             jumps when the real list lands. -->
        {#each [0, 1, 2] as i (i)}
          <div class="skeleton" aria-hidden="true">
            <div class="sk-avatar"></div>
            <div class="sk-lines">
              <div class="sk-line w45"></div>
              <div class="sk-line"></div>
              <div class="sk-line w70"></div>
            </div>
          </div>
        {/each}
      {:else if list.length === 0}
        <!-- 31px/36px at weight 800 is X's own empty-state headline scale. -->
        <div class="empty">
          {#if query}
            <h2>No results for “{quotedPhrase ?? query}”</h2>
            <p>
              {#if quotedPhrase !== null}
                Remove the quotes to search more broadly.
              {:else}
                Search covers the full text of every saved post, including long-form
                notes. Try another word, or press Esc to go back to the list.
              {/if}
            </p>
          {:else if activeCategory}
            <h2>Nothing filed here yet</h2>
            <p>
              “{activeLabel}” has no posts. File them from the categories panel on the
              right — the whole library, or a capped run to see what it does first.
            </p>
            <div class="empty-actions">
              <button class="ghost" onclick={() => pickCategory(null, null)}>
                Show all bookmarks
              </button>
            </div>
          {:else}
            <h2>Nothing saved here yet</h2>
            <p>
              Scroll your bookmarks on x.com with the capture script running, or
              paste a captured payload to file your first post.
            </p>
            <div class="empty-actions">
              <button class="primary" onclick={() => (connectSignal += 1)}>Connect browser</button>
              <button class="ghost" onclick={() => (showImport = true)}>Import JSON</button>
            </div>
          {/if}
        </div>
      {:else}
        {#each list as post (post.id)}
          <div class="row" onclick={(e) => maybeTag(e, post)}>
            {#if snippetFor(post.id)}
              <Snippet snippet={snippetFor(post.id)!} />
            {/if}
            <Tweet
              {post}
              variant="timeline"
              dragging={dragActive?.post.id === post.id}
              onOpenLink={openLink}
              onOpenArticle={(p, target, isQuoted) =>
                (readingArticle = { post: p, target, isQuoted })}
              onOpenMedia={(items, index) => (lightbox = { items, index })}
              onTag={(p) => (tagging = p)}
              onRemoveBookmark={askRemoveBookmark}
              onRemoveTag={(p, cid) => void removeTag(p, cid)}
              onDragHandleDown={(e, p) => beginPostDrag(e, p)}
            />
          </div>
        {/each}

        {#if hits === null}
          <div class="sentinel" bind:this={sentinel}>
            {#if loadingMore}
              <span class="more-note">Loading…</span>
            {:else if !complete}
              <button class="more-note" onclick={() => more()}>Load more</button>
            {/if}
          </div>
        {/if}
      {/if}
    </main>

    <!--
      Right rail: X's sidebar, and where X keeps "Search Bookmarks" on its own
      bookmarks page — so search lives here too. The import and pairing panels
      open here as cards rather than shoving the feed down, which is the other
      thing the old full-width sections got wrong.
    -->
    <aside class="rail">
      <div class="pin right-rail">
        <div class="searchwrap">
          <Icon name="search" size={16} />
          <input
            id="xdl-search"
            class="search"
            type="search"
            placeholder={activeCategory && !searchAllFolders ? `Search ${activeLabel}` : 'Search Bookmarks'}
            bind:value={query}
            autocomplete="off"
            spellcheck="false"
          />
          {#if query}<button class="clear" onclick={() => (query = '')} title="Clear">×</button>{/if}
        </div>

        {#if activeCategory && query.trim()}
          <div class="search-scope">
            <span class="meta">
              {searchAllFolders ? 'Searching all bookmarks' : `Scoped to ${activeLabel}`}
            </span>
            <button type="button" class="scope-toggle" onclick={() => (searchAllFolders = !searchAllFolders)}>
              {searchAllFolders ? `Only ${activeLabel}` : 'Search all'}
            </button>
          </div>
        {/if}

        <div class="right-pin scroll">
          {#if showImport}
            <section class="panel">
              <header class="panel-head">
                <h3>Import JSON</h3>
                <button class="panel-x" onclick={() => { showImport = false; importNote = null; }} title="Close">×</button>
              </header>
              <p class="hint">Paste the JSON response for a bookmarks page or a single post. The import runs locally.</p>
              <textarea
                bind:value={importText}
                placeholder={'{"data":{"tweetResult":{"result":{ … }}}}'}
                spellcheck="false"
              ></textarea>
              <div class="import-actions">
                <button class="primary" onclick={doImport} disabled={importBusy || !importText.trim()}>
                  {importBusy ? 'Importing…' : 'Import'}
                </button>
                {#if importNote}<span class="note">{importNote}</span>{/if}
              </div>
            </section>
          {/if}

          <div class="sections">
            <Categories
              active={activeCategory}
              total={libraryStats?.bookmarks ?? 0}
              unfiled={libraryStats?.unfiled ?? 0}
              onpick={pickCategory}
              onsettings={() => (showSettings = true)}
              revision={inferenceRevision}
              onchanged={() => (categoriesRevision += 1)}
              onreset={() => {
                folderCache.clear();
                void refresh(true);
              }}
              addRequest={addFolderSignal}
            />

            {#if libraryStats}
              <RailSection title="Library" id="library-stats" icon="library">
                <dl class="stats">
                  <div class="stat"><dt>Bookmarks</dt><dd>{formatCount(libraryStats.bookmarks)}</dd></div>
                  <div class="stat"><dt>Unfiled</dt><dd>{formatCount(libraryStats.unfiled)}</dd></div>
                  <div class="stat"><dt>Posts</dt><dd>{formatCount(libraryStats.posts)}</dd></div>
                  <div class="stat"><dt>Authors</dt><dd>{formatCount(libraryStats.authors)}</dd></div>
                  <div class="stat"><dt>Media items</dt><dd>{formatCount(libraryStats.media)}</dd></div>
                  {#if libraryStats.removed > 0}
                    <div class="stat"><dt>No longer present</dt><dd>{formatCount(libraryStats.removed)}</dd></div>
                  {/if}
                </dl>
                <p class="colophon">Bookmarks are stored on this device.</p>
              </RailSection>
            {/if}

            <RailSection title="Shortcuts" id="shortcuts" icon="keyboard">
              <div class="keys">
                <span class="keyrow"><kbd>Drag</kbd> File a post in a folder</span>
                <span class="keyrow"><kbd>Shift</kbd> Drag to move a post</span>
                <span class="keyrow"><kbd>Ctrl</kbd> Click to choose folders</span>
                <span class="keyrow"><kbd>/</kbd> Focus search</span>
                <span class="keyrow">Use "double quotes" to find an exact phrase</span>
                <span class="keyrow"><kbd>Esc</kbd> Clear search or close a dialog</span>
              </div>
            </RailSection>
          </div>
        </div>
      </div>
    </aside>
  </div>

  <dialog
    class="remove-dialog"
    bind:this={removeDialog}
    aria-labelledby="remove-title"
    aria-describedby="remove-description"
    onclose={() => (removeTarget = null)}
    oncancel={(event) => { if (removeBusy) event.preventDefault(); }}
  >
    <h2 id="remove-title">Remove this bookmark?</h2>
    <p id="remove-description">
      This removes {removeTarget?.author.handle ? `@${removeTarget.author.handle}’s post` : 'this post'}
      from your bookmarks on this device. Its link stays in your local deletion archive.
    </p>
    {#if removeError}<p role="alert">{removeError}</p>{/if}
    <div class="remove-actions">
      <button class="ghost" disabled={removeBusy} onclick={() => removeDialog.close()}>Cancel</button>
      <button class="primary" disabled={removeBusy} onclick={confirmRemoveBookmark}>
        {removeBusy ? 'Removing…' : 'Remove bookmark'}
      </button>
    </div>
  </dialog>

  {#if tagging}
    <TagModal
      post={tagging}
      onClose={() => (tagging = null)}
      onFiled={onFiled}
    />
  {/if}

  {#if readingArticle && readingArticle.target.article}
    <ArticleModal
      tweet={readingArticle.target}
      article={readingArticle.target.article}
      lightboxOpen={!!lightbox}
      onClose={() => (readingArticle = null)}
      onOpenLink={openLink}
      onOpenMedia={(items, index) => (lightbox = { items, index })}
    />
  {/if}

  {#if lightbox}
    <Lightbox
      items={lightbox.items}
      index={lightbox.index}
      onClose={() => (lightbox = null)}
      onOpenLink={openLink}
    />
  {/if}

  <Settings
    open={showSettings}
    onclose={() => (showSettings = false)}
    onsaved={() => {
      inferenceRevision += 1;
      void refresh();
    }}
  />

  <DragTweet {activeCategory} />

  {#if toast}
    <div class="toast" role="status">
      <span>{toast.text}</span>
      {#if toast.undo}
        <button
          type="button"
          class="toast-undo"
          onclick={() => {
            const u = toast?.undo;
            toast = null;
            if (u) void u();
          }}
        >
          Undo
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .remove-dialog {
    width: min(360px, calc(100% - 32px));
    margin: auto;
    padding: 24px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--bg);
    color: var(--text-primary);
  }

  .remove-dialog::backdrop { background: var(--overlay); }
  .remove-dialog h2 { margin: 0; font-size: 20px; line-height: 24px; }
  .remove-dialog p { margin: 10px 0 0; color: var(--text-secondary); }
  .remove-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; }
  .remove-actions .primary { background: #bc1631; }
  .remove-actions .primary:hover:not(:disabled) { background: #a31129; }

  .shell {
    height: 100vh;
    background: var(--bg);
    color: var(--text-primary);
  }

  /*
   * X's proportions: ~275px nav, 600px feed, ~350px sidebar, the lot centred.
   * The window ships at 1320×880, where this fits with room to breathe; on a
   * narrower window the grid degrades by shrinking the rails via minmax()
   * rather than reflowing, because a fixed desktop window does not need a
   * responsive relayout, just a graceful squeeze.
   */
  .frame {
    display: grid;
    grid-template-columns: minmax(200px, 275px) minmax(320px, 600px) minmax(280px, 360px);
    justify-content: center;
    min-height: 100vh;
  }

  /* ── rails ──────────────────────────────────────────────────────────── */

  .pin {
    position: sticky;
    top: 0;
  }

  .left-pin > *, .right-pin > * { flex-shrink: 0; }

  .left-pin {
    height: 100vh;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 24px 20px 16px;
  }

  .right-rail {
    max-height: 100vh;
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding-top: 8px;
  }

  .searchwrap, .search-scope {
    flex: none;
    margin: 0 16px 0 24px;
  }

  .right-pin {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 0 16px 24px 24px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 12px 12px;
  }

  .wordmark {
    font-weight: 800;
    font-size: 17px;
  }

  .nav {
    display: flex;
    flex-direction: column;
  }

  .navitem {
    display: flex;
    align-items: center;
    gap: 16px;
    width: fit-content;
    padding: 10px 16px 10px 12px;
    border-radius: 9999px;
    font-size: 20px;
    line-height: 24px;
    color: var(--text-primary);
  }

  .navitem:hover {
    background: var(--bg-hover);
  }

  .navitem.active .navlabel {
    font-weight: 700;
  }

  .rail-actions {
    display: flex;
    flex-direction: column;
    margin-top: 8px;
  }

  .rail-link {
    display: flex;
    align-items: center;
    min-height: 48px;
    gap: 12px;
    padding: 8px 12px;
    border-radius: 12px;
    font: inherit;
    font-weight: 600;
  }

  .rail-link:hover { background: var(--bg-hover); }
  .rail-foot { margin-top: auto; }

  .sections {
    border: 1px solid var(--border);
    border-radius: 16px;
  }

  .sections > :global(.section) { border-top: 1px solid var(--border); }

  .theme-picker {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 2px;
    padding: 3px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--bg);
  }

  @media (max-width: 1020px) {
    .theme-picker { grid-template-columns: 1fr 1fr; }
  }

  .theme-opt {
    font-size: 12px;
    font-weight: 600;
    padding: 5px 4px;
    border-radius: 7px;
    border: 0;
    color: var(--text-secondary);
    background: transparent;
    text-align: center;
    white-space: nowrap;
  }

  .theme-opt:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  .theme-opt.active {
    background: var(--bg-active);
    color: var(--text-primary);
    font-weight: 700;
  }

  /* ── buttons ────────────────────────────────────────────────────────── */

  .primary {
    background: var(--accent);
    color: #fff;
    font-weight: 700;
    font-size: 14px;
    border-radius: 9999px;
    padding: 8px 16px;
  }

  .primary:hover:not(:disabled) {
    background: var(--accent-hover);
  }

  .primary:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .ghost {
    border: 1px solid var(--border);
    color: var(--text-primary);
    font-weight: 700;
    font-size: 14px;
    border-radius: 9999px;
    padding: 7px 16px;
    background: transparent;
  }

  .ghost:hover {
    background: var(--bg-hover);
  }

  /* ── centre column ──────────────────────────────────────────────────── */

  .column {
    border-left: 1px solid var(--border);
    border-right: 1px solid var(--border);
    min-width: 0;
  }

  .feedhead {
    position: sticky;
    top: 0;
    z-index: 2;
    background: color-mix(in srgb, var(--bg) 85%, transparent);
    backdrop-filter: blur(12px);
  }

  .sentinel {
    display: flex;
    justify-content: center;
    padding: 18px 16px 28px;
    min-height: 1px;
  }

  .more-note {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: 13px;
    cursor: pointer;
    padding: 6px 10px;
  }

  .more-note:hover {
    color: var(--text-primary);
  }

  .listhead {
    padding: 8px 16px 10px;
  }

  .listhead-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .sort-select {
    border: 1px solid var(--border);
    background: var(--bg-elevated);
    color: var(--text-primary);
    border-radius: 9999px;
    padding: 4px 10px;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .search-scope {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 8px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .scope-toggle {
    color: var(--accent);
    font-weight: 600;
    font-size: 12px;
  }

  .scope-toggle:hover {
    text-decoration: underline;
  }

  .toast {
    position: fixed;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%);
    z-index: 75;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    border-radius: 9999px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    box-shadow: 0 10px 28px rgb(0 0 0 / 35%);
    font-size: 13px;
    color: var(--text-primary);
  }

  .toast-undo {
    color: var(--accent);
    font-weight: 700;
    font-size: 13px;
  }

  .toast-undo:hover {
    text-decoration: underline;
  }

  .listhead h1 {
    margin: 0;
    font-size: 20px;
    line-height: 24px;
    font-weight: 800;
  }

  .listhead .meta {
    margin: 2px 0 0;
    font-size: 13px;
    line-height: 16px;
    color: var(--text-secondary);
  }

  .banner.error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 12px 16px;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 13px;
    line-height: 18px;
    background: rgba(244, 33, 46, 0.1);
    color: #f4212e;
  }

  .banner-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: break-word;
  }

  .banner-x {
    color: inherit;
    font-size: 16px;
    line-height: 1;
    opacity: 0.7;
  }

  .banner-x:hover {
    opacity: 1;
  }

  /* ── skeletons ──────────────────────────────────────────────────────── */

  .skeleton {
    display: flex;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    animation: sk-pulse 1.5s ease-in-out infinite;
  }

  .sk-avatar {
    width: 40px;
    height: 40px;
    border-radius: 9999px;
    background: var(--bg-active);
    flex-shrink: 0;
  }

  .sk-lines {
    flex: 1;
    padding-top: 2px;
  }

  .sk-line {
    height: 12px;
    border-radius: 6px;
    background: var(--bg-active);
    margin-bottom: 8px;
  }

  .sk-line.w45 {
    width: 45%;
  }

  .sk-line.w70 {
    width: 70%;
  }

  @keyframes sk-pulse {
    50% {
      opacity: 0.45;
    }
  }

  /* ── empty states ───────────────────────────────────────────────────── */

  .empty {
    max-width: 380px;
    margin: 0 auto;
    padding: 48px 32px;
  }

  .empty h2 {
    margin: 0 0 8px;
    font-size: 31px;
    line-height: 36px;
    font-weight: 800;
    overflow-wrap: break-word;
  }

  .empty p {
    margin: 0 0 20px;
    font-size: 15px;
    line-height: 20px;
    color: var(--text-secondary);
  }

  .empty-actions {
    display: flex;
    gap: 12px;
  }

  /* ── search ─────────────────────────────────────────────────────────── */

  .searchwrap {
    display: flex;
    align-items: center;
    gap: 10px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9999px;
    padding: 0 16px;
    height: 44px;
    color: var(--text-secondary);
    flex-shrink: 0;
  }

  .searchwrap:focus-within {
    border-color: var(--accent);
    background: var(--bg);
    color: var(--accent);
  }

  .search {
    flex: 1;
    min-width: 0;
    background: none;
    border: none;
    outline: none;
    color: var(--text-primary);
    font-size: 15px;
    height: 100%;
  }

  .search::placeholder {
    color: var(--text-secondary);
  }

  .search::-webkit-search-cancel-button {
    display: none;
  }

  .clear {
    color: var(--text-secondary);
    font-size: 18px;
    line-height: 1;
  }

  .clear:hover {
    color: var(--text-primary);
  }

  /* ── sidebar cards ──────────────────────────────────────────────────── */

  .panel {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 12px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .panel h3 {
    margin: 0;
    font-size: 17px;
    line-height: 20px;
    font-weight: 800;
  }

  .panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .panel-x {
    margin-left: auto;
    color: var(--text-secondary);
    font-size: 18px;
    line-height: 1;
  }

  .panel-x:hover {
    color: var(--text-primary);
  }

  .hint {
    margin: 0;
    font-size: 13px;
    line-height: 17px;
    color: var(--text-secondary);
  }

  textarea {
    width: 100%;
    min-height: 96px;
    resize: vertical;
    background: var(--bg);
    color: var(--text-primary);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 10px 12px;
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 18px;
    outline: none;
  }

  textarea:focus {
    border-color: var(--accent);
  }

  .import-actions {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .note {
    font-size: 13px;
    color: var(--text-secondary);
  }

  .stats {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .stat {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: 13px;
    line-height: 16px;
  }

  .stat dt {
    color: var(--text-secondary);
  }

  .stat dd {
    margin: 0;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }

  .keys {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .keyrow {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--text-secondary);
  }

  kbd {
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1;
    color: var(--text-primary);
    border: 1px solid var(--border);
    border-bottom-width: 2px;
    border-radius: 4px;
    padding: 2px 5px;
  }

  .colophon {
    margin: 10px 0 0;
    font-size: 12px;
    color: var(--text-secondary);
  }
</style>
