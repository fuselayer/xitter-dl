/**
 * Shared pointer-driven drag state for filing tweets directly onto folders.
 *
 * Uses pointer events + `document.elementsFromPoint` instead of HTML5
 * `draggable` so dragging works reliably inside WebView2 with zero ghost
 * artifacts, clean 6px motion threshold, spring-animated warp & shrink physics,
 * live hover badges, and gentle sidebar auto-scrolling.
 */
import type { PostView } from './types';

export interface DragRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PostDragVisualSnapshot {
  x: number;
  y: number;
  scale: number;
  rotate: number;
}

export interface PostDragActive {
  post: PostView;
  x: number;
  y: number;
  startX: number;
  startY: number;
  sourceRect: DragRect;
  grabRatioX: number;
  grabRatioY: number;
  shiftKey: boolean;
  hoverId: string | null;
  hoverLabel: string | null;
  hoverRect: DragRect | null;
  alreadyInHover: boolean;
}

export interface PostDragSettle {
  id: number;
  mode: 'drop' | 'cancel';
  post: PostView;
  fromX: number;
  fromY: number;
  fromScale: number;
  fromRotate: number;
  toX: number;
  toY: number;
  toScale: number;
}

export interface DroppedPost {
  post: PostView;
  categoryId: string;
  categoryLabel: string;
  shiftKey: boolean;
}

interface PendingDrag {
  post: PostView;
  x: number;
  y: number;
  shiftKey: boolean;
  sourceRect: DragRect;
  grabRatioX: number;
  grabRatioY: number;
}

const CARD_LAYOUT_WIDTH = 420;

let pending = $state<PendingDrag | null>(null);
let active = $state<PostDragActive | null>(null);
let settling = $state<PostDragSettle | null>(null);
let flashCategoryId = $state<string | null>(null);
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let settleTimer: ReturnType<typeof setTimeout> | undefined;
let settleSeq = 0;
let liveVisual: PostDragVisualSnapshot | null = null;
let autoScrollDir = 0;
let autoScrollEl: HTMLElement | null = null;
let autoScrollRaf: number | undefined;

export function activePostDrag(): PostDragActive | null {
  return active;
}

export function settlingPostDrag(): PostDragSettle | null {
  return settling;
}

export function flashedCategory(): string | null {
  return flashCategoryId;
}

