/**
 * Shared pointer-driven drag state for filing tweets directly onto folders.
 *
 * Uses pointer events + `document.elementsFromPoint` instead of HTML5
 * `draggable` so dragging works reliably inside WebView2 with zero ghost
 * artifacts, clean 6px motion threshold, live hover badges, and gentle sidebar
 * auto-scrolling.
 */
import type { PostView } from './types';

export interface PostDragActive {
  post: PostView;
  x: number;
  y: number;
  shiftKey: boolean;
  hoverId: string | null;
  hoverLabel: string | null;
  alreadyInHover: boolean;
}

export interface DroppedPost {
  post: PostView;
  categoryId: string;
  categoryLabel: string;
  shiftKey: boolean;
}

let pending = $state<{ post: PostView; x: number; y: number; shiftKey: boolean } | null>(null);
let active = $state<PostDragActive | null>(null);
let flashCategoryId = $state<string | null>(null);
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let autoScrollDir = 0;
let autoScrollEl: HTMLElement | null = null;
let autoScrollRaf: number | undefined;

export function activePostDrag(): PostDragActive | null {
  return active;
}

export function flashedCategory(): string | null {
  return flashCategoryId;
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
  for (const el of hits) {
    if (!(el instanceof HTMLElement)) continue;
    const found = el.closest<HTMLElement>('[data-drop-category]');
    if (found?.dataset.dropCategory) {
      targetId = found.dataset.dropCategory;
      targetLabel = found.dataset.dropCategoryLabel ?? 'folder';
      break;
    }
  }
  active.hoverId = targetId;
  active.hoverLabel = targetLabel;
  active.alreadyInHover = targetId ? postHasCategory(active.post, targetId) : false;
}

export function beginPostDrag(event: PointerEvent, post: PostView): void {
  if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
  pending = {
    post,
    x: event.clientX,
    y: event.clientY,
    shiftKey: event.shiftKey,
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
      shiftKey: event.shiftKey || pending.shiftKey,
      hoverId: null,
      hoverLabel: null,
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
  active = null;
  if (!cur.hoverId) return null;
  return {
    post: cur.post,
    categoryId: cur.hoverId,
    categoryLabel: cur.hoverLabel ?? 'folder',
    shiftKey: cur.shiftKey,
  };
}

export function cancelPostDrag(): void {
  pending = null;
  active = null;
  stopAutoScroll();
  setBodyDragging(false);
}

export function pulseDropCategory(categoryId: string): void {
  flashCategoryId = categoryId;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashCategoryId = null;
  }, 650);
}
