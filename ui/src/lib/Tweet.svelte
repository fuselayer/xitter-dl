<script lang="ts">
  /**
   * One tweet, rendered as X renders it.
   *
   * Two variants, because X has two and they are not the same layout:
   *
   * - `timeline` — a row in a list. Text at 15px/20px.
   * - `detail` — the focused post on a permalink page. Text at **17px/24px**,
   *   which is the single most visible difference between X's list and its
   *   detail view, and the thing most clones get wrong.
   *
   * Quoting is rendered inline rather than recursively: X shows exactly one
   * level of a quoted post, and a nested <Tweet> would need a circular import
   * to express something X itself does not do.
   */
  import type { LightboxItem, PostView, Tweet as TweetModel } from './types';
  import Avatar from './Avatar.svelte';
  import Verified from './Verified.svelte';
  import TweetText from './TweetText.svelte';
  import TweetMedia from './TweetMedia.svelte';
  import TweetCard from './TweetCard.svelte';
  import TweetArticle from './TweetArticle.svelte';
  import ActionBar from './ActionBar.svelte';
  import PostTools from './PostTools.svelte';
  import Icon from './Icon.svelte';
  import { formatDetailTimestamp, formatShortTimestamp, formatObservedSave } from './format';
  import { clockNow } from './clock.svelte';

  interface Props {
    post: PostView;
    variant?: 'timeline' | 'detail';
    dragging?: boolean;
    onOpenLink?: (url: string) => void;
    onOpenArticle?: (post: PostView, target: TweetModel, isQuoted: boolean) => void;
    onOpenMedia?: (items: LightboxItem[], index: number) => void;
    onTag?: (post: PostView) => void;
    onRemoveBookmark?: (post: PostView) => void;
    onRemoveTag?: (post: PostView, categoryId: string) => void;
    onDragHandleDown?: (event: PointerEvent, post: PostView) => void;
  }

  let {
    post,
    variant = 'timeline',
    dragging = false,
    onOpenLink,
    onOpenArticle,
    onOpenMedia,
    onTag,
    onRemoveBookmark,
    onRemoveTag,
    onDragHandleDown,
  }: Props = $props();

  const t = $derived(post);
  const savedLabel = $derived(formatObservedSave(post.bookmarkedAt, clockNow()));
  const filings = $derived(
    post.filings?.length ? post.filings : post.filed ? [post.filed] : [],
  );

  function maybeDragTweet(e: PointerEvent) {
    if (!onDragHandleDown) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'a, button, input, textarea, video, audio, [role="button"], [role="link"], .tweet-text',
      )
    ) {
      return;
    }
    onDragHandleDown(e, post);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<article
  class="tweet {variant}"
  class:removed={post.removedAt !== null}
  class:dragging={dragging}
  data-post-id={post.id}
  onpointerdown={maybeDragTweet}
