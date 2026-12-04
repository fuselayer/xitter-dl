<script lang="ts">
  /**
   * The ctrl-click tagger.
   *
   * One post, one folder — the same tree the classifier files into, so a
   * manual choice lands where a run would have put it and the folder's tab
   * count moves immediately. Typing filters; typing a name that does not
   * exist yet offers to create it at the root.
   */
  import { onMount, tick } from 'svelte';
  import type { Category, PostView } from './types';
  import * as api from './api';

  interface Props {
    post: PostView;
    onClose: () => void;
    onFiled: (view: PostView) => void;
  }

  let { post, onClose, onFiled }: Props = $props();

  let categories = $state<Category[]>([]);
  let query = $state('');
  let cursor = $state(0);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let field = $state<HTMLInputElement | undefined>(undefined);

  onMount(async () => {
    try {
      categories = await api.categoriesList();
    } catch (e) {
      error = String(e);
    }
    await tick();
    field?.focus();
  });

  /** Depth-first over the tree, carrying the full path for each folder. */
  const ordered = $derived.by(() => {
    const children = new Map<string | null, Category[]>();
    for (const c of categories) {
      const bucket = children.get(c.parentId);
      if (bucket) bucket.push(c);
      else children.set(c.parentId, [c]);
    }
    for (const bucket of children.values()) {
      bucket.sort((a, b) => a.position - b.position || a.label.localeCompare(b.label));
    }
    const out: { cat: Category; path: string; parentPath: string; depth: number }[] = [];
    const walk = (parent: string | null, prefix: string, depth: number) => {
      for (const cat of children.get(parent) ?? []) {
        const path = prefix ? `${prefix} / ${cat.label}` : cat.label;
        out.push({ cat, path, parentPath: prefix, depth });
        walk(cat.id, path, depth + 1);
      }
    };
    walk(null, '', 0);
    return out;
  });

  const rows = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter((row) => row.path.toLowerCase().includes(q));
  });

  // A name that no folder carries can be made. Compared on the label, because
  // that is what the person typed; two folders may legally share a label under
  // different parents, so a match anywhere is enough to mean "you meant this".
  const canCreate = $derived.by(() => {
    const q = query.trim();
    if (!q) return false;
    return !ordered.some((row) => row.cat.label.toLowerCase() === q.toLowerCase());
  });

  $effect(() => {
    void query;
    cursor = 0;
  });

  async function choose(cat: Category) {
    if (busy) return;
    busy = true;
    error = null;
    try {
      onFiled(await api.filePost(post.id, cat.id));
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }

  async function create() {
    const label = query.trim();
    if (!label || busy) return;
    busy = true;
    error = null;
    try {
      const next = await api.categoryCreate(null, label);
      const made = next.find(
        (c) => c.parentId === null && c.label.trim().toLowerCase() === label.toLowerCase(),
      );
      if (!made) throw new Error('the folder was not created');
      onFiled(await api.filePost(post.id, made.id));
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }

  async function clearFiling() {
    if (busy) return;
    busy = true;
    error = null;
    try {
      onFiled(await api.unfilePost(post.id));
    } catch (e) {
      error = String(e);
    } finally {
      busy = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      cursor = Math.min(cursor + 1, Math.max(rows.length - 1, 0));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      cursor = Math.max(cursor - 1, 0);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (rows[cursor]) void choose(rows[cursor].cat);
      else if (canCreate) void create();
    }
  }

  function onWindowKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  }

  const filing = $derived(post.filed);
  const excerpt = $derived(
    post.text.replace(/\s+/g, ' ').trim().slice(0, 96) || 'this post',
  );
</script>

<svelte:window onkeydown={onWindowKey} />

<div class="backdrop">
  <!-- A real button under the panel: clicking outside closes, and a screen
       reader gets a named control instead of a div with a handler. -->
  <button class="scrim" type="button" aria-label="Close" onclick={onClose}></button>
  <div class="panel" role="dialog" aria-modal="true" aria-label="File this post into a folder">
    <header>
      <p class="kicker">File into a folder</p>
      <p class="context"><span class="who">@{post.author.handle}</span> · {excerpt}</p>
    </header>

    <input
      bind:this={field}
      bind:value={query}
      class="field"
      type="text"
      autocomplete="off"
      spellcheck="false"
      placeholder="Pick a folder, or type a new one"
      onkeydown={onKey}
    />

    <div class="list" role="listbox" aria-label="Folders">
      {#each rows as row, i (row.cat.id)}
        <button
          type="button"
          class="option"
          class:current={filing?.categoryId === row.cat.id}
          class:active={i === cursor}
          role="option"
          aria-selected={i === cursor}
          style={`padding-left: ${10 + row.depth * 14}px`}
          onmouseenter={() => (cursor = i)}
          onclick={() => void choose(row.cat)}
          disabled={busy}
        >
          <span class="label">{row.cat.label}</span>
          {#if row.parentPath}<span class="parent">{row.parentPath}</span>{/if}
          {#if row.cat.own > 0}<span class="count">{row.cat.own}</span>{/if}
        </button>
      {:else}
        <p class="none">
          {#if canCreate}
            No folder called that yet.
          {:else}
            No folder matches “{query.trim()}”.
          {/if}
        </p>
      {/each}

      {#if canCreate}
        <button
          type="button"
          class="option create"
          class:active={rows.length === 0}
          onclick={() => void create()}
          disabled={busy}
        >
          Create “{query.trim()}”
        </button>
      {/if}
    </div>

    {#if filing}
      <p class="state">
        Currently in <strong>{filing.path}</strong>{#if filing.manual} (filed by you){/if}.
      </p>
    {/if}

    {#if error}
      <p class="error">{error}</p>
    {/if}

    <footer>
      {#if filing}
        <button type="button" class="clear" onclick={() => void clearFiling()} disabled={busy}>
          Remove from folder
        </button>
      {:else}
        <span></span>
      {/if}
      <span class="hint">↑↓ to move · Enter to file · Esc to close</span>
    </footer>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 12vh 16px 16px;
    background: var(--overlay);
  }

  .scrim {
    position: absolute;
    inset: 0;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: default;
  }

  .panel {
    position: relative;
    width: min(520px, 100%);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px;
    box-shadow: 0 18px 48px rgb(0 0 0 / 32%);
  }

  .kicker {
    margin: 0;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-secondary);
  }

  .context {
    margin: 4px 0 12px;
    font-size: 13px;
    line-height: 18px;
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .who {
    color: var(--text-primary);
  }

  .field {
    width: 100%;
    box-sizing: border-box;
    padding: 10px 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    font: inherit;
    font-size: 14px;
    color: var(--text-primary);
  }

  .field:focus {
    outline: none;
    border-color: var(--accent);
  }

  .list {
    margin-top: 10px;
    max-height: 320px;
    overflow-y: auto;
  }

  .option {
    display: flex;
    align-items: baseline;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border: 0;
    border-left: 4px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--text-primary);
    font: inherit;
    font-size: 14px;
    text-align: left;
    cursor: pointer;
  }

  .option.active {
    background: var(--bg-hover);
  }

  .option.current {
    border-left-color: var(--accent);
  }

  .option:disabled {
    cursor: default;
  }

  .label {
    min-width: 0;
  }

  .parent,
  .count {
    font-size: 12px;
    color: var(--text-secondary);
  }

  .parent {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .count {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
  }

  .none {
    margin: 6px 10px;
    font-size: 13px;
    color: var(--text-secondary);
  }

  .create {
    color: var(--accent);
  }

  .state,
  .error {
    margin: 10px 0 0;
    font-size: 12px;
    line-height: 16px;
    color: var(--text-secondary);
  }

  .state strong {
    font-weight: 600;
    color: var(--text-primary);
  }

  .error {
    color: var(--like);
  }

  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 12px;
  }

  .clear {
    border: 0;
    padding: 0;
    background: none;
    color: var(--text-secondary);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }

  .clear:hover {
    color: var(--text-primary);
  }

  .hint {
    margin-left: auto;
    font-size: 11px;
    color: var(--text-secondary);
  }
</style>
