<script lang="ts">
  /** Engagement counts come from the capture. The bookmark ribbon acts on the local library. */
  import Icon from './Icon.svelte';
  import { formatCount } from './format';
  import { tweetUrl } from './api';
  import type { Metrics } from './types';

  interface Props {
    metrics: Metrics;
    handle: string;
    id: string;
    filedCount?: number;
    onOpenLink?: (url: string) => void;
    onTag?: () => void;
    onRemoveBookmark?: () => void;
  }

  let { metrics, handle, id, filedCount = 0, onOpenLink, onTag, onRemoveBookmark }: Props = $props();

  const permalink = $derived(tweetUrl(handle, id));

  let copied = $state(false);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(permalink);
      copied = true;
      setTimeout(() => (copied = false), 1600);
    } catch {
      // Clipboard access can be denied; fall back to handing it outward so the
      // user still gets the link rather than a silent failure.
      onOpenLink?.(permalink);
    }
  }

  const counts = $derived([
    { icon: 'reply', label: 'Replies', value: metrics.replies },
    { icon: 'repost', label: 'Reposts', value: metrics.reposts },
    { icon: 'like', label: 'Likes', value: metrics.likes },
    { icon: 'views', label: 'Views', value: metrics.views },
  ] as const);
</script>

<div class="actions">
  {#each counts as count}
    {@const description = count.label + ' · ' + (count.value?.toLocaleString() ?? 'Hidden')}
    <div class="group static" role="img" aria-label={description} title={description}>
      <Icon name={count.icon} />
      <span class="count">{formatCount(count.value)}</span>
    </div>
  {/each}

  <div class="controls">
    {#if onTag}
      <button
        class="group live"
        class:tagged={filedCount > 0}
        onclick={onTag}
        title={filedCount ? `Filed in ${filedCount} — edit folders` : 'Tag / file into folders (Ctrl+click)'}
        aria-label={`Edit folders (${filedCount} filed)`}
      >
        <span class="pill"><Icon name="folder" /></span>
      </button>
    {/if}

    {#if onRemoveBookmark}
      <button
        class="group live saved"
        onclick={onRemoveBookmark}
        title="Remove bookmark from this device"
        aria-label="Remove bookmark from this device"
      >
        <span class="pill"><Icon name="bookmarkFilled" /></span>
      </button>
    {/if}

    <button class="group live" onclick={copyLink} title="Copy link to this post">
      <span class="pill"><Icon name="share" /></span>
      {#if copied}<span class="confirmed" role="status">Copied</span>{/if}
    </button>

    <button
      class="group live"
      onclick={() => onOpenLink?.(permalink)}
      title="Open on X in your browser"
    >
      <span class="pill"><Icon name="externalLink" /></span>
    </button>
  </div>
</div>

<style>
  .actions {
    container-type: inline-size;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr)) auto;
    align-items: center;
    margin: 8px -8px -6px 0;
  }

  .controls {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--text-secondary);
    font-size: 13px;
    line-height: 16px;
  }

  .pill {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 9999px;
  }

  /* Read-only actions: correct at rest, inert on hover. */
  .static {
    cursor: default;
  }

  .live {
    position: relative;
    cursor: pointer;
  }

  .live:hover {
    color: var(--accent);
  }

  .live:hover .pill {
    background: rgba(29, 155, 240, 0.1);
  }

  .live.tagged, .live.saved {
    color: var(--accent);
  }

  .count {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .confirmed {
    position: absolute;
    bottom: 100%;
    left: 50%;
    transform: translateX(-50%);
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--text-primary);
    color: var(--bg);
    pointer-events: none;
  }

  @container (max-width: 440px) {
    .controls { gap: 0; }
    .pill { width: 30px; }
    .group { gap: 4px; font-size: 12px; }
  }

  @container (max-width: 376px) {
    .static {
      display: grid;
      grid-template-rows: 24px 14px;
      justify-items: center;
      gap: 0;
      font-size: 11px;
      line-height: 14px;
    }
    .controls { align-self: start; }
    .pill { width: 28px; height: 24px; }
  }
</style>
