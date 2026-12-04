<script lang="ts">
  /**
   * Full-viewport image lightbox.
   *
   * Supports fit-to-screen viewing and a zoomed readable view (especially helpful
   * for tall text screenshots), multi-image Left/Right navigation, alt-text
   * caption, and Esc / backdrop close.
   */
  import type { LightboxItem } from './types';
  import { thumbFor } from './thumbs';
  import Icon from './Icon.svelte';

  interface Props {
    items: LightboxItem[];
    index: number;
    onClose: () => void;
    onOpenLink?: (url: string) => void;
  }

  let { items, index, onClose, onOpenLink }: Props = $props();

  let currentIndex = $state(0);
  let zoomed = $state(false);
  let dataUrl = $state<string | null>(null);

  $effect(() => {
    currentIndex = Math.max(0, Math.min(index, items.length - 1));
    zoomed = false;
  });

  const current = $derived(items[currentIndex] ?? items[0]);

  $effect(() => {
    const hash = current?.blob.hash;
    if (!hash) {
      dataUrl = null;
      return;
    }
    let alive = true;
    thumbFor(hash).then((val) => {
      if (alive) dataUrl = val;
    });
    return () => {
      alive = false;
    };
  });

  function step(delta: number) {
    if (items.length <= 1) return;
    currentIndex = (currentIndex + delta + items.length) % items.length;
    zoomed = false;
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      step(1);
    } else if (event.key.toLowerCase() === 'z') {
      event.preventDefault();
      zoomed = !zoomed;
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="lightbox"
  role="dialog"
  aria-modal="true"
  aria-label="Image viewer"
  tabindex="-1"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
  onkeydown={(e) => {
    if (e.key === 'Escape') onClose();
  }}
>
  <div class="topbar">
    <div class="left-info">
      {#if items.length > 1}
        <span class="counter">{currentIndex + 1} / {items.length}</span>
      {/if}
      {#if current?.kindLabel && current.kindLabel !== 'Photo'}
        <span class="kind-pill">{current.kindLabel} preview</span>
      {/if}
    </div>
    <div class="controls">
      <button
        type="button"
        class="tool-btn"
        onclick={() => (zoomed = !zoomed)}
        title={zoomed ? 'Fit to screen (Z)' : 'Zoom to full width (Z)'}
      >
        <Icon name={zoomed ? 'zoomOut' : 'zoomIn'} size={16} />
        <span>{zoomed ? 'Fit' : 'Zoom'}</span>
      </button>
      {#if current?.externalUrl}
        <button
          type="button"
          class="tool-btn"
          onclick={() => onOpenLink?.(current.externalUrl!)}
          title="Open post on X"
        >
          <Icon name="externalLink" size={14} />
          <span>Open on X</span>
        </button>
      {/if}
      <button type="button" class="close-btn" onclick={onClose} title="Close (Esc)">×</button>
    </div>
  </div>

  {#if items.length > 1}
    <button type="button" class="nav prev" onclick={() => step(-1)} title="Previous (←)">
      ‹
    </button>
    <button type="button" class="nav next" onclick={() => step(1)} title="Next (→)">
      ›
    </button>
  {/if}

  <div
    class="stage"
    class:zoomed
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}
  >
    {#if dataUrl}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <img
        src={dataUrl}
        alt={current.alt}
        class:zoomed
        onclick={(e) => {
          e.stopPropagation();
          zoomed = !zoomed;
        }}
        title={zoomed ? 'Click to fit screen' : 'Click to zoom in'}
      />
    {:else}
      <div class="loading">Loading image…</div>
    {/if}
  </div>

  {#if current?.caption || (current?.alt && current.alt !== 'Photo (no alt text)')}
    <div class="caption">{current.caption ?? current.alt}</div>
  {/if}
</div>

<style>
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0, 0, 0, 0.92);
    backdrop-filter: blur(4px);
    display: flex;
    flex-direction: column;
    color: #fff;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 18px;
    z-index: 2;
  }

  .left-info,
  .controls {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .counter,
  .kind-pill {
    font-size: 13px;
    font-weight: 700;
    padding: 4px 10px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
  }

  .tool-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
    border-radius: 9999px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .tool-btn:hover {
    background: rgba(255, 255, 255, 0.18);
  }

  .close-btn {
    border: 0;
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
    font-size: 22px;
    line-height: 1;
    width: 34px;
    height: 34px;
    border-radius: 9999px;
    cursor: pointer;
    display: grid;
    place-items: center;
  }

  .close-btn:hover {
    background: rgba(255, 255, 255, 0.22);
  }

  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 8px 56px 20px;
    overflow: hidden;
  }

  .stage.zoomed {
    display: block;
    overflow: auto;
    text-align: center;
    padding: 12px 24px 32px;
  }

  img {
    max-width: min(92vw, 1200px);
    max-height: 82vh;
    object-fit: contain;
    border-radius: 8px;
    cursor: zoom-in;
    user-select: none;
  }

  img.zoomed {
    width: min(92vw, 940px);
    max-width: none;
    max-height: none;
    height: auto;
    cursor: zoom-out;
  }

  .nav {
    position: fixed;
    top: 50%;
    transform: translateY(-50%);
    z-index: 3;
    border: 0;
    width: 42px;
    height: 42px;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.14);
    color: #fff;
    font-size: 26px;
    line-height: 1;
    cursor: pointer;
    display: grid;
    place-items: center;
  }

  .nav:hover {
    background: rgba(255, 255, 255, 0.26);
  }

  .nav.prev {
    left: 16px;
  }

  .nav.next {
    right: 16px;
  }

  .caption {
    padding: 10px 24px 16px;
    text-align: center;
    font-size: 13px;
    line-height: 18px;
    color: rgba(255, 255, 255, 0.85);
    max-width: 780px;
    margin: 0 auto;
  }

  .loading {
    font-size: 14px;
    color: rgba(255, 255, 255, 0.7);
  }
</style>
