<script lang="ts">
  /**
   * Folders, in the right rail.
   *
   * ## Why a tree and not tabs
   *
   * A tab strip answers "show me one thing"; a folder tree answers "where did I
   * put it", and lets a folder hold folders. The window draws the flattened
   * tree the backend returns — one indent per level, drag order preserved.
   *
   * ## Dragging
   *
   * A pointer drag with no effect layer: the row dims, a plain pill with its
   * name follows the cursor, the row you are over shows an inset ring when the
   * drop means "inside", and a two-pixel line marks where a reorder would land.
   * That is the whole vocabulary — the tree is the thing being edited, so it
   * should look like itself while you edit it.
   *
   * ## Drag semantics
   *
   * - middle band of a row → the folder becomes a child of that row
   * - top / bottom edge → reorder among that row's siblings
   * - the panel header, or nothing → back to the root
   *
   * A move that would put a folder inside itself is refused by the backend,
   * which is where the cycle check lives; this side just shows the error.
   */
  import { tick, untrack } from 'svelte';
  import { UNFILED_FILTER, type Category, type ClassifyProgress, type InferenceView } from './types';
  import * as api from './api';
  import RailSection from './RailSection.svelte';
  import Icon from './Icon.svelte';
  import { formatCount } from './format';
  import { activePostDrag, flashedCategory, settlingPostDrag } from './postDrag.svelte';

  interface Props {
    /** The folder being shown, or null for the whole library. */
    active: string | null;
    /** How many bookmarks exist in total, for the "All" row. */
    total: number;
    /** How many bookmarks have no folder at all. */
    unfiled?: number;
    /** `label` is passed alongside so the header can name the open folder. */
    onpick: (id: string | null, label: string | null) => void;
    /** Opens the classifier settings, which live above this panel. */
    onsettings: () => void;
    /** Changes when the settings were edited, so the panel re-reads the key. */
    revision: number;
    /** Fired after any edit, so the strip at the top of the feed re-reads. */
    onchanged: () => void;
    /** Fired after clearing AI filings so the feed reloads. */
    onreset?: () => void;
    /** The strip's `+`: opens this panel's form instead of a second one. */
    addRequest: number;
  }

  let { active, total, unfiled = 0, onpick, onsettings, revision, onchanged, onreset, addRequest }: Props = $props();
  let expanded = $state(false);
  const draggingPost = $derived(activePostDrag());
  // Make every folder a drop target without changing the user's open/closed choice.
  const reveal = $derived(!!draggingPost || !!settlingPostDrag()?.dropped);
  const flashCat = $derived(flashedCategory());

  let cats = $state<Category[]>([]);
  let error = $state<string | null>(null);

  /** id → element, for hit testing during a drag. Not reactive on purpose. */
  const rowEl: Record<string, HTMLElement> = {};
  let panelEl = $state<HTMLElement | null>(null);

  // ── editing ───────────────────────────────────────────────────────────────
  /** The category being edited inline, or `undefined` when nothing is. */
  let editing = $state<string | undefined>(undefined);
  let editLabel = $state('');
  let editCriteria = $state('');
  /** Parent for a new category: `undefined` = closed, `null` = root. */
  let creating = $state<string | null | undefined>(undefined);
  let draft = $state('');
  let confirmDelete = $state<string | null>(null);

  const COLLAPSE_KEY = 'xdl.collapsedFolders';
  function loadCollapsed(): Set<string> {
    try {
      const raw = localStorage.getItem(COLLAPSE_KEY);
      if (raw) return new Set(JSON.parse(raw) as string[]);
    } catch {
      /* ignore */
    }
    return new Set();
  }
  function saveCollapsed(set: Set<string>) {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set]));
    } catch {
      /* ignore */
    }
  }
  let collapsedIds = $state<Set<string>>(loadCollapsed());

  const parentIds = $derived(
    new Set(cats.map((c) => c.parentId).filter((id): id is string => id !== null)),
  );

  function toggleCollapse(id: string) {
    const next = new Set(collapsedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    collapsedIds = next;
    saveCollapsed(next);
  }

  function expandAncestorsOf(targetId: string) {
    const byId = new Map(cats.map((c) => [c.id, c]));
    let cur = byId.get(targetId)?.parentId ?? null;
    let changed = false;
    const next = new Set(collapsedIds);
    for (let i = 0; i < 32 && cur; i++) {
      if (next.delete(cur)) changed = true;
      cur = byId.get(cur)?.parentId ?? null;
    }
    if (changed) {
      collapsedIds = next;
      saveCollapsed(next);
    }
  }

  $effect(() => {
    if (active && active !== UNFILED_FILTER) {
      untrack(() => expandAncestorsOf(active));
    }
  });

  // Auto-expand a collapsed parent when hovering over it during a post drag.
  $effect(() => {
    const hoverId = draggingPost?.hoverId;
    if (!hoverId || !parentIds.has(hoverId) || !collapsedIds.has(hoverId)) return;
    const timer = setTimeout(() => {
      const next = new Set(collapsedIds);
      if (next.delete(hoverId)) {
        collapsedIds = next;
        saveCollapsed(next);
      }
    }, 350);
    return () => clearTimeout(timer);
  });

  const flat = $derived(tree(cats, collapsedIds));

  /** Children first, then a stable id tiebreak, skipping descendants of collapsed folders. */
  function tree(list: Category[], collapsed: Set<string>): Array<{ cat: Category; depth: number }> {
    const byParent = new Map<string, Category[]>();
    for (const c of list) {
      const key = c.parentId ?? '';
      const bucket = byParent.get(key) ?? [];
      bucket.push(c);
      byParent.set(key, bucket);
    }
    for (const bucket of byParent.values()) {
      bucket.sort((a, b) => a.position - b.position || a.label.localeCompare(b.label));
    }
    const out: Array<{ cat: Category; depth: number }> = [];
    const walk = (parent: string, depth: number) => {
      for (const cat of byParent.get(parent) ?? []) {
        out.push({ cat, depth });
        if (!collapsed.has(cat.id)) {
          walk(cat.id, depth + 1);
        }
      }
    };
    walk('', 0);
    return out;
  }

  function labelOf(id: string | null): string {
    if (!id || id === UNFILED_FILTER) return 'the library';
    return cats.find((c) => c.id === id)?.label ?? '…';
  }

  function apply(next: Category[]) {
    cats = next;
    error = null;
  }

  /** A mutation: the panel and the strip both follow the backend's answer. */
  function mutated(next: Category[]) {
    apply(next);
    onchanged();
  }

  function fail(e: unknown) {
    error = String(e);
  }

  function reload() {
    api
      .categoriesList()
      .then(mutated)
      .catch(fail);
  }

  // ── classifier ────────────────────────────────────────────────────────────
  //
  // The run lives in the backend; this panel only starts it and draws what
  // comes back. Progress arrives as events so the window stays live during a
  // long run — a promise that resolves in eleven minutes would look frozen.

  let infer = $state<InferenceView | null>(null);
  let running = $state(false);
  /** A stop request is in flight: the run checks it between waves. */
  let stopping = $state(false);
  /** First click arms, second click deletes — the same two-click shape as a folder delete. */
  let clearArmed = $state(false);
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let clearing = $state(false);
  let progress = $state<ClassifyProgress | null>(null);
  let note = $state<string | null>(null);
  /**
   * How many posts one run may send. The user pays per token, so the first run
   * is a sample by default rather than the whole library — `all` is there, but
   * it is a choice, not the only button.
   */
  let cap = $state<number | null>(100);

  async function loadInference() {
    try {
      infer = await api.inferenceConfig();
    } catch (e) {
      // A missing key or an unreachable backend is not a reason to hide the
      // panel; the folders still work, they are just empty.
      note = String(e);
    }
  }

  $effect(() => {
    // Reading `revision` here is the point: saving a key in Settings or filing
    // a post in TagModal refreshes both the classifier counts and the folder list.
    // `apply` (not `mutated`) avoids bouncing `onchanged()` back into a loop.
    void revision;
    void loadInference();
    void api.categoriesList().then(apply).catch(fail);
  });

  // The strip's `+` and this panel's `+` are one form, so a folder created from
  // the top of the feed is created where the open folder says it should be.
  let seenAddRequest = 0;
  $effect(() => {
    if (addRequest === seenAddRequest) return;
    seenAddRequest = addRequest;
    untrack(() => startCreate());
  });

  $effect(() => {
    const stops = [
      api.onClassifyProgress((p) => {
        running = true;
        progress = p;
        // The reason a run is not moving belongs on screen while it is not
        // moving, not in the report after someone gives up and presses Stop.
        if (p.message) note = p.message;
      }),
      api.onClassifyDone((d) => {
        running = false;
        stopping = false;
        progress = null;
        infer = infer ? { ...infer, status: d.status } : infer;
        const parts = [`${d.report.filed} filed`];
        if (d.report.unsorted > 0) parts.push(`${d.report.unsorted} unsorted`);
        if (d.report.failed > 0) parts.push(`${d.report.failed} failed`);
        if (d.report.rateLimited) parts.push('waited out a rate limit');
        if (d.report.cancelled) parts.push('stopped early');
        note = parts.join(' · ') + (d.report.firstError ? ` — ${d.report.firstError}` : '');
        reload();
        void loadInference();
      }),
      api.onClassifyError((message) => {
        running = false;
        stopping = false;
        progress = null;
        note = message;
        void loadInference();
      }),
    ];
    return () => {
      clearTimeout(clearTimer);
      for (const stop of stops) void stop.then((off) => off());
    };
  });

  async function startClassify(force: boolean) {
    note = null;
    stopping = false;
    // Optimistic, because the command now returns as soon as the work is on a
    // thread. Waiting for the reply to show a spinner was how a run that never
    // started looked exactly like a button that did nothing.
    const sending = force ? (infer?.status.total ?? 0) : take;
    running = true;
    progress = { done: 0, considered: sending, failed: 0 };
    try {
      await api.classifyStart(force, force ? null : cap);
    } catch (e) {
      note = String(e);
      running = false;
      progress = null;
    }
  }

  // A run that produces no progress for twenty seconds is not silent any more:
  // either the provider is thinking or the thread is stuck, and both are worth
  // saying out loud instead of watching a bar at zero.
  $effect(() => {
    if (!running) return;
    const timer = setTimeout(() => {
      if (running && (progress?.done ?? 0) === 0) {
        note =
          'No progress after 20 seconds. The last step is in classify.log beside the library.';
      }
    }, 20_000);
    return () => clearTimeout(timer);
  });

  async function stopClassify() {
    stopping = true;
    try {
      const wasRunning = await api.classifyCancel();
      // A Stop pressed after the run ended has nothing to wait for.
      if (!wasRunning) {
        stopping = false;
        running = false;
        progress = null;
        return;
      }
      // The request already on the wire cannot be recalled; say so rather than
      // looking frozen while it returns.
      setTimeout(() => {
        if (stopping && running) note = 'Stopping — waiting for the request in flight to return.';
      }, 4000);
    } catch (e) {
      note = String(e);
      stopping = false;
    }
  }

  async function unsortAll() {
    if (!clearArmed) {
      clearArmed = true;
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => (clearArmed = false), 4000);
      return;
    }
    clearArmed = false;
    clearTimeout(clearTimer);
    clearing = true;
    try {
      infer = await api.classifyReset();
      note = 'Cleared classifier filings. Manual tags and folders stay untouched.';
      reload();
      onreset?.();
    } catch (e) {
      note = String(e);
    } finally {
      clearing = false;
    }
  }

  /**
   * Folders the model has only a name for.
   *
   * The API documents that a choice without a description "is interpreted by
   * its name alone" — which, for overlapping names like Finance/Trading/VC, is
   * the difference between filing and guessing. Saying so is cheaper than
   * letting a bad run look like a bad model. "Unsorted" ships with its own.
   */
  const undefinedFolders = $derived(
    cats.filter((c) => c.id !== 'unsorted' && !c.criteria.trim()).length,
  );

  /** The pace the saved provider is allowed. */
  const rpm = $derived(Math.max(1, infer?.provider.requestsPerMinute ?? 60));

  /** Humanised run time at that pace, so a 1/minute account is not a surprise. */
  const howLong = $derived.by(() => {
    const seconds = Math.round((take * 60) / rpm);
    if (seconds < 90) return `${seconds}s`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  });

  /** What this run would actually send: the cap, or what is left. */
  const take = $derived(
    infer ? Math.min(cap ?? infer.status.pending, infer.status.pending) : 0,
  );

  const pct = $derived(
    progress && progress.considered > 0
      ? Math.min(100, Math.round((progress.done / progress.considered) * 100))
      : 0,
  );

  // ── create / rename / delete ──────────────────────────────────────────────

  /** New folders land inside the open folder, which is where you are looking. */
  function startCreate() {
    expanded = true;
    creating = active === UNFILED_FILTER ? null : active;
    draft = '';
    editing = undefined;
    error = null;
    void tick().then(() => panelEl?.querySelector<HTMLInputElement>('.cat-new input')?.focus());
  }

  async function submitCreate() {
    const label = draft.trim();
    if (!label) return;
    try {
      mutated(await api.categoryCreate(creating ?? null, label));
      creating = undefined;
      draft = '';
      void loadInference();
    } catch (e) {
      fail(e);
    }
  }

  function startEdit(cat: Category) {
    editing = cat.id;
    creating = undefined;
    editLabel = cat.label;
    editCriteria = cat.criteria;
    confirmDelete = null;
  }

  async function submitEdit() {
    if (!editing) return;
    const targetId = editing;
    const label = editLabel.trim();
    if (!label) {
      editing = undefined;
      return;
    }
    try {
      mutated(await api.categoryUpdate(targetId, label, editCriteria));
      editing = undefined;
      if (active === targetId) onpick(targetId, label);
      void loadInference();
    } catch (e) {
      fail(e);
    }
  }

  async function remove(id: string) {
    if (confirmDelete !== id) {
      confirmDelete = id;
      return;
    }
    confirmDelete = null;
    try {
      const next = await api.categoryDelete(id);
      mutated(next);
      if (active && active !== UNFILED_FILTER && !next.some((c) => c.id === active)) {
        onpick(null, null);
      }
      void loadInference();
    } catch (e) {
      fail(e);
    }
  }

  // ── drag ──────────────────────────────────────────────────────────────────

  interface Box {
    id: string;
    top: number;
    left: number;
    width: number;
    height: number;
  }

  interface Drag {
    id: string;
    label: string;
    /** Pointer, in client coordinates. */
    x: number;
    y: number;
    /** Panel origin at the moment the drag started. */
    ox: number;
    oy: number;
    /** Client rects of every row at drag start, for hit testing. */
    boxes: Box[];
  }

  let pending = $state<{ id: string; x: number; y: number } | null>(null);
  let drag = $state<Drag | null>(null);
  let hover = $state<{ id: string; mode: 'into' | 'before' | 'after' } | null>(null);
  let suppressClick = false;

  function onDown(event: PointerEvent, cat: Category) {
    if (event.button !== 0) return;
    // The row's own controls handle their own pointers.
    if ((event.target as HTMLElement).closest('button, input')) return;
    pending = { id: cat.id, x: event.clientX, y: event.clientY };
  }

  function onMove(event: PointerEvent) {
    if (pending && !drag) {
      const moved = Math.hypot(event.clientX - pending.x, event.clientY - pending.y);
      if (moved < 5) return;
      startDrag(event.clientX, event.clientY);
      return;
    }
    if (!drag) return;
    drag.x = event.clientX;
    drag.y = event.clientY;

    const box = drag.boxes.find(
      (b) =>
        event.clientY >= b.top &&
        event.clientY <= b.top + b.height &&
        event.clientX >= b.left &&
        event.clientX <= b.left + b.width,
    );
    if (!box || box.id === drag.id) {
      hover = null;
      return;
    }
    const within = (event.clientY - box.top) / box.height;
    // The middle of a row means "put it inside"; the edges mean "reorder".
    // 0.3/0.7 is wide enough to hit with a mouse and narrow enough that the
    // edges are still reachable.
    hover = {
      id: box.id,
      mode: within < 0.3 ? 'before' : within > 0.7 ? 'after' : 'into',
    };
  }

  function startDrag(x: number, y: number) {
    if (!pending || !panelEl) return;
    const id = pending.id;
    const cat = cats.find((c) => c.id === id);
    if (!cat) return;
    const panel = panelEl.getBoundingClientRect();
    const boxes: Box[] = [];
    for (const [key, el] of Object.entries(rowEl)) {
      if (key === id || !el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      boxes.push({ id: key, top: r.top, left: r.left, width: r.width, height: r.height });
    }
    drag = {
      id,
      label: cat.label,
      x,
      y,
      ox: panel.left,
      oy: panel.top,
      boxes,
    };
    hover = null;
    pending = null;
    suppressClick = true;
  }

  function onUp() {
    if (!drag) {
      pending = null;
      return;
    }
    const moved = drag;
    const target = hover;
    drag = null;
    hover = null;
    // A drop that ends outside any row produces no click, and a flag left set
    // would swallow the next one.
    setTimeout(() => (suppressClick = false), 250);
    if (!target) return;

    const targetCat = cats.find((c) => c.id === target.id);
    if (!targetCat) return;

    let parent: string | null;
    let position: number | null;
    if (target.mode === 'into') {
      parent = targetCat.id;
      position = null;
    } else {
      parent = targetCat.parentId;
      const siblings = cats
        .filter((c) => c.parentId === parent && c.id !== moved.id)
        .sort((a, b) => a.position - b.position);
      const at = siblings.findIndex((c) => c.id === targetCat.id);
      position = target.mode === 'before' ? at : at + 1;
    }

    void api
      .categoryMove(moved.id, parent, position)
      .then((next) => {
        mutated(next);
        void loadInference();
      })
      .catch(fail);
  }

  /** Dropping on the header puts a folder back at the top level. */
  function onHeaderPointerUp() {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    hover = null;
    setTimeout(() => (suppressClick = false), 250);
    void api
      .categoryMove(id, null, null)
      .then((next) => {
        mutated(next);
        void loadInference();
      })
      .catch(fail);
  }

  /** Where to draw the "insert here" line, if the drop is a reorder. */
  const dropLine = $derived.by(() => {
    if (!drag || !hover || hover.mode === 'into') return null;
    const box = drag.boxes.find((b) => b.id === hover!.id);
    if (!box) return null;
    return {
      left: box.left - drag.ox,
      width: box.width,
      top: box.top - drag.oy + (hover.mode === 'after' ? box.height : -1),
    };
  });

  function pick(id: string | null, label: string | null = null) {
    // The click that ends a drag is not a request to open anything.
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    onpick(id, label);
  }
</script>

<svelte:window onpointermove={onMove} onpointerup={onUp} />

{#snippet folderList()}
  {#if error}
    <p class="err">{error}</p>
  {/if}

  {#if creating !== undefined}
    <form
      class="cat-new"
      onsubmit={(e) => {
        e.preventDefault();
        void submitCreate();
      }}
    >
      <input
        bind:value={draft}
        placeholder="Name this folder"
        maxlength="40"
        onkeydown={(e) => e.key === 'Escape' && (creating = undefined)}
      />
      <button class="ok" type="submit" disabled={!draft.trim()}>Add</button>
    </form>
  {/if}

  <div class="rows">
    <div
      class="row all"
      class:on={active === null}
      role="button"
      tabindex="0"
      onclick={() => pick(null)}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick(null);
        }
      }}
    >
      <span class="name">All bookmarks</span>
      <span class="n">{formatCount(total)}</span>
    </div>

    <div
      class="row all"
      class:on={active === UNFILED_FILTER}
      role="button"
      tabindex="0"
      onclick={() => pick(UNFILED_FILTER, 'Unfiled')}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick(UNFILED_FILTER, 'Unfiled');
        }
      }}
    >
      <span class="name">Unfiled</span>
      <span class="n" class:zero={unfiled === 0}>{formatCount(unfiled)}</span>
    </div>

    {#if cats.length > 0}
      <div class="divider" role="separator"></div>
    {/if}

    {#each flat as r (r.cat.id)}
      {#if editing === r.cat.id}
        <form
          class="cat-edit"
          style="margin-left: {r.depth * 14}px"
          onsubmit={(e) => {
            e.preventDefault();
            void submitEdit();
          }}
        >
          <input
            class="edit-name"
            bind:value={editLabel}
            maxlength="40"
            placeholder="Name"
            onkeydown={(e) => e.key === 'Escape' && (editing = undefined)}
          />
          <input
            class="edit-criteria"
            bind:value={editCriteria}
            maxlength="400"
            placeholder="What belongs here (read by the classifier)"
            onkeydown={(e) => e.key === 'Escape' && (editing = undefined)}
          />
          <div class="edit-actions">
            <button class="ok" type="submit">Save</button>
            <button class="quiet" type="button" onclick={() => (editing = undefined)}>Cancel</button>
          </div>
        </form>
      {:else}
        <div
          class="row"
          class:on={active === r.cat.id}
          class:into={hover?.id === r.cat.id && hover.mode === 'into'}
          class:source={drag?.id === r.cat.id}
          class:drop-ready={!!draggingPost}
          class:drop-hover={!draggingPost?.overTab && draggingPost?.hoverId === r.cat.id}
          class:drop-flash={flashCat === r.cat.id}
          data-drop-category={r.cat.id}
          data-drop-category-label={r.cat.label}
          bind:this={rowEl[r.cat.id]}
          style="margin-left: {r.depth * 14}px"
          role="button"
          tabindex="0"
          title={r.cat.criteria || 'No description yet — double-click to add one'}
          onpointerdown={(e) => onDown(e, r.cat)}
          onclick={() => pick(r.cat.id, r.cat.label)}
          ondblclick={() => startEdit(r.cat)}
          onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              pick(r.cat.id, r.cat.label);
            }
            if (e.key === 'F2') startEdit(r.cat);
            if (e.key === 'Delete') void remove(r.cat.id);
          }}
        >
          {#if r.depth > 0}<span class="twig" aria-hidden="true"></span>{/if}
          {#if parentIds.has(r.cat.id)}
            <button
              type="button"
              class="chevron"
              class:open={!collapsedIds.has(r.cat.id)}
              title={collapsedIds.has(r.cat.id) ? 'Expand subfolders' : 'Collapse subfolders'}
              onclick={(e) => {
                e.stopPropagation();
                toggleCollapse(r.cat.id);
              }}
            >
              <Icon name="chevronRight" size={12} />
            </button>
          {/if}
          <span class="name">{r.cat.label}</span>
          {#if !draggingPost?.overTab && draggingPost?.hoverId === r.cat.id}
            <span class="drop-badge">
              {#if draggingPost.shiftKey && active && active !== UNFILED_FILTER && active !== r.cat.id}
                Move
              {:else if draggingPost.alreadyInHover}
                Tagged
              {:else}
                Add
              {/if}
            </span>
          {:else if r.cat.own > 0 && r.cat.total !== r.cat.own}
            <span class="n sub" title="{r.cat.own} here, {r.cat.total} including subfolders">
              {formatCount(r.cat.own)}/{formatCount(r.cat.total)}
            </span>
          {:else}
            <span class="n" class:zero={r.cat.total === 0}>{formatCount(r.cat.total)}</span>
          {/if}
          <button
            class="kill"
            class:armed={confirmDelete === r.cat.id}
            title={confirmDelete === r.cat.id ? 'Click again to delete, with its subfolders' : 'Delete'}
            onclick={(e) => {
              e.stopPropagation();
              void remove(r.cat.id);
            }}
          >
            {confirmDelete === r.cat.id ? 'Sure?' : '×'}
          </button>
        </div>
      {/if}
    {/each}
  </div>

  {#if cats.length >= 2 && !cats.some((c) => c.parentId)}
    <p class="hint">Drag one folder onto another to nest it.</p>
  {/if}

  <!-- Filing is the panel's job, so the control that fills the folders lives
       here rather than in Settings: you look at the empty folders, then press
       the button next to them. -->
  <div class="classify">
    {#if !infer}
      <p class="hint">No classifier configured.</p>
    {:else if !infer.hasKey}
      <button class="run" onclick={onsettings}>Add a key to file posts</button>
    {:else if running}
      <div class="bar" aria-hidden="true"><span style="width: {pct}%"></span></div>
      <div class="runrow">
        <span class="count">
          {#if progress}
            <span class="good">{progress.done - progress.failed} filed</span>
            /
            <span class:bad={progress.failed > 0}>{progress.failed} failed</span>
            <span class="of">of {progress.considered}</span>
          {:else}
            starting…
          {/if}
        </span>
        <button class="stop" onclick={stopClassify} disabled={stopping}>
          {stopping ? 'Stopping…' : 'Stop'}
        </button>
      </div>
    {:else}
      <div class="runrow">
        {#if infer.status.pending > 0}
          <button class="run" onclick={() => startClassify(false)}>
            File {take} post{take === 1 ? '' : 's'}
          </button>
          <!-- The cap is deliberately a control, not a constant: the first run
               should cost pennies, and "all" stays available once it is trusted. -->
          <select
            class="cap"
            bind:value={cap}
            aria-label="Posts per filing run"
            title="How many posts this run may send — newest first"
          >
            <option value={25}>25</option>
            <option value={100}>100</option>
            <option value={250}>250</option>
            <option value={500}>500</option>
            <option value={null}>all</option>
          </select>
        {:else}
          <button class="run quiet" onclick={() => startClassify(true)}>Re-file everything</button>
        {/if}
      </div>
      {#if infer.status.pending > 0 && take > 0}
        <p class="hint">
          ≈ {howLong} for {take} post{take === 1 ? '' : 's'} at {rpm}/min
        </p>
      {/if}
      {#if infer.status.pending > 0 && undefinedFolders > 0}
        <p class="hint">
          {undefinedFolders} folder{undefinedFolders === 1 ? ' has' : 's have'} no description.
          Double-click a folder to add one.
        </p>
      {/if}
      {#if infer.status.filed > 0}
        <div class="bulk-actions">
          {#if infer.status.pending > 0}
            <button class="again" onclick={() => startClassify(true)} title="Run filing again for every post">
              Re-file everything
            </button>
          {/if}
          <button
            class="again"
            onclick={unsortAll}
            disabled={clearing}
            title="Clear classifier filings and keep manual tags and folders"
          >
            {#if clearing}
              Clearing…
            {:else if clearArmed}
              Clear AI filings? Click again
            {:else}
              Clear AI filings
            {/if}
          </button>
        </div>
      {/if}
    {/if}
    {#if note}<p class="note">{note}</p>{/if}
  </div>
{/snippet}

<section class="panel" bind:this={panelEl}>
  <RailSection
    id="folder-list"
    title={running ? 'Filing posts…' : 'Folders'}
    icon="folder"
    bind:expanded
    {reveal}
    onHeaderRelease={onHeaderPointerUp}
    children={folderList}
  >
    {#snippet extra()}
      <button class="add" onclick={startCreate} title="New folder inside {labelOf(active)}" aria-label="New folder">+</button>
    {/snippet}
  </RailSection>

  {#if drag}
    <div
      class="ghost"
      style="left: {drag.x - drag.ox}px; top: {drag.y - drag.oy}px"
      aria-hidden="true"
    >
      {drag.label}
    </div>
    {#if dropLine}
      <div
        class="ins"
        style="left: {dropLine.left}px; top: {dropLine.top}px; width: {dropLine.width}px"
      ></div>
    {/if}
  {/if}
</section>

<style>
  .panel { position: relative; }

  .add {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font-size: 20px;
    line-height: 1;
    padding: 5px 9px;
    margin-right: 6px;
    border-radius: 9999px;
    cursor: pointer;
  }

  .add:hover {
    color: var(--text-primary);
    background: var(--bg-hover);
  }

  .err {
    margin: 0;
    color: #f4212e;
    font-size: 12px;
  }

  .rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 6px 0 10px;
    border-radius: 10px;
    color: var(--text-primary);
    font-size: 14px;
    cursor: default;
    user-select: none;
    touch-action: none;
  }

  .row:hover {
    background: var(--bg-hover);
  }

  .row.on {
    background: var(--bg-active);
    font-weight: 700;
  }

  /* While a row is being dragged, its resting copy recedes: the pill under the
     cursor is the real one. */
  .row.source {
    opacity: 0.4;
  }

  .row.into {
    background: var(--bg-active);
    box-shadow: inset 0 0 0 1px var(--accent);
  }

  .row.drop-ready {
    transition: background-color 100ms ease-out;
  }

  .row.drop-hover {
    background-color: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated));
  }

  .row.drop-flash {
    background-color: color-mix(in srgb, var(--repost) 12%, var(--bg-elevated));
  }

  .drop-badge {
    order: 1;
    font-size: 11px;
    font-weight: 700;
    color: var(--accent);
    white-space: nowrap;
  }

  .name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .n {
    order: 1;
    color: var(--text-secondary);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .n.zero {
    opacity: 0.8;
  }

  .n.sub {
    font-size: 11px;
  }

  .divider {
    height: 1px;
    background: var(--border);
    margin: 4px 6px;
  }

  .chevron {
    border: 0;
    background: none;
    padding: 2px;
    margin-left: -4px;
    color: var(--text-secondary);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
    cursor: pointer;
    flex: none;
    transition: transform 140ms ease, color 120ms ease;
  }

  .chevron.open {
    transform: rotate(90deg);
  }

  .chevron:hover {
    color: var(--text-primary);
    background: var(--bg-active);
  }

  .twig {
    width: 8px;
    height: 1px;
    background: var(--border);
    flex: none;
    margin-left: -2px;
  }

  /* The delete affordance stays out of the way until the row is hovered, and
     the second click is the confirmation — same two-step as Unpair. */
  .kill {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font-size: 14px;
    line-height: 1;
    padding: 2px 4px;
    border-radius: 6px;
    cursor: pointer;
    opacity: 0;
  }

  .row:not(.drop-ready):hover .kill,
  .kill:focus-visible,
  .kill.armed {
    opacity: 1;
  }

  .kill.armed {
    color: #f4212e;
    font-size: 11px;
  }

  .cat-new,
  .cat-edit {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .cat-new input,
  .cat-edit input {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--text-primary);
    padding: 6px 9px;
    font: inherit;
    font-size: 13px;
    min-width: 0;
  }

  .cat-new input {
    flex: 1;
  }

  .cat-edit {
    flex-direction: column;
    padding: 2px 0 4px;
  }

  .cat-edit .edit-criteria {
    font-size: 12px;
    color: var(--text-secondary);
  }

  .edit-actions {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  button.ok {
    border: 1px solid var(--border);
    background: transparent;
    color: inherit;
    border-radius: 9999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
  }

  button.ok:hover {
    background: var(--bg-hover);
  }

  button.ok:disabled {
    opacity: 0.4;
    cursor: default;
  }

  button.quiet {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font-size: 12px;
    cursor: pointer;
    padding: 4px 0;
  }

  .hint {
    margin: 0;
    color: var(--text-secondary);
    font-size: 12px;
    line-height: 16px;
  }

  /* ── drag feedback ────────────────────────────────────────────────────── */

  /* The thing in your hand: the row's own name, nothing else. */
  .ghost {
    position: absolute;
    z-index: 2;
    transform: translate(-50%, -50%);
    pointer-events: none;
    max-width: 220px;
    padding: 5px 10px;
    border-radius: 9999px;
    border: 1px solid var(--accent);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: 12px;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ins {
    position: absolute;
    height: 2px;
    background: var(--accent);
    border-radius: 2px;
  }

  /* ── classifier controls ───────────────────────────────────────────────── */

  .classify {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 4px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  .runrow {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .run {
    flex: 1;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-primary);
    border-radius: 9999px;
    padding: 8px 12px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
  }

  .run:hover {
    background: var(--bg-hover);
  }

  .cap {
    border: 1px solid var(--border);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    border-radius: 9999px;
    padding: 7px 6px;
    font: inherit;
    font-size: 12px;
    width: 66px;
    text-align: center;
  }

  .count .good {
    color: var(--text-primary);
  }

  .count .bad {
    color: var(--accent);
  }

  .count .of {
    color: var(--text-secondary);
  }

  .run.quiet {
    border-color: transparent;
    color: var(--text-secondary);
    font-weight: 400;
  }

  .again,
  .stop,
  .count {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font-size: 12px;
    padding: 0;
  }

  .again {
    text-align: left;
    text-decoration: underline;
    cursor: pointer;
    align-self: flex-start;
  }

  .bulk-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 16px;
    border-top: 1px solid var(--border);
    padding-top: 12px;
    margin-top: 4px;
  }

  .stop {
    margin-left: auto;
    cursor: pointer;
    text-decoration: underline;
  }

  .count {
    font-variant-numeric: tabular-nums;
  }

  .bar {
    height: 2px;
    background: var(--border);
    border-radius: 2px;
    overflow: hidden;
  }

  .bar span {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 220ms linear;
  }

  .note {
    margin: 0;
    color: var(--text-secondary);
    font-size: 11px;
    line-height: 1.4;
  }

  @media (prefers-reduced-motion: reduce) {
    .row,
    .ghost,
    .row.drop-ready {
      transition: none;
    }
    .row.drop-flash {
      animation: none;
    }
  }
</style>
