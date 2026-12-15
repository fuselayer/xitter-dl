<script lang="ts">
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import type { IconName } from './icons';

  interface Props {
    id: string;
    title: string;
    icon: IconName;
    indicator?: 'online' | 'attention' | 'idle';
    expanded?: boolean;
    reveal?: boolean;
    onCollapse?: () => void;
    onHeaderRelease?: () => void;
    extra?: Snippet;
    children: Snippet;
  }

  let {
    id, title, icon, indicator, expanded = $bindable(false), reveal = false,
    onCollapse, onHeaderRelease, extra, children,
  }: Props = $props();

  const open = $derived(expanded || reveal);

  function toggle() {
    if (reveal) return;
    expanded = !expanded;
    if (!expanded) onCollapse?.();
  }
</script>

<div class="section" class:open class:reveal>
  <div class="heading">
    <button
      type="button"
      class="trigger"
      aria-expanded={open}
      aria-controls={id}
      onpointerup={onHeaderRelease}
      onclick={toggle}
    >
      <span class="symbol">
        <Icon name={icon} size={21} />
        {#if indicator}<span class="dot {indicator}"></span>{/if}
      </span>
      <span class="title">{title}</span>
      <span class="arrow"><Icon name="chevronRight" size={17} /></span>
    </button>
    {#if extra && open}{@render extra()}{/if}
  </div>
  <div class="fold" {id} inert={!open}>
    <div class="clip">
      <div class="body">{@render children()}</div>
    </div>
  </div>
</div>

<style>
  .heading { display: flex; align-items: center; }
  .trigger {
    display: flex;
    flex: 1;
    align-items: center;
    min-width: 0;
    min-height: 48px;
    padding: 8px 12px;
    gap: 12px;
    border-radius: 12px;
    font: inherit;
    font-weight: 600;
    text-align: left;
  }
  .trigger:hover { background: var(--bg-hover); }
  .title { flex: 1; min-width: 0; }
  .arrow, .symbol { display: grid; place-items: center; }
  .symbol { position: relative; }
  .arrow { color: var(--text-secondary); }
  .trigger:hover .arrow { color: var(--text-primary); }
  .open .arrow { transform: rotate(90deg); }
  .dot {
    position: absolute;
    right: -1px;
    bottom: 1px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    box-shadow: 0 0 0 2px var(--bg);
    background: var(--text-secondary);
  }
  .dot.online { background: var(--repost); }
  .dot.attention { background: #ffb524; }
  .fold {
    display: grid;
    grid-template-rows: 0fr;
    visibility: hidden;
  }
  .open .fold { grid-template-rows: 1fr; visibility: visible; }
  .clip { min-height: 0; overflow: clip; }
  .body { display: flex; flex-direction: column; gap: 8px; padding: 4px 12px 14px; }
  @media (prefers-reduced-motion: no-preference) {
    .arrow { transition: transform 150ms ease; }
    .section:not(.reveal) .fold { transition: grid-template-rows 175ms ease; }
    .section:not(.open) .fold { transition: grid-template-rows 175ms ease, visibility 0s 175ms; }
  }
</style>
