/**
 * The Rust model, mirrored.
 *
 * These interfaces are the frontend half of the contract defined in
 * `crates/core/src/model.rs`. Every field name here is the camelCase form
 * serde produces from the Rust struct's snake_case field plus its
 * `#[serde(rename_all = "camelCase")]` attribute.
 *
 * If you change a Rust model type, change it here in the same commit. There is
 * no codegen yet — `tauri-specta` will replace this file at M2 (see PRD §7.3),
 * at which point drift becomes impossible rather than merely discouraged.
 */

/** Which convention an entity's `[start, end]` indices use. */
export type EntityIndexUnits = 'utf16' | 'codePoints';

export interface UrlEntity {
  /** The `t.co` link exactly as it appears in the text. */
  url: string;
  /** What X displays instead: `github.com/foo/bar`. */
  display: string;
  /**
   * The real destination, straight from the payload.
   *
   * This is why we never unfurl `t.co` ourselves — resolving it would be a
   * request to an X-owned host (PRD §7.7).
   */
  expanded: string;
  start: number;
  end: number;
}

export interface MentionEntity {
  handle: string;
  name: string | null;
  start: number;
  end: number;
}

export interface TagEntity {
  text: string;
  start: number;
  end: number;
}

export interface Entities {
  /**
   * `null` when the payload carried no indices to infer from. The renderer
   * verifies every slice regardless, so an unknown value is safe.
   */
  units: EntityIndexUnits | null;
  urls: UrlEntity[];
  mentions: MentionEntity[];
  hashtags: TagEntity[];
  symbols: TagEntity[];
  /** `[start, end]` pairs for media, used to strip t.co links out of the text. */
  mediaIndices: [number, number][];
}

export interface Author {
  id: string;
  handle: string;
  name: string;
  avatarUrl: string | null;
  /** Legacy verified — the pre-2023 checkmark. */
  verified: boolean;
  /** X Premium blue check. */
  blueVerified: boolean;
  verifiedType: string | null;
  /**
   * The stored profile picture, filled by the Rust read layer from
   * `media_blobs`. `null` means this library holds no picture for the account —
   * the avatar component falls back to a monogram.
   */
  avatarBlob: MediaBlob | null;
  /**
   * Accounts X marks `Square` uploaded a logo rather than a portrait; the
   * component draws those uncropped. Anything else is drawn as a circle.
   */
  avatarShape: AvatarShape;
}

export type AvatarShape = 'circle' | 'square';

export type MediaKind = 'photo' | 'video' | 'gif';

export interface Media {
  kind: MediaKind;
  /** Best still image in the payload. No `?name=orig` — see PRD §7.5. */
  url: string;
  altText: string | null;
  width: number | null;
  height: number | null;
  videoUrl: string | null;
  durationMs: number | null;
  /**
   * The thumbnail this library holds, when it holds one.
   *
   * `null` means "not archived", not "failed" — the payload may name an image
   * the app has never downloaded. Never set by the parser; the Rust read layer
   * fills it from the content-addressed store.
   */
  blob: MediaBlob | null;
}

/** A stored thumbnail. `hash` is the sha256 of its bytes, and its file name. */
export interface MediaBlob {
  hash: string;
  mime: string;
  bytes: number;
}

export interface Card {
  name: string | null;
  title: string | null;
  description: string | null;
  url: string | null;
  domain: string | null;
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
}

export interface Metrics {
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  bookmarks: number;
  /** `null` when the author has hidden view counts. Not the same as zero. */
  views: number | null;
}

export type ArticleBlockKind =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'blockquote'
  | 'bulletItem'
  | 'orderedItem'
  | 'code'
  | 'divider'
  | 'image'
  | 'embed';

export interface ArticleSpan {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  strikethrough: boolean;
  href: string | null;
}

export interface ArticleBlock {
  kind: ArticleBlockKind;
  text: string;
  spans: ArticleSpan[];
  mediaUrl: string | null;
  mediaWidth: number | null;
  mediaHeight: number | null;
  mediaBlob: MediaBlob | null;
  caption: string | null;
  embedUrl: string | null;
  embedTweetId: string | null;
  embedTweet: Tweet | null;
  language: string | null;
}

export interface ArticleMedia {
  id: string | null;
  url: string;
  altText: string | null;
  width: number | null;
  height: number | null;
  blob: MediaBlob | null;
}

export interface Article {
  id: string;
  title: string;
  previewText: string | null;
  plainText: string | null;
  blocks: ArticleBlock[];
  coverUrl: string | null;
  coverWidth: number | null;
  coverHeight: number | null;
  coverBlob: MediaBlob | null;
  media: ArticleMedia[];
  url: string | null;
  hasFullBody: boolean;
}

export interface LightboxItem {
  blob: MediaBlob;
  alt: string;
  caption?: string | null;
  width?: number | null;
  height?: number | null;
  externalUrl?: string | null;
  kindLabel?: string | null;
}

