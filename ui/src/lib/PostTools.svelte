<script lang="ts">
  import { onDestroy } from 'svelte';
  import Icon from './Icon.svelte';
  import { tweetUrl } from './api';

  interface Props {
    id: string;
    handle: string;
    filedCount: number;
    onTag?: () => void;
    onOpenLink?: (url: string) => void;
  }

  let { id, handle, filedCount, onTag, onOpenLink }: Props = $props();
  const permalink = $derived(tweetUrl(handle, id));
  let result = $state<'copied' | 'failed' | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(timer));

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(permalink);
      result = 'copied';
    } catch {
      result = 'failed';
    }
    clearTimeout(timer);
    timer = setTimeout(() => (result = null), 1600);
  }
</script>

<div class="post-tools" role="group" aria-label="Post actions">
  {#if onTag}
    <button
      class:marked={filedCount > 0}
      onclick={onTag}
      title={filedCount ? `Filed in ${filedCount} — edit folders` : 'File into folders (Ctrl+click)'}
      aria-label={`Edit folders (${filedCount} filed)`}
    >
      <Icon name="folder" />
    </button>
  {/if}
  <button
    class:success={result === 'copied'}
    onclick={copyLink}
    title="Copy link to this post"
    aria-label="Copy link"
  >
    <Icon name={result === 'copied' ? 'check' : 'link'} />
  </button>
  <button onclick={() => onOpenLink?.(permalink)} title="Open on X in your browser" aria-label="Open on X">
    <Icon name="externalLink" />
  </button>
  <span class="feedback" role="status">{result === 'copied' ? 'Link copied' : result === 'failed' ? 'Couldn’t copy link' : ''}</span>
</div>

<style>
  .post-tools {
    position: relative;
    display: flex;
    align-items: center;
    flex: none;
    gap: 4px;
    margin: -4px -7px 0 auto;
    padding-left: 6px;
  }

  button {
    display: grid;
    place-items: center;
    width: 32px;
    height: 26px;
    border-radius: 999px;
    color: var(--text-secondary);
  }

  button.marked, button:hover, button:focus-visible { color: var(--accent); }
  button:hover, button:focus-visible { background: color-mix(in srgb, var(--accent) 12%, transparent); }
  button.success { color: var(--repost); }

  .feedback:not(:empty) {
    position: absolute;
    z-index: 1;
    top: calc(100% + 4px);
    right: 5px;
    white-space: nowrap;
    padding: 4px 9px;
    border-radius: 6px;
    background: var(--text-primary);
    color: var(--bg);
    font-size: 12px;
    font-weight: 600;
    pointer-events: none;
  }

  @container (max-width: 390px) {
    .post-tools { gap: 0; padding-left: 2px; }
    button { width: 28px; }
  }
</style>
