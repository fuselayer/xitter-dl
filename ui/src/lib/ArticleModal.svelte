<script lang="ts">
  /**
   * Full X Article reader modal.
   *
   * Renders full Draft.js `content_state` blocks when archived, or displays the
   * preview excerpt with a direct button to open the article on X so the
   * passive userscript captures and upgrades it in place.
   */
  import type { Article, ArticleBlock, ArticleSpan, LightboxItem, Tweet } from './types';
  import Avatar from './Avatar.svelte';
  import Verified from './Verified.svelte';
  import Thumb from './Thumb.svelte';
  import Icon from './Icon.svelte';
  import TweetText from './TweetText.svelte';
  import TweetMedia from './TweetMedia.svelte';
  import { formatCount, formatDetailTimestamp, formatShortTimestamp } from './format';

  interface Props {
    tweet: Tweet;
    article: Article;
    lightboxOpen?: boolean;
    onClose: () => void;
    onOpenLink?: (url: string) => void;
    onOpenMedia?: (items: LightboxItem[], index: number) => void;
  }

  let {
    tweet,
    article,
    lightboxOpen = false,
    onClose,
    onOpenLink,
    onOpenMedia,
  }: Props = $props();

  const xPostUrl = $derived(`https://x.com/${tweet.author.handle}/status/${tweet.id}`);
  const openUrl = $derived(article.url ?? xPostUrl);

  type DisplayNode =
    | { kind: 'block'; block: ArticleBlock }
    | { kind: 'list'; ordered: boolean; items: ArticleBlock[] };

  const nodes = $derived.by((): DisplayNode[] => {
    const out: DisplayNode[] = [];
    for (const block of article.blocks) {
      if (block.kind === 'bulletItem' || block.kind === 'orderedItem') {
        const ordered = block.kind === 'orderedItem';
        const last = out[out.length - 1];
        if (last && last.kind === 'list' && last.ordered === ordered) {
          last.items.push(block);
        } else {
          out.push({ kind: 'list', ordered, items: [block] });
        }
      } else {
        out.push({ kind: 'block', block });
      }
    }
    return out;
  });

  const plainParagraphs = $derived.by(() => {
    if (article.blocks.length > 0 || !article.plainText) return [];
    return article.plainText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
  });

  const gallery = $derived.by((): LightboxItem[] => {
    const items: LightboxItem[] = [];
    if (article.coverBlob) {
      items.push({
        blob: article.coverBlob,
        alt: article.title || 'Article cover',
        width: article.coverWidth,
        height: article.coverHeight,
      });
    }
    for (const b of article.blocks) {
      if (b.kind === 'image' && b.mediaBlob) {
        items.push({
          blob: b.mediaBlob,
          alt: b.caption || article.title || 'Article image',
          caption: b.caption,
          width: b.mediaWidth,
          height: b.mediaHeight,
        });
      }
    }
    return items;
  });

  function openGalleryFor(blobHash: string) {
    if (!onOpenMedia || gallery.length === 0) return;
    const idx = gallery.findIndex((g) => g.blob.hash === blobHash);
    onOpenMedia(gallery, idx >= 0 ? idx : 0);
  }

  function onKeydown(event: KeyboardEvent) {
    if (lightboxOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="backdrop"
  role="dialog"
  aria-modal="true"
  aria-label={article.title || 'Article'}
  tabindex="-1"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
  onkeydown={(e) => {
    if (e.key === 'Escape' && !lightboxOpen) onClose();
  }}
>
  <article class="sheet">
    <header class="head">
      <div class="author">
        <Avatar
          name={tweet.author.name}
          handle={tweet.author.handle}
          size={36}
          blob={tweet.author.avatarBlob}
          shape={tweet.author.avatarShape}
        />
        <div class="who">
          <div class="nameline">
            <span class="name">{tweet.author.name}</span>
            <Verified verified={tweet.author.verified} blue={tweet.author.blueVerified} size={15} />
          </div>
          <div class="subline">
            <span>@{tweet.author.handle}</span>
            {#if tweet.createdAt}
              <span class="dot-sep"></span>
              <span>{formatDetailTimestamp(tweet.createdAt)}</span>
            {/if}
          </div>
        </div>
      </div>

      <div class="head-actions">
        <button
          type="button"
          class="open-x"
          onclick={() => onOpenLink?.(openUrl)}
          title="Open article on X"
        >
          <Icon name="externalLink" size={14} />
          <span>Open on X</span>
        </button>
        <button type="button" class="close-btn" onclick={onClose} title="Close">×</button>
      </div>
    </header>

    <div class="content scroll">
      {#if article.coverBlob}
        <button
          type="button"
          class="cover-btn"
          style={article.coverWidth && article.coverHeight
            ? `aspect-ratio: ${article.coverWidth} / ${article.coverHeight};`
            : 'aspect-ratio: 2.5 / 1;'}
          onclick={() => article.coverBlob && openGalleryFor(article.coverBlob.hash)}
          title="Click to inspect cover image"
        >
          <Thumb blob={article.coverBlob} alt={article.title || 'Article cover'} />
        </button>
      {/if}

      <h1 class="title">{article.title || 'Article'}</h1>

      {#if article.hasFullBody}
        {#if nodes.length > 0}
          <div class="prose">
            {#each nodes as node, idx (idx)}
              {#if node.kind === 'list'}
                {#if node.ordered}
                  <ol>
                    {#each node.items as item, li (li)}
                      <li>{@render spanList(item.spans, item.text)}</li>
                    {/each}
                  </ol>
                {:else}
                  <ul>
                    {#each node.items as item, li (li)}
                      <li>{@render spanList(item.spans, item.text)}</li>
                    {/each}
                  </ul>
                {/if}
              {:else if node.block.kind === 'heading1'}
                <h2>{@render spanList(node.block.spans, node.block.text)}</h2>
              {:else if node.block.kind === 'heading2'}
                <h3>{@render spanList(node.block.spans, node.block.text)}</h3>
              {:else if node.block.kind === 'heading3'}
                <h4>{@render spanList(node.block.spans, node.block.text)}</h4>
              {:else if node.block.kind === 'blockquote'}
                <blockquote>{@render spanList(node.block.spans, node.block.text)}</blockquote>
              {:else if node.block.kind === 'code'}
                <div class="code-wrap">
                  {#if node.block.language}
                    <div class="code-lang">{node.block.language}</div>
                  {/if}
                  <pre><code>{node.block.text}</code></pre>
                </div>
              {:else if node.block.kind === 'divider'}
                <hr />
              {:else if node.block.kind === 'image'}
                <figure class="figure">
                  {#if node.block.mediaBlob}
                    <button
                      type="button"
                      class="fig-btn"
                      style={node.block.mediaWidth && node.block.mediaHeight
                        ? `aspect-ratio: ${node.block.mediaWidth} / ${node.block.mediaHeight};`
                        : ''}
                      onclick={() =>
                        node.block.mediaBlob && openGalleryFor(node.block.mediaBlob.hash)}
                    >
                      <Thumb
                        blob={node.block.mediaBlob}
                        alt={node.block.caption || 'Article figure'}
                      />
                    </button>
                  {:else}
                    <div class="fig-missing">Inline image · open article on X to archive</div>
                  {/if}
                  {#if node.block.caption}
                    <figcaption>{node.block.caption}</figcaption>
                  {/if}
                </figure>
              {:else if node.block.kind === 'embed' && node.block.embedTweet}
                {@const et = node.block.embedTweet}
                {@const etUrl = `https://x.com/${et.author.handle}/status/${et.id}`}
                <div class="embed-tweet">
                  <header class="et-head">
                    <div class="author">
                      <Avatar
                        name={et.author.name}
                        handle={et.author.handle}
                        size={28}
                        blob={et.author.avatarBlob}
                        shape={et.author.avatarShape}
                      />
                      <span class="name">{et.author.name}</span>
                      <Verified verified={et.author.verified} blue={et.author.blueVerified} size={14} />
                      <span class="et-handle">@{et.author.handle}</span>
                      {#if et.createdAt}
                        <span class="dot-sep"></span>
                        <span class="et-handle">{formatShortTimestamp(et.createdAt)}</span>
                      {/if}
                    </div>
                    <button
                      type="button"
                      class="et-ext"
                      onclick={() => onOpenLink?.(etUrl)}
                      title="Open tweet on X"
                      aria-label="Open embedded tweet on X"
                    >
                      <Icon name="externalLink" size={14} />
                    </button>
                  </header>
                  <TweetText
                    text={et.text}
                    entities={et.entities}
                    hasMedia={et.media.length > 0}
                    hasArticle={!!et.article}
                    size="timeline"
                    clamp={0}
                    {onOpenLink}
                  />
                  {#if et.media.length > 0}
                    <TweetMedia media={et.media} tweetUrl={etUrl} {onOpenMedia} />
                  {/if}
                  {#if et.quoted}
                    {@const q = et.quoted}
                    {@const qUrl = `https://x.com/${q.author.handle}/status/${q.id}`}
                    <div class="et-quoted">
                      <div class="author">
                        <Avatar
                          name={q.author.name}
                          handle={q.author.handle}
                          size={18}
                          blob={q.author.avatarBlob}
                          shape={q.author.avatarShape}
                        />
                        <span class="name">{q.author.name}</span>
                        <Verified verified={q.author.verified} blue={q.author.blueVerified} size={13} />
                        <span class="et-handle">@{q.author.handle}</span>
                        {#if q.createdAt}
                          <span class="dot-sep"></span>
                          <span class="et-handle">{formatShortTimestamp(q.createdAt)}</span>
                        {/if}
                      </div>
                      <TweetText
                        text={q.text}
                        entities={q.entities}
                        hasMedia={q.media.length > 0}
                        hasArticle={!!q.article}
                        size="timeline"
                        clamp={0}
                        {onOpenLink}
                      />
                      {#if q.media.length > 0}
                        <TweetMedia media={q.media} tweetUrl={qUrl} {onOpenMedia} />
                      {/if}
                    </div>
                  {/if}
                  <div class="et-stats">
                    <span><Icon name="reply" size={13} /> {formatCount(et.metrics.replies)}</span>
                    <span><Icon name="repost" size={13} /> {formatCount(et.metrics.reposts)}</span>
                    <span><Icon name="like" size={13} /> {formatCount(et.metrics.likes)}</span>
                    {#if et.metrics.views != null}
                      <span><Icon name="views" size={13} /> {formatCount(et.metrics.views)}</span>
                    {/if}
                  </div>
                </div>
              {:else if node.block.kind === 'embed' && node.block.embedUrl}
                <button
                  type="button"
                  class="embed"
                  onclick={() => onOpenLink?.(node.block.embedUrl!)}
                >
                  <Icon name="externalLink" size={14} />
                  <span class="embed-url">{node.block.embedUrl}</span>
                  <span class="embed-note">Open on X</span>
                </button>
              {:else if node.block.text.trim()}
                <p>{@render spanList(node.block.spans, node.block.text)}</p>
              {/if}
            {/each}
          </div>
        {:else if plainParagraphs.length > 0}
          <div class="prose">
            {#each plainParagraphs as para, idx (idx)}
              <p>{para}</p>
            {/each}
          </div>
        {/if}
      {:else}
        <div class="preview-only">
          {#if article.previewText}
            <p class="excerpt">{article.previewText}</p>
          {/if}
          <div class="callout">
            <p class="callout-title">Only the timeline preview is archived so far</p>
            <p class="callout-copy">
              X only includes the opening excerpt in the bookmarks timeline. Open the article on
              X with the 0.4.8+ userscript active and its full body and inline images will save
              here automatically.
            </p>
            <div class="callout-actions">
              <button
                type="button"
                class="primary"
                onclick={() => onOpenLink?.(openUrl)}
              >
                Open on X to save full article
              </button>
              {#if article.url && article.url !== xPostUrl}
                <button
                  type="button"
                  class="ghost"
                  onclick={() => onOpenLink?.(xPostUrl)}
                >
                  Open post
                </button>
              {/if}
            </div>
          </div>
        </div>
      {/if}
    </div>
  </article>
</div>

{#snippet spanList(spans: ArticleSpan[], fallback: string)}
  {#if spans.length > 0}
    {#each spans as s, si (si)}
      {#if s.href}
        <a
          href={s.href}
          class:bold={s.bold}
          class:italic={s.italic}
          class:strike={s.strikethrough}
          onclick={(e) => {
            e.preventDefault();
            onOpenLink?.(s.href!);
          }}
        >
          {#if s.code}<code>{s.text}</code>{:else}{s.text}{/if}
        </a>
      {:else if s.code}
        <code class:bold={s.bold} class:italic={s.italic}>{s.text}</code>
      {:else}
        <span class:bold={s.bold} class:italic={s.italic} class:strike={s.strikethrough}
          >{s.text}</span
        >
      {/if}
    {/each}
  {:else}
    {fallback}
  {/if}
{/snippet}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--overlay);
    backdrop-filter: blur(4px);
    display: grid;
    place-items: center;
    padding: 24px;
  }

  .sheet {
    width: min(740px, 100%);
    max-height: 90vh;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
  }

  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    background: color-mix(in srgb, var(--bg) 88%, transparent);
    backdrop-filter: blur(12px);
  }

  .author {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .who {
    min-width: 0;
  }

  .nameline {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .name {
    font-weight: 700;
    font-size: 14px;
    color: var(--text-primary);
  }

  .subline {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--text-secondary);
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .open-x {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-primary);
    border-radius: 9999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }

  .open-x:hover {
    background: var(--bg-hover);
  }

  .close-btn {
    border: 0;
    background: none;
    color: var(--text-secondary);
    font-size: 22px;
    line-height: 1;
    width: 32px;
    height: 32px;
    border-radius: 9999px;
    cursor: pointer;
    display: grid;
    place-items: center;
  }

  .close-btn:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  .content {
    overflow-y: auto;
    padding: 20px 28px 32px;
  }

  .cover-btn {
    display: block;
    position: relative;
    width: 100%;
    max-height: 340px;
    border: 1px solid var(--border);
    border-radius: 14px;
    overflow: hidden;
    padding: 0;
    margin-bottom: 20px;
    background: var(--bg-elevated);
    cursor: zoom-in;
  }

  .title {
    margin: 0 0 18px;
    font-size: 28px;
    line-height: 34px;
    font-weight: 800;
    color: var(--text-primary);
    letter-spacing: -0.015em;
  }

  .prose {
    font-size: 16px;
    line-height: 26px;
    color: var(--text-primary);
  }

  .prose p {
    margin: 0 0 16px;
    white-space: pre-wrap;
  }

  .prose h2 {
    margin: 26px 0 10px;
    font-size: 22px;
    line-height: 28px;
    font-weight: 800;
  }

  .prose h3 {
    margin: 22px 0 8px;
    font-size: 18px;
    line-height: 24px;
    font-weight: 700;
  }

  .prose h4 {
    margin: 18px 0 6px;
    font-size: 16px;
    line-height: 22px;
    font-weight: 700;
  }

  .prose blockquote {
    margin: 16px 0;
    padding: 4px 0 4px 16px;
    border-left: 3px solid var(--accent);
    color: var(--text-secondary);
  }

  .prose ul,
  .prose ol {
    margin: 0 0 16px;
    padding-left: 24px;
  }

  .prose li {
    margin: 6px 0;
  }

  .prose hr {
    border: 0;
    border-top: 1px solid var(--border);
    margin: 24px 0;
  }

  .prose code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.9em;
    padding: 2px 5px;
    border-radius: 5px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
  }

  .code-wrap {
    margin: 16px 0;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--bg-elevated);
    overflow: hidden;
  }

  .code-lang {
    padding: 5px 12px;
    border-bottom: 1px solid var(--border);
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-secondary);
  }

  .code-wrap pre {
    margin: 0;
    padding: 12px 14px;
    overflow-x: auto;
    font-size: 13px;
    line-height: 19px;
  }

  .code-wrap pre code {
    border: 0;
    padding: 0;
    background: none;
  }

  .figure {
    margin: 18px 0;
  }

  .fig-btn {
    display: block;
    position: relative;
    width: 100%;
    max-height: 460px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
    background: var(--bg-elevated);
    cursor: zoom-in;
  }

  .fig-missing {
    padding: 20px;
    border-radius: 12px;
    border: 1px dashed var(--border);
    color: var(--text-secondary);
    text-align: center;
    font-size: 13px;
  }

  figcaption {
    margin-top: 6px;
    font-size: 13px;
    line-height: 18px;
    color: var(--text-secondary);
    text-align: center;
  }

  .embed {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    margin: 8px 0 14px;
    padding: 10px 14px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--bg-elevated);
    color: var(--accent);
    font-size: 13px;
    cursor: pointer;
    text-align: left;
  }

  .embed-url {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .embed-note {
    font-size: 11px;
    color: var(--text-secondary);
    flex-shrink: 0;
  }

  .embed:hover {
    background: var(--bg-hover);
  }

  .embed-tweet {
    margin: 14px 0 18px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .et-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .et-head .author,
  .et-quoted .author {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    font-size: 13px;
  }

  .et-handle {
    font-size: 13px;
    color: var(--text-secondary);
  }

  .et-ext {
    border: 0;
    background: none;
    color: var(--text-secondary);
    padding: 4px;
    border-radius: 9999px;
    display: inline-flex;
    cursor: pointer;
    flex: none;
  }

  .et-ext:hover {
    color: var(--accent);
    background: var(--bg-hover);
  }

  .et-quoted {
    margin-top: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--bg-elevated);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .et-stats {
    display: flex;
    align-items: center;
    gap: 16px;
    margin-top: 4px;
    font-size: 12px;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }

  .et-stats span {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .prose a {
    color: var(--accent);
    text-decoration: none;
  }

  .prose a:hover {
    text-decoration: underline;
  }

  .bold {
    font-weight: 700;
  }

  .italic {
    font-style: italic;
  }

  .strike {
    text-decoration: line-through;
  }

  .excerpt {
    margin: 0 0 20px;
    font-size: 16px;
    line-height: 25px;
    color: var(--text-primary);
    white-space: pre-wrap;
  }

  .callout {
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px 18px;
    background: var(--bg-elevated);
  }

  .callout-title {
    margin: 0 0 6px;
    font-size: 15px;
    font-weight: 700;
    color: var(--text-primary);
  }

  .callout-copy {
    margin: 0 0 14px;
    font-size: 13px;
    line-height: 19px;
    color: var(--text-secondary);
  }

  .callout-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }

  .primary {
    border: 0;
    border-radius: 9999px;
    background: var(--accent);
    color: #fff;
    padding: 8px 16px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
  }

  .primary:hover {
    background: var(--accent-hover);
  }

  .ghost {
    border: 1px solid var(--border);
    border-radius: 9999px;
    background: transparent;
    color: var(--text-primary);
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .ghost:hover {
    background: var(--bg-hover);
  }
</style>
