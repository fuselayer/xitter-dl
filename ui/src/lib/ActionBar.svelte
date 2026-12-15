<script lang="ts">
  import Icon from './Icon.svelte';
  import { formatCount } from './format';
  import type { Metrics } from './types';

  interface Props {
    metrics: Metrics;
    onRemoveBookmark?: () => void;
  }

  let { metrics, onRemoveBookmark }: Props = $props();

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

  {#if onRemoveBookmark}
    <button class="saved" onclick={onRemoveBookmark} title="Remove bookmark from this device" aria-label="Remove bookmark from this device">
      <Icon name="bookmarkFilled" />
    </button>
  {/if}
</div>

<style>
  .actions {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr)) auto;
    align-items: center;
    margin: 8px -8px -6px 0;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    line-height: 16px;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .saved {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    color: var(--accent);
    border-radius: 50%;
  }

  .saved:hover, .saved:focus-visible { background: color-mix(in srgb, var(--accent) 12%, transparent); }

  @container (max-width: 350px) {
    .group { font-size: 12px; gap: 4px; }
  }

  @container (max-width: 298px) {
    .group {
      display: grid;
      justify-items: center;
      grid-template-rows: 24px 14px;
      gap: 0;
      font-size: 11px;
    }
    .saved { align-self: start; height: 24px; }
  }
</style>