>
  <div
    class="gutter"
    class:draggable={!!onDragHandleDown}
    role="presentation"
    title={onDragHandleDown ? 'Drag onto a folder to file (Shift to move)' : undefined}
  >
    <Avatar
      name={t.author.name}
      handle={t.author.handle}
      size={40}
      blob={t.author.avatarBlob}
      shape={t.author.avatarShape}
    />
    {#if onDragHandleDown}
      <div class="drag-grip" aria-hidden="true">
        <Icon name="grip" size={14} />
      </div>
    {/if}
  </div>

  <div class="content">
    {#if t.inReplyToHandle}
      <p class="replying-to">
        Replying to <a href="https://x.com/{t.inReplyToHandle}" onclick={(e) => { e.preventDefault(); onOpenLink?.(`https://x.com/${t.inReplyToHandle}`); }}>@{t.inReplyToHandle}</a>
      </p>
    {/if}

    <header class="byline">
      <a
        class="name"
        title={`${t.author.name} @${t.author.handle}`}
        href="https://x.com/{t.author.handle}"
        onclick={(e) => { e.preventDefault(); onOpenLink?.(`https://x.com/${t.author.handle}`); }}
      >{t.author.name}</a>
      <Verified verified={t.author.verified} blue={t.author.blueVerified} />
      <span class="handle username">@{t.author.handle}</span>
      {#if t.createdAt}
        <span class="handle dot-sep"></span>
        {#if variant === 'detail'}
          <time class="handle" datetime={new Date(t.createdAt * 1000).toISOString()}>
            {formatDetailTimestamp(t.createdAt)}
          </time>
        {:else}
          <time class="handle" datetime={new Date(t.createdAt * 1000).toISOString()}>
            {formatShortTimestamp(t.createdAt, clockNow())}
          </time>
        {/if}
      {/if}
      <PostTools
        id={t.id}
        handle={t.author.handle}
        filedCount={filings.length}
        {onOpenLink}
        onTag={onTag ? () => onTag(post) : undefined}
      />
    </header>

    <TweetText
      text={t.text}
      entities={t.entities}
      hasMedia={t.media.length > 0}
      hasArticle={!!t.article}
      size={variant === 'detail' ? 'detail' : 'timeline'}
      clamp={variant === 'detail' ? 0 : 5}
      {onOpenLink}
    />

    {#if t.article}
      <TweetArticle
        article={t.article}
        onOpen={() => onOpenArticle?.(post, t, false)}
      />
    {/if}

    {#if t.media.length > 0}
      <TweetMedia
        media={t.media}
        tweetUrl={`https://x.com/${t.author.handle}/status/${t.id}`}
        {onOpenMedia}
      />
    {/if}

    {#if t.card && !t.article}
      <TweetCard card={t.card} {onOpenLink} />
    {/if}

    {#if t.quoted}
      <!-- X's quoted-post card: bordered, rounded, smaller text. -->
      <div class="quoted">
        <header class="byline small">
          <Avatar
            name={t.quoted.author.name}
            handle={t.quoted.author.handle}
            size={20}
            blob={t.quoted.author.avatarBlob}
            shape={t.quoted.author.avatarShape}
          />
          <span class="name">{t.quoted.author.name}</span>
          <Verified
            verified={t.quoted.author.verified}
            blue={t.quoted.author.blueVerified}
            size={15}
          />
          <span class="handle username">@{t.quoted.author.handle}</span>
          {#if t.quoted.createdAt}
            <span class="handle dot-sep"></span>
            <span class="handle">{formatShortTimestamp(t.quoted.createdAt, clockNow())}</span>
          {/if}
        </header>
        <TweetText
          text={t.quoted.text}
          entities={t.quoted.entities}
          hasMedia={t.quoted.media.length > 0}
          hasArticle={!!t.quoted.article}
          size="timeline"
          clamp={3}
          expandable={false}
          {onOpenLink}
        />
        {#if t.quoted.article}
          <TweetArticle
            article={t.quoted.article}
            compact={true}
            onOpen={() => t.quoted && onOpenArticle?.(post, t.quoted, true)}
          />
        {/if}
        {#if t.quoted.media.length > 0}
          <TweetMedia
            media={t.quoted.media}
            tweetUrl={`https://x.com/${t.quoted.author.handle}/status/${t.quoted.id}`}
            {onOpenMedia}
          />
        {/if}
      </div>
    {/if}

    <!--
      Two honest labels, both about what we do NOT know.

      "no longer in your bookmarks" is deliberately not "deleted on X":
      absence from a later capture is equally consistent with an unbookmark, a
      filtered timeline, or a partial capture, and we cannot tell them apart
      (PRD §7.6).

      "saved (observed)" marks a real save time, and is present only for posts
      captured live. Backfilled posts have no save time at all, because X does
      not expose one anywhere in the payload (PRD §6.3).
    -->
    {#if post.removedAt !== null}
      <p class="note removed-note">no longer in your bookmarks</p>
    {:else if savedLabel}
      <p class="note">{savedLabel}</p>
    {/if}

    {#if filings.length > 0}
      <div class="tag-chips">
        {#each filings as f (f.categoryId)}
          <span class="tag-chip" class:manual={f.manual} title={f.manual ? 'Manual tag' : 'Classifier filing'}>
            <button
              type="button"
              class="tag-name"
              onclick={() => onTag?.(post)}
              disabled={!onTag}
            >
              {f.path}
            </button>
            {#if onRemoveTag}
              <button
                type="button"
                class="tag-x"
                title="Remove from {f.path}"
                onclick={() => onRemoveTag?.(post, f.categoryId)}
              >
                ×
              </button>
            {/if}
          </span>
        {/each}
      </div>
    {/if}

    <!--
      The action bar appears in BOTH variants, because it does on X: a row in
      the bookmarks list carries the same Reply/Repost/Like/Views row as the
      focused post. Omitting it in the list would make the list look like a
      different product.
    -->
    <ActionBar
      metrics={t.metrics}
      onRemoveBookmark={onRemoveBookmark ? () => onRemoveBookmark(post) : undefined}
    />
  </div>
</article>

<style>
  .tweet {
    display: flex;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    /* X sets the cursor to pointer on a whole row in a list, because the row
       is a link. In the detail pane it is already open, so it is not. */
    cursor: default;
  }

  .tweet.timeline:hover {
    background: var(--bg-hover);
  }

  .tweet.removed {
    opacity: 0.6;
  }

  .tweet.dragging {
    opacity: 0.22;
  }

  @media (prefers-reduced-motion: no-preference) {
    .tweet {
      transition: transform 200ms cubic-bezier(.2, .9, .3, 1), opacity 180ms ease, filter 180ms ease;
    }

    .tweet.dragging {
      transform: scale(.982);
      filter: saturate(.35);
    }
  }

  .gutter {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }

  .gutter.draggable {
    cursor: grab;
    touch-action: none;
  }

  .drag-grip {
    color: var(--text-secondary);
    opacity: 0;
    transition: opacity 140ms ease;
    line-height: 0;
  }

  .tweet:hover .drag-grip,
  .tweet.dragging .drag-grip {
    opacity: 0.7;
  }

  .drag-grip:hover {
    opacity: 1;
    color: var(--accent);
  }

  .content {
    flex: 1;
    min-width: 0;
    container-type: inline-size;
  }

  .byline {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 15px;
    line-height: 20px;
    min-width: 0;
  }

  .byline.small {
    font-size: 14px;
    line-height: 18px;
  }

  .name {
    font-weight: 700;
    color: var(--text-primary);
    text-decoration: none;
    white-space: nowrap;
  }

  .name, .username {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .username { flex-shrink: 2; }

  @container (max-width: 320px) {
    .username { display: none; }
  }

  .name:hover {
    text-decoration: underline;
  }

  .handle {
    color: var(--text-secondary);
    white-space: nowrap;
  }

  .replying-to {
    margin: 0 0 4px;
    font-size: 15px;
    line-height: 20px;
    color: var(--text-secondary);
  }

  .replying-to a {
    color: var(--accent);
  }

  .quoted {
    margin-top: 12px;
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .quoted .byline {
    margin-bottom: 2px;
  }

  .note {
    margin: 8px 0 0;
    font-size: 13px;
    line-height: 16px;
    color: var(--text-secondary);
  }

  .tag-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 8px;
  }

  .tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--bg-hover);
    font-size: 12px;
    line-height: 16px;
    color: var(--text-secondary);
  }

  .tag-chip.manual {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    color: var(--text-primary);
  }

  .tag-name {
    font: inherit;
    color: inherit;
    padding: 0;
    cursor: pointer;
  }

  .tag-name:disabled {
    cursor: default;
  }

  .tag-x {
    font: inherit;
    font-size: 13px;
    line-height: 1;
    color: var(--text-secondary);
    padding: 0 2px;
    border-radius: 9999px;
  }

  .tag-x:hover {
    color: var(--text-primary);
  }

  .removed-note {
    font-style: italic;
  }
</style>