export interface Tweet {
  id: string;
  author: Author;
  /** The text to display: `note_tweet` when present, else `full_text`. */
  text: string;
  /** The truncated `full_text`, when this is a long post. */
  truncatedText: string | null;
  isLongForm: boolean;
  entities: Entities;
  /** Unix seconds. */
  createdAt: number | null;
  lang: string | null;
  conversationId: string | null;
  inReplyToId: string | null;
  inReplyToHandle: string | null;
  metrics: Metrics;
  media: Media[];
  card: Card | null;
  article: Article | null;
  quoted: Tweet | null;
  parserVersion: number;
}

/** A `Tweet` plus local, user-specific state. Flattened by serde. */
export interface PostView extends Tweet {
  /**
   * When *we* observed the save.
   *
   * `null` for anything from a backfill scroll, because X exposes no bookmark
   * timestamp anywhere in the payload (PRD §6.3). Only continuous capture can
   * fill this in. Never sort by it, and always label it "saved (observed)".
   */
  bookmarkedAt: number | null;
  /** `entries[].sortIndex` — X's own bookmark ordering key. */
  sortIndex: string | null;
  firstSeenAt: number;
  lastSeenAt: number | null;
  /**
   * Set when a later capture covered this post's range and did not find it.
   *
   * The badge reads "no longer in your bookmarks" — never "deleted", because
   * absence cannot distinguish deletion from an unbookmark, from filtering, or
   * from a partial capture.
   */
  removedAt: number | null;
  source: string;
  /** First folder this post was filed in, with its full path, or null. */
  filed: Filed | null;
  /** All folders/tags this post belongs to. */
  filings: Filed[];
}

export interface Filed {
  categoryId: string;
  /** `Parent / Child`, resolved by the backend so a row can name its folder. */
  path: string;
  /** True when the user filed it by hand; a run never re-asks those. */
  manual: boolean;
}

export interface SearchHit {
  post: PostView;
  /** Fused RRF score. Ordering only — never display it. */
  score: number;
  /** Match context with `[` `]` around hits, when a retriever produced one. */
  snippet: string | null;
  /** Which retrievers matched: `unicode61`, `trigram`, later `vector`. */
  matched: string[];
}

export interface Category {
  id: string;
  parentId: string | null;
  label: string;
  /** What belongs in it, in a sentence. Read by the classifier. */
  criteria: string;
  position: number;
  /** Posts filed directly in this folder. */
  own: number;
  /** Posts filed here or anywhere below. */
  total: number;
}

/** One provider the UI can offer, as the backend defines it. */
export interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  /** What the provider's free tier actually accepts. */
  requestsPerMinute: number;
  /** One line about that pace, shown beside the field. */
  note: string;
}

export interface ProviderView {
  id: string;
  baseUrl: string;
  model: string;
  requestsPerMinute: number;
}

export interface ClassifyStatus {
  total: number;
  filed: number;
  /** Bookmarks with no verdict, or one reached under folders that changed. */
  pending: number;
  lastAt: number | null;
}

export interface InferenceView {
  provider: ProviderView;
  presets: ProviderPreset[];
  hasKey: boolean;
  /** Last four characters, for recognising which key is saved. Never the key. */
  keyHint: string | null;
  sendImages: boolean;
  status: ClassifyStatus;
}

export interface ClassifyProgress {
  done: number;
  considered: number;
  failed: number;
  /** The provider's words for the first failure, or what the run is waiting on. */
  message?: string | null;
}

export interface RunReport {
  considered: number;
  filed: number;
  failed: number;
  unsorted: number;
  rateLimited: boolean;
  inputTokens: number;
  outputTokens: number;
  model: string;
  firstError: string | null;
  cancelled: boolean;
}

export interface ClassifyDone {
  report: RunReport;
  status: ClassifyStatus;
}

export interface TestResult {
  model: string;
  /** The model's probability that the probe sentence is a test message. */
  yes: number | null;
  latencyMs: number;
}

export interface LibraryStats {
  posts: number;
  bookmarks: number;
  authors: number;
  media: number;
  payloads: number;
  /** Posts flagged as no longer present in a later capture. */
  removed: number;
  /** Bookmarks not filed into any folder yet. */
  unfiled: number;
}

/** Sentinel category ID representing bookmarks with no folder assignment. */
export const UNFILED_FILTER = '__unfiled__';

export type SortOrder =
  | 'bookmarkOrder'
  | 'newestPosted'
  | 'oldestPosted'
  | 'mostLiked'
  | 'mostViewed'
  | 'recentlyFiled';

export type SearchSort = 'relevance' | SortOrder;

export interface ImportResult {
  files: number;
  seen: number;
  new: number;
  updated: number;
  payloads: number;
  /** Thumbnails newly stored by this import. */
  media: number;
  /** Posts this import changed; empty when the list would have been too long. */
  changed: string[];
  problems: string[];
  library: LibraryStats;
}
