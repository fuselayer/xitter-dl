<script lang="ts">
  import { untrack } from 'svelte';
  import { UNFILED_FILTER } from './types';
  import Avatar from './Avatar.svelte';
  import Verified from './Verified.svelte';
  import TweetText from './TweetText.svelte';
  import { formatShortTimestamp } from './format';
  import { clockNow } from './clock.svelte';
  import { cachedThumb, thumbFor } from './thumbs';
  import {
    activePostDrag,
    reportDragVisual,
    settlingPostDrag,
    type PostDragActive,
    type PostDragSettle,
  } from './postDrag.svelte';

  interface Props {
    activeCategory: string | null;
  }

  let { activeCategory }: Props = $props();

  const CARD_WIDTH = 420;

  const drag = $derived(activePostDrag());
  const settle = $derived(settlingPostDrag());
  const shown = $derived(drag?.post ?? settle?.post ?? null);

  let mediaUrls = $state<string[]>([]);

  $effect(() => {
    const post = shown;
    if (!post) {
      mediaUrls = [];
      return;
    }
    const hashes: string[] = [];
    for (const m of post.media) {
      if (m.blob?.hash) hashes.push(m.blob.hash);
      if (hashes.length >= 2) break;
    }
    if (hashes.length === 0 && post.article?.coverBlob?.hash) {
      hashes.push(post.article.coverBlob.hash);
    }
    if (hashes.length === 0) {
      mediaUrls = [];
      return;
    }

    const initial: (string | null)[] = hashes.map((h) => cachedThumb(h));
    mediaUrls = initial.filter((u): u is string => !!u);

    if (initial.every(Boolean)) return;

    let live = true;
    Promise.all(hashes.map((h) => thumbFor(h))).then((resolved) => {
      if (!live) return;
      mediaUrls = resolved.filter((u): u is string => !!u);
    });
    return () => {
      live = false;
    };
  });

  let stageEl = $state<HTMLElement | null>(null);
  let warpEl = $state<HTMLElement | null>(null);
  let pillEl = $state<HTMLElement | null>(null);

  // Non-reactive 60fps animation state so driving frames never triggers Svelte churn.
  let rafId: number | undefined;
  let initializedKey = '';
  let initializedSettleId = 0;
  let settleStartAt = 0;

  let cx = 0;
  let cy = 0;
  let curScale = 0.6;
  let velScale = 0;
  let curRot = 0;
  let curSkew = 0;
  let sx = 1;
  let sy = 1;
  let prevX = 0;
  let prevY = 0;
  let vxSmooth = 0;
  let vySmooth = 0;
  let cardHeight = 160;
  let lastFrameAt = 0;

  let currentDrag: PostDragActive | null = null;
  let currentSettle: PostDragSettle | null = null;

  function clamp(v: number, lo: number, hi: number): number {
    return Math.max(lo, Math.min(hi, v));
  }

  function reducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function applyDom(opacity: number) {
    if (!stageEl || !warpEl) return;
    stageEl.style.transform = `translate3d(${cx.toFixed(2)}px, ${cy.toFixed(2)}px, 0)`;
    stageEl.style.opacity = opacity.toFixed(3);
    warpEl.style.transform =
      `translate(-50%, -50%) ` +
      `scale(${(curScale * sx).toFixed(4)}, ${(curScale * sy).toFixed(4)}) ` +
      `rotate(${curRot.toFixed(2)}deg) ` +
      `skewX(${curSkew.toFixed(2)}deg)`;

    if (pillEl) {
      const halfH = (cardHeight * curScale * sy) / 2;
      const placeBelow = cy - halfH < 52;
      const pillY = placeBelow ? halfH + 12 : -halfH - 12;
      const tx = clamp(cx, 110, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 110) - cx;
      pillEl.style.transform = `translate3d(${tx.toFixed(1)}px, ${pillY.toFixed(1)}px, 0) translate(-50%, ${placeBelow ? '0%' : '-100%'})`;
    }
  }

  function stepFrame(now: number) {
    rafId = undefined;

    if (currentDrag) {
      const dt = clamp((now - lastFrameAt) / 1000, 0.001, 0.045);
      lastFrameAt = now;

      if (warpEl) {
        const measured = warpEl.offsetHeight;
        if (measured > 40) cardHeight = measured;
      }

      const d = currentDrag;
      const rm = reducedMotion();
      const hovering = !!d.hoverId;
      const targetScale = hovering ? 0.44 : 0.6;

      // Underdamped spring on scale so lifting the card and hovering folders feel snappy & elastic.
      if (rm) {
        curScale += (targetScale - curScale) * (1 - Math.exp(-22 * dt));
        velScale = 0;
      } else {
        const stiffness = hovering ? 300 : 240;
        const damping = hovering ? 24 : 19;
        const acc = (targetScale - curScale) * stiffness - velScale * damping;
        velScale += acc * dt;
        curScale = clamp(curScale + velScale * dt, 0.25, 1.5);
      }

      const cardH = cardHeight || 160;
      let tx = d.x - (d.grabRatioX - 0.5) * CARD_WIDTH * curScale * 0.42;
      let ty = d.y - (d.grabRatioY - 0.5) * cardH * curScale * 0.42;
      if (hovering && d.hoverRect) {
        const hx = d.hoverRect.left + d.hoverRect.width / 2;
        const hy = d.hoverRect.top + d.hoverRect.height / 2;
        tx += (hx - tx) * 0.14;
        ty += (hy - ty) * 0.14;
      }

      const followAlpha = 1 - Math.exp(-28 * dt);
      cx += (tx - cx) * followAlpha;
      cy += (ty - cy) * followAlpha;

      const instVx = (d.x - prevX) / dt;
      const instVy = (d.y - prevY) / dt;
      prevX = d.x;
      prevY = d.y;

      const velAlpha = 1 - Math.exp(-15 * dt);
      vxSmooth += (instVx - vxSmooth) * velAlpha;
      vySmooth += (instVy - vySmooth) * velAlpha;

      if (rm) {
        curRot = 0;
        curSkew = 0;
        sx = 1;
        sy = 1;
      } else {
        const motionDamp = hovering ? 0.28 : 1;
        const targetRot = clamp(vxSmooth * 0.011 * motionDamp, -9.5, 9.5);
        const targetSkew = clamp(-vxSmooth * 0.0042 * motionDamp, -5.2, 5.2);
        const speed = Math.hypot(vxSmooth, vySmooth);
        const stretch = clamp((speed / 5800) * motionDamp, 0, 0.065);
        const targetSx =
          Math.abs(vxSmooth) >= Math.abs(vySmooth) ? 1 + stretch : 1 - stretch * 0.55;
        const targetSy =
          Math.abs(vxSmooth) >= Math.abs(vySmooth) ? 1 - stretch * 0.6 : 1 + stretch;

        const warpAlpha = 1 - Math.exp(-16 * dt);
        curRot += (targetRot - curRot) * warpAlpha;
        curSkew += (targetSkew - curSkew) * warpAlpha;
        sx += (targetSx - sx) * warpAlpha;
        sy += (targetSy - sy) * warpAlpha;
      }

      reportDragVisual({ x: cx, y: cy, scale: curScale, rotate: curRot });
      applyDom(1);
      rafId = requestAnimationFrame(stepFrame);
      return;
    }

    if (currentSettle) {
      const s = currentSettle;
      const rm = reducedMotion();
      const duration = rm ? 120 : s.mode === 'drop' ? 230 : 210;
      const t = clamp((now - settleStartAt) / duration, 0, 1);

      if (s.mode === 'drop') {
        const ease = t * t * (0.35 + 0.65 * t);
        cx = s.fromX + (s.toX - s.fromX) * ease;
        cy = s.fromY + (s.toY - s.fromY) * ease;
        curScale = s.fromScale + (s.toScale - s.fromScale) * ease;
        curRot = rm ? 0 : s.fromRotate * (1 - t) + (s.fromRotate >= 0 ? 1 : -1) * 14 * ease;
        curSkew = rm ? 0 : -5 * Math.sin(t * Math.PI);
        const pinch = rm ? 0 : 0.14 * Math.sin(t * Math.PI);
        sx = 1 + pinch;
        sy = 1 - pinch * 0.65;
        const opacity = t < 0.52 ? 1 : 1 - (t - 0.52) / 0.48;
        applyDom(clamp(opacity, 0, 1));
      } else {
        const ease = 1 - Math.pow(1 - t, 3);
        cx = s.fromX + (s.toX - s.fromX) * ease;
        cy = s.fromY + (s.toY - s.fromY) * ease;
        curScale = s.fromScale + (s.toScale - s.fromScale) * ease;
        curRot = rm ? 0 : s.fromRotate * (1 - ease);
        curSkew = 0;
        sx = 1;
        sy = 1;
        applyDom(clamp(1 - ease * 0.92, 0, 1));
      }

      if (t < 1) {
        rafId = requestAnimationFrame(stepFrame);
      }
    }
  }

  function ensureLoop() {
    if (rafId === undefined) {
      rafId = requestAnimationFrame(stepFrame);
    }
  }

  $effect(() => {
    const d = drag;
    const s = settle;
    currentDrag = d;
    currentSettle = s;

    untrack(() => {
      if (d) {
        const key = `${d.post.id}:${d.startX}:${d.startY}`;
        if (initializedKey !== key) {
          initializedKey = key;
          initializedSettleId = 0;
          cx = d.sourceRect.left + d.sourceRect.width / 2;
          cy = d.sourceRect.top + d.sourceRect.height / 2;
          curScale = clamp(d.sourceRect.width / CARD_WIDTH, 0.9, 1.42);
          velScale = 0;
          curRot = 0;
          curSkew = 0;
          sx = 1;
          sy = 1;
          prevX = d.x;
          prevY = d.y;
          vxSmooth = 0;
          vySmooth = 0;
          cardHeight = clamp(d.sourceRect.height * (CARD_WIDTH / Math.max(d.sourceRect.width, 1)), 96, 300);
          lastFrameAt = performance.now();
          queueMicrotask(() => {
            if (warpEl && warpEl.offsetHeight > 40) cardHeight = warpEl.offsetHeight;
            applyDom(1);
          });
        }
        ensureLoop();
        return;
      }

      if (s) {
        initializedKey = '';
        if (initializedSettleId !== s.id) {
          initializedSettleId = s.id;
          settleStartAt = performance.now();
          cx = s.fromX;
          cy = s.fromY;
          curScale = s.fromScale;
          curRot = s.fromRotate;
          curSkew = 0;
          sx = 1;
          sy = 1;
          queueMicrotask(() => applyDom(1));
        }
        ensureLoop();
        return;
      }

      initializedKey = '';
      initializedSettleId = 0;
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
    });
  });
