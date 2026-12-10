<script lang="ts">
  /**
   * The folder strip, where X puts its tabs.
   *
   * Folders are a place you *are*, not a command you run: the strip is always
   * visible above the feed, the open one is bold with the accent underline, and
   * clicking a name is a filter change. The right-rail panel keeps the editing
   * — nesting, renaming, deleting, filing — because that is the part that needs
   * a tree and a drag target.
   *
   * ## Top-level only, plus wherever you are
   *
   * A tab strip cannot indent, so it shows top-level folders; a parent already
   * includes everything filed in its children. When a child is open (chosen in
   * the rail), it gets a tab of its own at the end — otherwise the strip would
   * claim nothing is selected while the feed shows a folder.
   */
  import { UNFILED_FILTER, type Category } from './types';
  import * as api from './api';
  import { activePostDrag, flashedCategory } from './postDrag.svelte';

  interface Props {
    active: string | null;
    /** Bumped by the rail panel after any edit, so the strip re-reads. */
    revision: number;
    unfiled?: number;
    onpick: (id: string | null, label: string | null) => void;
    /** "New folder" — the strip's `+` opens the same form as the rail's. */
    onadd: () => void;
  }

  let { active, revision, unfiled = 0, onpick, onadd }: Props = $props();

  let cats = $state<Category[]>([]);
  let strip = $state<HTMLElement | null>(null);
  let canLeft = $state(false);
  let canRight = $state(false);
  const tabs: Record<string, HTMLButtonElement> = {};

  function updateFade() {
    if (!strip) {
      canLeft = false;
      canRight = false;
      return;
    }
    canLeft = strip.scrollLeft > 4;
    canRight = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4;
  }

  $effect(() => {
    const el = strip;
    if (!el) return;
    void cats;
    void active;
    void unfiled;
    updateFade();
    const ro = new ResizeObserver(updateFade);
    ro.observe(el);
    return () => ro.disconnect();
  });

  function onWheel(event: WheelEvent) {
    if (!strip) return;
    if (strip.scrollWidth <= strip.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
      updateFade();
    }
  }

  $effect(() => {
    void revision;
    let alive = true;
    api
      .categoriesList()
      .then((list) => alive && (cats = list))
      .catch(() => {
        /* a strip is not worth an error banner; the panel reports */
      });
    return () => {
      alive = false;
    };
  });

  const roots = $derived(
    cats.filter((c) => !c.parentId).sort((a, b) => a.position - b.position),
  );
  const current = $derived(
    active && active !== UNFILED_FILTER ? (cats.find((c) => c.id === active) ?? null) : null,
  );
  /** A nested folder, shown as a trailing tab while it is the open one. */
  const nested = $derived(current && current.parentId ? current : null);
  const draggingPost = $derived(activePostDrag());
  const flashCat = $derived(flashedCategory());

  // Keep the open tab reachable without touching vertical scroll: a plain
  // `scrollIntoView` would also scroll the feed, which is not what changed.
  $effect(() => {
    const id = active;
    if (!id || !strip) return;
    const el = tabs[id];
    if (!el) return;
    const box = strip.getBoundingClientRect();
    const me = el.getBoundingClientRect();
    if (me.left < box.left) strip.scrollLeft += me.left - box.left - 16;
    else if (me.right > box.right) strip.scrollLeft += me.right - box.right + 16;
    updateFade();
  });

  function choose(id: string | null, label: string | null) {
    onpick(id, label);
  }
</script>

<div class="tabs-wrap">
  <nav
    class="tabs"
    class:fade-left={canLeft && !canRight}
    class:fade-right={!canLeft && canRight}
    class:fade-both={canLeft && canRight}
    bind:this={strip}
    onscroll={updateFade}
    onwheel={onWheel}
    aria-label="Folders"
  >
    <button
      class="tab"
      class:on={active === null}
      aria-current={active === null ? 'page' : undefined}
      onclick={() => choose(null, null)}
    >
      All bookmarks
    </button>

    {#if unfiled > 0 || active === UNFILED_FILTER}
      <button
        class="tab"
        class:on={active === UNFILED_FILTER}
        aria-current={active === UNFILED_FILTER ? 'page' : undefined}
        bind:this={tabs[UNFILED_FILTER]}
        onclick={() => choose(UNFILED_FILTER, 'Unfiled')}
      >
        Unfiled
      </button>
    {/if}

    {#each roots as cat (cat.id)}
      <button
        class="tab"
        class:on={active === cat.id}
        class:drop-hover={draggingPost?.hoverId === cat.id}
        class:drop-flash={flashCat === cat.id}
        data-drop-category={cat.id}
        data-drop-category-label={cat.label}
        aria-current={active === cat.id ? 'page' : undefined}
        bind:this={tabs[cat.id]}
        onclick={() => choose(cat.id, cat.label)}
      >
        {cat.label}
      </button>
    {/each}

    {#if nested}
      <button
        class="tab"
        class:on={true}
        class:drop-hover={draggingPost?.hoverId === nested.id}
        class:drop-flash={flashCat === nested.id}
        data-drop-category={nested.id}
        data-drop-category-label={nested.label}
        aria-current="page"
        bind:this={tabs[nested.id]}
        onclick={() => choose(nested.id, nested.label)}
      >
        {nested.label}
      </button>
    {/if}
  </nav>

  <button class="add" onclick={onadd} title="New folder" aria-label="New folder">+</button>
</div>

<style>
  .tabs-wrap {
    display: flex;
    align-items: stretch;
    border-bottom: 1px solid var(--border);
    padding-right: 10px;
  }

  .tabs {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: stretch;
    gap: 26px;
    padding: 0 16px;
    overflow-x: auto;
    overscroll-behavior-x: contain;
    scrollbar-width: none;
  }

  .tabs.fade-right {
    mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 28px), transparent 100%);
  }

  .tabs.fade-left {
    mask-image: linear-gradient(to right, transparent 0%, #000 28px, #000 100%);
  }

  .tabs.fade-both {
    mask-image: linear-gradient(
      to right,
      transparent 0%,
      #000 28px,
      #000 calc(100% - 28px),
      transparent 100%
    );
  }

  .tabs::-webkit-scrollbar {
    display: none;
  }

  .tab {
    position: relative;
    border: 0;
    background: none;
    font: inherit;
    font-size: 15px;
    line-height: 20px;
    font-weight: 500;
    color: var(--text-secondary);
    padding: 15px 0 14px;
    white-space: nowrap;
    cursor: pointer;
    flex: none;
    transition:
      color 130ms ease,
      transform 160ms cubic-bezier(0.22, 1.35, 0.36, 1);
  }

  .tab:hover {
    color: var(--text-primary);
  }

  .tab.on {
    color: var(--text-primary);
    font-weight: 800;
  }

  .tab.drop-hover {
    color: var(--accent);
    transform: translateY(-1px) scale(1.06);
  }

  .tab.drop-flash {
    color: var(--repost);
    animation: tab-catch 360ms cubic-bezier(0.22, 1.4, 0.36, 1);
  }

  @keyframes tab-catch {
    0% {
      transform: scale(1.08);
    }
    45% {
      transform: scale(0.96);
    }
    100% {
      transform: scale(1);
    }
  }

  /* X's indicator: a short rounded bar under the word, not a full-width rule. */
  .tab.on::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 4px;
    border-radius: 9999px;
    background: var(--accent);
  }

  .add {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: 19px;
    line-height: 1;
    padding: 0 6px;
    cursor: pointer;
    flex: none;
    align-self: center;
  }

  .add:hover {
    color: var(--text-primary);
  }
</style>
