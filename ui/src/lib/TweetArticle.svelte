<script lang="ts">
  /**
   * An X Article card inside a timeline or quoted tweet.
   *
   * Shows the archived cover image (when captured), the Article badge + save
   * status (full offline body vs timeline preview), bold title, and excerpt.
   * Clicking opens the built-in reader modal.
   */
  import type { Article } from './types';
  import Thumb from './Thumb.svelte';
  import Icon from './Icon.svelte';

  interface Props {
    article: Article;
    compact?: boolean;
    onOpen?: (article: Article) => void;
  }

  let { article, compact = false, onOpen }: Props = $props();

  const coverRatio = $derived(
    article.coverWidth && article.coverHeight && article.coverWidth > 0 && article.coverHeight > 0
      ? `${article.coverWidth} / ${article.coverHeight}`
      : '2.5 / 1',
  );

  function handleOpen(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    onOpen?.(article);
  }
</script>

<div
  class="article-card"
  class:compact
  role="button"
  tabindex="0"
  onclick={handleOpen}
  onkeydown={(e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      onOpen?.(article);
    }
  }}
>
  {#if article.coverBlob}
    <div class="cover" style="aspect-ratio: {coverRatio};">
      <Thumb blob={article.coverBlob} alt={article.title || 'Article cover'} />
    </div>
  {:else if article.coverUrl}
    <div class="cover placeholder" style="aspect-ratio: {coverRatio};">
      <Icon name="article" size={compact ? 22 : 28} />
      <span>Cover image · not archived yet</span>
    </div>
  {/if}

  <div class="body">
    <div class="kicker">
      <span class="badge">
        <Icon name="article" size={13} />
        Article
      </span>
      <span class="state" class:saved={article.hasFullBody}>
        {article.hasFullBody ? 'Saved offline' : 'Preview'}
      </span>
    </div>
    {#if article.title}
      <h4 class="title">{article.title}</h4>
    {/if}
    {#if article.previewText}
      <p class="preview">{article.previewText}</p>
    {/if}
  </div>
</div>

<style>
  .article-card {
    margin-top: 10px;
    border: 1px solid var(--border);
    border-radius: 16px;
    overflow: hidden;
    background: var(--bg);
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
  }

  .article-card:hover {
    background: var(--bg-hover);
  }

  .cover {
    position: relative;
    width: 100%;
    max-height: 260px;
    background: var(--bg-elevated);
    border-bottom: 1px solid var(--border);
    overflow: hidden;
  }

  .article-card.compact .cover {
    max-height: 170px;
  }

  .cover.placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    color: var(--text-secondary);
    font-size: 12px;
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
  }

  .article-card.compact .body {
    padding: 10px 12px;
    gap: 4px;
  }

  .kicker {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    line-height: 16px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text-secondary);
    font-weight: 700;
    letter-spacing: 0.01em;
  }

  .state {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 9999px;
    border: 1px solid var(--border);
    color: var(--text-secondary);
  }

  .state.saved {
    border-color: color-mix(in srgb, var(--repost) 45%, var(--border));
    background: color-mix(in srgb, var(--repost) 12%, transparent);
    color: var(--repost);
  }

  .title {
    margin: 0;
    font-size: 17px;
    line-height: 22px;
    font-weight: 800;
    color: var(--text-primary);
  }

  .article-card.compact .title {
    font-size: 15px;
    line-height: 20px;
  }

  .preview {
    margin: 0;
    font-size: 14px;
    line-height: 19px;
    color: var(--text-secondary);
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
  }

  .article-card.compact .preview {
    font-size: 13px;
    line-height: 18px;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
</style>