</script>

{#if shown}
  <div class="drag-stage" bind:this={stageEl} aria-hidden="true">
    <div
      class="drag-warp"
      class:hovering={!!drag?.hoverId}
      class:dropping={settle?.mode === 'drop'}
      bind:this={warpEl}
    >
      <div class="mini-gutter">
        <Avatar
          name={shown.author.name}
          handle={shown.author.handle}
          size={34}
          blob={shown.author.avatarBlob}
          shape={shown.author.avatarShape}
        />
      </div>
      <div class="mini-body">
        <header class="mini-head">
          <span class="mini-name">{shown.author.name}</span>
          <Verified verified={shown.author.verified} blue={shown.author.blueVerified} size={15} />
          <span class="mini-handle">@{shown.author.handle}</span>
          {#if shown.createdAt}
            <span class="mini-handle dot-sep"></span>
            <span class="mini-handle">{formatShortTimestamp(shown.createdAt, clockNow())}</span>
          {/if}
        </header>

        <TweetText
          text={shown.text}
          entities={shown.entities}
          hasMedia={shown.media.length > 0}
          hasArticle={!!shown.article}
          size="timeline"
          clamp={3}
          expandable={false}
        />

        {#if mediaUrls.length > 0}
          <div class="mini-media" class:pair={mediaUrls.length > 1}>
            {#each mediaUrls as src, i (i)}
              <img {src} alt="" draggable="false" />
            {/each}
          </div>
        {/if}

        {#if shown.article}
          <div class="mini-badge">Article · {shown.article.title}</div>
        {:else if shown.quoted}
          <div class="mini-badge">Quoting @{shown.quoted.author.handle}</div>
        {/if}
      </div>
    </div>

    {#if drag?.hoverLabel}
      <div
        class="drag-pill"
        class:already={drag.alreadyInHover}
        bind:this={pillEl}
      >
        {#if drag.alreadyInHover}
          ✓ Already in “{drag.hoverLabel}”
        {:else if drag.shiftKey && activeCategory && activeCategory !== UNFILED_FILTER && activeCategory !== drag.hoverId}
          → Move to “{drag.hoverLabel}”
        {:else}
          + Add to “{drag.hoverLabel}”
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .drag-stage {
    position: fixed;
    left: 0;
    top: 0;
    z-index: 90;
    pointer-events: none;
    will-change: transform, opacity;
  }

  .drag-warp {
    width: 420px;
    display: flex;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--bg-elevated) 94%, var(--bg));
    border: 1.5px solid color-mix(in srgb, var(--accent) 55%, var(--border));
    box-shadow:
      0 22px 48px -12px rgb(0 0 0 / 58%),
      0 0 0 1px color-mix(in srgb, var(--accent) 20%, transparent);
    backdrop-filter: blur(12px);
    transform-origin: center center;
    will-change: transform;
    overflow: hidden;
  }

  .drag-warp.hovering {
    border-color: var(--accent);
    box-shadow:
      0 18px 40px -10px color-mix(in srgb, var(--accent) 32%, rgb(0 0 0 / 60%)),
      0 0 0 2px color-mix(in srgb, var(--accent) 28%, transparent);
  }

  .mini-gutter {
    flex-shrink: 0;
  }

  .mini-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .mini-head {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 14px;
    line-height: 18px;
    min-width: 0;
  }

  .mini-name {
    font-weight: 700;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .mini-handle {
    color: var(--text-secondary);
    white-space: nowrap;
    flex-shrink: 0;
  }

  .mini-media {
    display: grid;
    grid-template-columns: 1fr;
    gap: 6px;
    margin-top: 2px;
  }

  .mini-media.pair {
    grid-template-columns: 1fr 1fr;
  }

  .mini-media img {
    width: 100%;
    height: 108px;
    object-fit: cover;
    border-radius: 10px;
    border: 1px solid var(--border);
    display: block;
  }

  .mini-media.pair img {
    height: 84px;
  }

  .mini-badge {
    align-self: flex-start;
    max-width: 100%;
    padding: 3px 9px;
    border-radius: 9999px;
    border: 1px solid var(--border);
    background: var(--bg-active);
    color: var(--text-secondary);
    font-size: 12px;
    line-height: 16px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .drag-pill {
    position: absolute;
    left: 0;
    top: 0;
    padding: 5px 12px;
    border-radius: 9999px;
    background: var(--accent);
    color: #fff;
    font-size: 12px;
    font-weight: 700;
    line-height: 16px;
    white-space: nowrap;
    box-shadow: 0 8px 20px rgb(0 0 0 / 45%);
    animation: pill-pop 140ms cubic-bezier(0.2, 1.2, 0.4, 1);
  }

  .drag-pill.already {
    background: var(--bg-elevated);
    color: var(--text-primary);
    border: 1px solid var(--border);
  }

  @keyframes pill-pop {
    from {
      opacity: 0;
      margin-top: 4px;
    }
    to {
      opacity: 1;
      margin-top: 0;
    }
  }
</style>