export function reportDragVisual(snap: PostDragVisualSnapshot): void {
  liveVisual = snap;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function toDragRect(r: DOMRect | DragRect): DragRect {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function setBodyDragging(on: boolean) {
  if (typeof document === 'undefined') return;
  document.body.classList.toggle('xdl-dragging-post', on);
}

function stopAutoScroll() {
  autoScrollDir = 0;
  autoScrollEl = null;
  if (autoScrollRaf !== undefined) {
    cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = undefined;
  }
}

function stepAutoScroll() {
  if (!active || !autoScrollEl || autoScrollDir === 0) {
    autoScrollRaf = undefined;
    return;
  }
  autoScrollEl.scrollTop += autoScrollDir * 7;
  updateHoverTarget(active.x, active.y);
  autoScrollRaf = requestAnimationFrame(stepAutoScroll);
}

function updateAutoScroll(x: number, y: number) {
  if (typeof document === 'undefined') return;
  const rail = document.querySelector<HTMLElement>('.right-pin.scroll');
  if (!rail) {
    stopAutoScroll();
    return;
  }
  const rect = rail.getBoundingClientRect();
  const inX = x >= rect.left && x <= rect.right;
  const edge = 44;
  let dir = 0;
  if (inX && y >= rect.top && y < rect.top + edge) dir = -1;
  else if (inX && y <= rect.bottom && y > rect.bottom - edge) dir = 1;

  if (dir === 0) {
    stopAutoScroll();
    return;
  }
  autoScrollDir = dir;
  autoScrollEl = rail;
  if (autoScrollRaf === undefined) {
    autoScrollRaf = requestAnimationFrame(stepAutoScroll);
  }
}

function postHasCategory(post: PostView, categoryId: string): boolean {
  if (post.filings?.length) {
    return post.filings.some((f) => f.categoryId === categoryId);
  }
  return post.filed?.categoryId === categoryId;
}

function updateHoverTarget(x: number, y: number) {
  if (!active || typeof document === 'undefined') return;
  const hits = document.elementsFromPoint(x, y);
  let targetId: string | null = null;
  let targetLabel: string | null = null;
  let targetRect: DragRect | null = null;
  for (const el of hits) {
    if (!(el instanceof HTMLElement)) continue;
    const found = el.closest<HTMLElement>('[data-drop-category]');
    if (found?.dataset.dropCategory) {
      targetId = found.dataset.dropCategory;
      targetLabel = found.dataset.dropCategoryLabel ?? 'folder';
      targetRect = toDragRect(found.getBoundingClientRect());
      break;
    }
  }
  active.hoverId = targetId;
  active.hoverLabel = targetLabel;
  active.hoverRect = targetRect;
  active.alreadyInHover = targetId ? postHasCategory(active.post, targetId) : false;
}

function startSettle(next: PostDragSettle, durationMs: number) {
  clearTimeout(settleTimer);
  settling = next;
  settleTimer = setTimeout(() => {
    if (settling?.id === next.id) {
      settling = null;
    }
  }, durationMs);
}

function findPostHostRect(postId: string, fallback: DragRect): DragRect {
  if (typeof document === 'undefined') return fallback;
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(postId)
    : postId.replace(/"/g, '\\"');
  const el = document.querySelector<HTMLElement>(`article.tweet[data-post-id="${escaped}"]`);
  return el ? toDragRect(el.getBoundingClientRect()) : fallback;
}

export function beginPostDrag(event: PointerEvent, post: PostView): void {
  if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
  const host =
    (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('article.tweet') ??
    (event.target as HTMLElement | null)?.closest<HTMLElement>('article.tweet');
  const rect = host
    ? toDragRect(host.getBoundingClientRect())
    : { left: event.clientX - 240, top: event.clientY - 40, width: 560, height: 140 };
  const grabRatioX = clamp((event.clientX - rect.left) / Math.max(rect.width, 1), 0.08, 0.92);
  const grabRatioY = clamp((event.clientY - rect.top) / Math.max(rect.height, 1), 0.1, 0.9);

  clearTimeout(settleTimer);
  settling = null;
  liveVisual = null;
  pending = {
    post,
    x: event.clientX,
    y: event.clientY,
    shiftKey: event.shiftKey,
    sourceRect: rect,
    grabRatioX,
    grabRatioY,
  };
}

export function movePostDrag(event: PointerEvent): void {
  if (!pending && !active) return;

  if (pending && !active) {
    const moved = Math.hypot(event.clientX - pending.x, event.clientY - pending.y);
    if (moved < 6) return;
    if (typeof window !== 'undefined') {
      window.getSelection()?.removeAllRanges();
    }
    active = {
      post: pending.post,
      x: event.clientX,
      y: event.clientY,
      startX: pending.x,
      startY: pending.y,
      sourceRect: pending.sourceRect,
      grabRatioX: pending.grabRatioX,
      grabRatioY: pending.grabRatioY,
      shiftKey: event.shiftKey || pending.shiftKey,
      hoverId: null,
      hoverLabel: null,
      hoverRect: null,
      alreadyInHover: false,
    };
    pending = null;
    setBodyDragging(true);
    updateHoverTarget(event.clientX, event.clientY);
    updateAutoScroll(event.clientX, event.clientY);
    return;
  }

  if (!active) return;
  active.x = event.clientX;
  active.y = event.clientY;
  active.shiftKey = event.shiftKey;
  updateHoverTarget(event.clientX, event.clientY);
  updateAutoScroll(event.clientX, event.clientY);
}

export function endPostDrag(): DroppedPost | null {
  pending = null;
  stopAutoScroll();
  setBodyDragging(false);
  if (!active) return null;
  const cur = active;
  const vis = liveVisual ?? { x: cur.x, y: cur.y, scale: 0.58, rotate: 0 };
  liveVisual = null;
  active = null;

  if (cur.hoverId && cur.hoverRect) {
    startSettle(
      {
        id: ++settleSeq,
        mode: 'drop',
        post: cur.post,
        fromX: vis.x,
        fromY: vis.y,
        fromScale: vis.scale,
        fromRotate: vis.rotate,
        toX: cur.hoverRect.left + cur.hoverRect.width / 2,
        toY: cur.hoverRect.top + cur.hoverRect.height / 2,
        toScale: 0.08,
      },
      240,
    );
    return {
      post: cur.post,
      categoryId: cur.hoverId,
      categoryLabel: cur.hoverLabel ?? 'folder',
      shiftKey: cur.shiftKey,
    };
  }

  const returnRect = findPostHostRect(cur.post.id, cur.sourceRect);
  startSettle(
    {
      id: ++settleSeq,
      mode: 'cancel',
      post: cur.post,
      fromX: vis.x,
      fromY: vis.y,
      fromScale: vis.scale,
      fromRotate: vis.rotate,
      toX: returnRect.left + returnRect.width / 2,
      toY: returnRect.top + returnRect.height / 2,
      toScale: clamp(returnRect.width / CARD_LAYOUT_WIDTH, 0.85, 1.4),
    },
    220,
  );
  return null;
}

export function cancelPostDrag(): void {
  pending = null;
  stopAutoScroll();
  setBodyDragging(false);
  if (!active) return;
  const cur = active;
  const vis = liveVisual ?? { x: cur.x, y: cur.y, scale: 0.58, rotate: 0 };
  liveVisual = null;
  active = null;

  const returnRect = findPostHostRect(cur.post.id, cur.sourceRect);
  startSettle(
    {
      id: ++settleSeq,
      mode: 'cancel',
      post: cur.post,
      fromX: vis.x,
      fromY: vis.y,
      fromScale: vis.scale,
      fromRotate: vis.rotate,
      toX: returnRect.left + returnRect.width / 2,
      toY: returnRect.top + returnRect.height / 2,
      toScale: clamp(returnRect.width / CARD_LAYOUT_WIDTH, 0.85, 1.4),
    },
    220,
  );
}

export function pulseDropCategory(categoryId: string): void {
  flashCategoryId = categoryId;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashCategoryId = null;
  }, 650);
}
