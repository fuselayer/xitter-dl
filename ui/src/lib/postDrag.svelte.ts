/** Pointer movement is coalesced before hit-testing. Only the preview reads the
 * coordinates; folder rows subscribe to the selected target. */
import type { PostView } from './types';

interface Point {
  x: number;
  y: number;
}

interface Gesture {
  pointerId: number;
  post: PostView;
  origin: Point;
  source: HTMLElement;
}

interface ActiveDrag extends Gesture {
  sourceRect: DOMRect;
  grabRatioX: number;
  grabRatioY: number;
  shiftKey: boolean;
  hoverId: string | null;
  hoverRect: DOMRect | null;
  overTab: boolean;
  hoverLabel: string | null;
  alreadyInHover: boolean;
}

interface Settle {
  post: PostView;
  dropped: boolean;
  target: DOMRect;
}

let pending: Gesture | null = null;
let active = $state<ActiveDrag | null>(null);
let settling = $state.raw<Settle | null>(null);
let flashCategoryId = $state<string | null>(null);
let flashTimer: ReturnType<typeof setTimeout> | undefined;
let pointer: Point = { x: 0, y: 0 };
let rail: HTMLElement | null = null;
let frame: number | null = null;
let lastFrameTime = $state(0);

export const activePostDrag = () => active;
// The spring can read the latest pointer even if its frame runs before the
// hit test. Only a completed hit test needs to wake a resting preview.
export const dragPosition = () => pointer;
export const dragFrameTime = () => lastFrameTime;
export const settlingPostDrag = () => settling;
export const flashedCategory = () => flashCategoryId;

export function completeSettle(finished: Settle) {
  if (settling === finished) settling = null;
}

function folderAt(point: Point) {
  return document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>('[data-drop-category]');
}

function scheduleFrame() {
  if (frame === null) frame = requestAnimationFrame(drawFrame);
}

function drawFrame(now: number) {
  frame = null;
  if (!active) return;
  const elapsed = lastFrameTime ? Math.min(now - lastFrameTime, 32) : 16;
  lastFrameTime = now;

  const folder = folderAt(pointer);
  const id = folder?.dataset.dropCategory ?? null;
  active.overTab = folder?.matches('button') ?? false;
  active.hoverRect = folder?.getBoundingClientRect() ?? null;
  if (id !== active.hoverId) {
    active.hoverId = id;
    active.hoverLabel = folder?.dataset.dropCategoryLabel ?? null;
    const post = active.post;
    active.alreadyInHover = !!id && (post.filings?.length
      ? post.filings.some(filing => filing.categoryId === id)
      : post.filed?.categoryId === id);
  }

  if (rail) {
    const rect = rail.getBoundingClientRect();
    if (pointer.x < rect.left || pointer.x > rect.right || pointer.y < rect.top || pointer.y > rect.bottom) return;
    const edge = 44;
    const speed = Math.max(0, 1 - (rect.bottom - pointer.y) / edge)
      - Math.max(0, 1 - (pointer.y - rect.top) / edge);
    const before = rail.scrollTop;
    if (speed) {
      const max = rail.scrollHeight - rail.clientHeight;
      const step = Math.sign(speed) * Math.max(1, Math.abs(speed) * 0.55 * elapsed);
      const next = Math.max(0, Math.min(max, before + step));
      if (next !== before) rail.scrollTop = next;
      if (next > 0 && next < max) scheduleFrame();
    }
  }
}

export function beginPostDrag(event: PointerEvent, post: PostView) {
  if (event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey || active) return;
  const source = (event.target as Element).closest<HTMLElement>('article.tweet');
  if (!source) return;
  pending = { post, source, pointerId: event.pointerId, origin: { x: event.clientX, y: event.clientY } };
}

export function movePostDrag(event: PointerEvent) {
  const gesture = active ?? pending;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  pointer = { x: event.clientX, y: event.clientY };
  if (!active && pending) {
    if (Math.hypot(pointer.x - pending.origin.x, pointer.y - pending.origin.y) < 6) return;
    const rect = pending.source.getBoundingClientRect();
    settling = null;
    active = {
      ...pending, sourceRect: rect,
      grabRatioX: Math.max(.08, Math.min(.92, (pending.origin.x - rect.left) / Math.max(1, rect.width))),
      grabRatioY: Math.max(.1, Math.min(.9, (pending.origin.y - rect.top) / Math.max(1, rect.height))),
      shiftKey: event.shiftKey, hoverId: null, hoverRect: null, hoverLabel: null,
      overTab: false, alreadyInHover: false,
    };
    pending = null;
    window.getSelection()?.removeAllRanges();
    document.body.classList.add('xdl-dragging-post');
    rail = document.querySelector('.right-pin.scroll');
    document.addEventListener('scroll', scheduleFrame, true);
    window.addEventListener('resize', scheduleFrame);
    lastFrameTime = 0;
    drawFrame(performance.now());
    return;
  }
  if (active) active.shiftKey = event.shiftKey;
  scheduleFrame();
}

export function updateDragModifier(event: KeyboardEvent) {
  if (active && event.key === 'Shift') active.shiftKey = event.shiftKey;
}

function finish(folder?: HTMLElement | null) {
  pending = null;
  if (!active) return;
  const source = active.source;
  settling = {
    post: active.post, dropped: !!folder,
    target: folder?.getBoundingClientRect() ??
      (source.isConnected ? source.getBoundingClientRect() : active.sourceRect),
  };
  active = null;
  rail = null;
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
  document.removeEventListener('scroll', scheduleFrame, true);
  window.removeEventListener('resize', scheduleFrame);
  document.body.classList.remove('xdl-dragging-post');
}

export function endPostDrag(event: PointerEvent) {
  if (event.pointerId !== (active ?? pending)?.pointerId) return null;
  // A release can land between frames or over a newly expanded subfolder.
  const folder = active && folderAt({ x: event.clientX, y: event.clientY });
  const categoryId = folder?.dataset.dropCategory;
  const dropped = active && categoryId ? {
    post: active.post, categoryId, categoryLabel: folder?.dataset.dropCategoryLabel ?? 'folder', shiftKey: event.shiftKey,
  } : null;
  finish(folder);
  return dropped;
}

export function cancelPostDrag(pointerId?: number) {
  if (pointerId !== undefined && pointerId !== (active ?? pending)?.pointerId) return;
  finish();
}

export function pulseDropCategory(categoryId: string) {
  flashCategoryId = categoryId;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flashCategoryId = null; }, 450);
}
