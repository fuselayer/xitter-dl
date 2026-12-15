/**
 * X's icons, transcribed.
 *
 * These are X's own 24×24 path data, not lookalikes drawn from memory. An icon
 * that is *nearly* right is more jarring than an obviously different one,
 * because the eye catches the wrong stroke weight immediately — so the only
 * useful thing to do here was copy them exactly.
 *
 * All are outline icons at 24×24, designed to be rendered at 18.75px, which is
 * X's action-bar size (1.25em of a 15px base).
 */

export const ICONS = {
  /** Timeline reply bubble. */
  reply:
    'M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z',

  /** Two arrows in a loop. */
  repost:
    'M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z',

  /** Heart, outline. */
  like: 'M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z',

  /** Analytics bars, shown alongside view counts. */
  views:
    'M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z',

  /** Bookmark ribbon, outline. */
  bookmark:
    'M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z',
  bookmarkFilled:
    'M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5z',

  /** Upload arrow — X's share glyph. Reused for "copy link". */
  share:
    'M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z',

  /** The scalloped verified check. Filled, unlike the others. */
  verified:
    'M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81c-.66-1.31-1.91-2.19-3.34-2.19s-2.67.88-3.33 2.19c-1.4-.46-2.91-.2-3.92.81s-1.26 2.52-.8 3.91c-1.31.67-2.2 1.91-2.2 3.34s.89 2.67 2.2 3.34c-.46 1.39-.21 2.9.8 3.91s2.52 1.26 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.68-.88 3.34-2.19c1.39.45 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34zm-11.71 4.2L6.8 12.46l1.41-1.42 2.26 2.26 4.8-5.23 1.47 1.36-6.2 6.77z',

  /**
   * Open-in-new. X does not have this in the action bar; it is here because
   * "Open on X" is one of the two actions we can actually honour, and it needs
   * a glyph that does not imply we are posting anything.
   */
  externalLink:
    'M14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7zM19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2v7z',

  /** Magnifier, for the search field. */
  search:
    'M10.25 3.75c-3.59 0-6.5 2.91-6.5 6.5s2.91 6.5 6.5 6.5c1.795 0 3.419-.726 4.596-1.904 1.178-1.177 1.904-2.801 1.904-4.596 0-3.59-2.91-6.5-6.5-6.5zm-8.5 6.5c0-4.694 3.806-8.5 8.5-8.5s8.5 3.806 8.5 8.5c0 1.986-.682 3.815-1.824 5.262l4.781 4.781-1.414 1.414-4.781-4.781c-1.447 1.142-3.276 1.824-5.262 1.824-4.694 0-8.5-3.806-8.5-8.5z',

  /** Folder / tag outline for filing posts. */
  folder:
    'M3 6.5A2.5 2.5 0 0 1 5.5 4h3.59c.53 0 1.04.21 1.41.59L11.91 6H18.5A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11zm2.5-.5a.5.5 0 0 0-.5.5v11a.5.5 0 0 0 .5.5h13a.5.5 0 0 0 .5-.5v-9a.5.5 0 0 0-.5-.5h-7.41l-2-2H5.5z',

  /** Six-dot grip handle for dragging posts onto folders. */
  grip:
    'M9 6.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm6-11a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zm0 5.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z',

  /** Newspaper / document outline for X Articles. */
  article:
    'M4 3.5A1.5 1.5 0 0 1 5.5 2h10A1.5 1.5 0 0 1 17 3.5V19a3 3 0 0 1-3 3H6a2 2 0 0 1-2-2V3.5zm2 .5v16h8a1 1 0 0 0 1-1V4H6zm12 4h2a1.5 1.5 0 0 1 1.5 1.5V19a3 3 0 0 1-3 3h-1.1c.38-.59.6-1.27.6-2V8zm-10 0h5v2H8V8zm0 4h5v2H8v-2zm0 4h3v2H8v-2z',

  /** Small chevron for collapsible folder trees. */
  chevronRight:
    'M9.29 6.29a1 1 0 0 1 1.42 0l5 5a1 1 0 0 1 0 1.42l-5 5a1 1 0 1 1-1.42-1.42L13.59 12 9.29 7.71a1 1 0 0 1 0-1.42z',

  /** Magnifier plus for lightbox zoom-in. */
  zoomIn:
    'M10.5 3.5a7 7 0 1 0 4.24 12.56l4.85 4.85 1.41-1.41-4.85-4.85A7 7 0 0 0 10.5 3.5zm0 2a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm-1 2v2h-2v2h2v2h2v-2h2v-2h-2v-2h-2z',

  /** Magnifier minus for lightbox zoom-out. */
  zoomOut:
    'M10.5 3.5a7 7 0 1 0 4.24 12.56l4.85 4.85 1.41-1.41-4.85-4.85A7 7 0 0 0 10.5 3.5zm0 2a5 5 0 1 1 0 10 5 5 0 0 1 0-10zm-3 4v2h6v-2h-6z',
} as const;

export type IconName = keyof typeof ICONS;
