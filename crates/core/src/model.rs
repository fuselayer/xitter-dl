//! The domain model, and the contract with the frontend.
//!
//! ## Why entities carry indices instead of pre-rendered HTML
//!
//! X renders a tweet by slicing `full_text` at entity indices and wrapping the
//! slices in links. We could flatten that to HTML in Rust and send a string,
//! but then the frontend cannot restyle, cannot re-highlight search hits
//! inside a link, and cannot sanitise. So we send the text plus the raw
//! indices and let the renderer compose — the same thing X's own client does.
//!
//! ## A note on index units, which is a real trap
//!
//! X's indices are documented for the public API as Unicode code points, but
//! the web client slices them with JavaScript `String.slice`, which counts
//! UTF-16 code units. For any tweet containing an emoji or other astral-plane
//! character these disagree, and the wrong choice silently misplaces links by
//! one position per astral character.
//!
//! We do not guess. `EntityIndexUnits` records which convention the parser
//! believed, and the renderer *verifies* each slice by checking that
//! `text.slice(start, end)` actually equals the entity's own URL or tag
//! before styling it. A mismatch degrades to plain text rather than
//! corrupting the tweet. See `[Unverified — validate against live payloads]`
//! in the PRD; this is how we stay correct without that validation.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntityIndexUnits {
    /// Indices count UTF-16 code units, matching JavaScript string indexing.
    Utf16,
    /// Indices count Unicode scalar values.
    CodePoints,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entities {
    pub units: Option<EntityIndexUnits>,
    pub urls: Vec<UrlEntity>,
    pub mentions: Vec<MentionEntity>,
    pub hashtags: Vec<TagEntity>,
    pub symbols: Vec<TagEntity>,
    /// `legacy.extended_entities.media` count, used to decide whether to show
    /// a media grid. The media themselves live in `Tweet::media`.
    pub media_indices: Vec<(usize, usize)>,
}

impl Entities {
    pub fn is_empty(&self) -> bool {
        self.urls.is_empty()
            && self.mentions.is_empty()
            && self.hashtags.is_empty()
            && self.symbols.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UrlEntity {
    /// The `t.co` link as it appears in the text.
    pub url: String,
    /// What X displays: `github.com/foo/bar`.
    pub display: String,
    /// The real destination, straight from the payload.
    ///
    /// This is the field that lets us avoid unfurling `t.co` ourselves — a
    /// HEAD request to `t.co` would be an app-originated request to an
    /// X-owned host, which PRD §7.1 forbids and §7.7 spells out.
    pub expanded: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionEntity {
    pub handle: String,
    pub name: Option<String>,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagEntity {
    pub text: String,
    pub start: usize,
    pub end: usize,
}

/// Everything X needs to draw the author line.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Author {
    pub id: String,
    pub handle: String,
    pub name: String,
    pub avatar_url: Option<String>,
    /// Legacy verified (the pre-2023 checkmark).
    pub verified: bool,
    /// X Premium blue check. X renders these differently — `verified` gets the
    /// old badge, `blue_verified` the current one — so they are kept apart.
    pub blue_verified: bool,
    /// `blue` | `business` | `government` | `none`, when X supplies it.
    pub verified_type: Option<String>,
    /// The profile picture's bytes, filled in by the read layer from
    /// `media_blobs` by `avatar_url`. The parser never sets it — nothing in a
    /// payload knows whether the library holds the image.
    #[serde(default)]
    pub avatar_blob: Option<MediaBlob>,
    /// `square` for accounts X marks that way (business and brand accounts
    /// that uploaded a logo), `circle` for everyone else. X draws a square
    /// avatar without cropping it to a circle, so the shape has to survive
    /// parsing or the logo loses its corners.
    #[serde(default)]
    pub avatar_shape: AvatarShape,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AvatarShape {
    #[default]
    Circle,
    Square,
}

impl AvatarShape {
    /// X sends `Circle` / `Square`; anything else, and anything missing,
    /// renders as it always has.
    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some(v) if v.eq_ignore_ascii_case("square") => AvatarShape::Square,
            _ => AvatarShape::Circle,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Photo,
    Video,
    Gif,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub kind: MediaKind,
    /// Best still image available in the payload.
    ///
    /// Note `?name=orig` is *not* appended. Reaching for a larger variant than
    /// the page rendered is a new request to `pbs.twimg.com` originated by us,
    /// which PRD §7.5 scopes out of the default path. The URL is stored
    /// exactly as the payload gave it.
    pub url: String,
    pub alt_text: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// Progressive MP4 for video/GIF, highest bitrate variant in the payload.
    pub video_url: Option<String>,
    pub duration_ms: Option<i64>,
    /// The thumbnail this library actually holds, when it holds one.
    ///
    /// Never set by the payload parser — X sends no bytes. `db::read` fills it
    /// from the `media_blobs` table on the way out, which is why it lives on
    /// `Media` rather than in a parallel array the frontend has to zip: a
    /// photo, a quoted photo and a video poster then render through one
    /// component with one rule.
    #[serde(default)]
    pub blob: Option<MediaBlob>,
}

/// A stored thumbnail, keyed by content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaBlob {
    /// SHA-256 of the bytes, lowercase hex. Also the file name.
    pub hash: String,
    pub mime: String,
    pub bytes: i64,
}

impl Media {
    /// Width divided by height, for reserving layout space before the image
    /// loads. X does this too — it is why its timeline does not jump.
    pub fn aspect_ratio(&self) -> Option<f64> {
        match (self.width, self.height) {
            (Some(w), Some(h)) if w > 0 && h > 0 => Some(w as f64 / h as f64),
            _ => None,
        }
    }
}

/// A link preview card, straight from the payload's `card` object.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    /// X's card type, e.g. `summary_large_image`, `summary`, `player`.
    pub name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    /// The destination URL. X shows this as the small footer text.
    pub url: Option<String>,
    /// Display domain, derived from `url` — X shows `github.com`, not the path.
    pub domain: Option<String>,
    pub image_url: Option<String>,
    pub image_width: Option<i64>,
    pub image_height: Option<i64>,
}

/// Structural block type inside a full X Article's Draft.js `content_state`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ArticleBlockKind {
    Paragraph,
    Heading1,
    Heading2,
    Heading3,
    Blockquote,
    BulletItem,
    OrderedItem,
    Code,
    Divider,
    Image,
    Embed,
}

/// Inline formatting span within an article text block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleSpan {
    pub text: String,
    #[serde(default)]
    pub bold: bool,
    #[serde(default)]
    pub italic: bool,
    #[serde(default)]
    pub code: bool,
    #[serde(default)]
    pub strikethrough: bool,
    #[serde(default)]
    pub href: Option<String>,
}

/// One rendered block inside an X Article.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleBlock {
    pub kind: ArticleBlockKind,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub spans: Vec<ArticleSpan>,
    #[serde(default)]
    pub media_url: Option<String>,
    #[serde(default)]
    pub media_width: Option<i64>,
    #[serde(default)]
    pub media_height: Option<i64>,
    #[serde(default)]
    pub media_blob: Option<MediaBlob>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub embed_url: Option<String>,
    #[serde(default)]
    pub embed_tweet_id: Option<String>,
    #[serde(default)]
    pub embed_tweet: Option<Box<Tweet>>,
    #[serde(default)]
    pub language: Option<String>,
}

/// An inline media asset attached to an X Article.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleMedia {
    #[serde(default)]
    pub id: Option<String>,
    pub url: String,
    #[serde(default)]
    pub alt_text: Option<String>,
    #[serde(default)]
    pub width: Option<i64>,
    #[serde(default)]
    pub height: Option<i64>,
    #[serde(default)]
    pub blob: Option<MediaBlob>,
}

/// Long-form X Article (`article.article_results.result`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Article {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub preview_text: Option<String>,
    #[serde(default)]
    pub plain_text: Option<String>,
    #[serde(default)]
    pub blocks: Vec<ArticleBlock>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub cover_width: Option<i64>,
    #[serde(default)]
    pub cover_height: Option<i64>,
    #[serde(default)]
    pub cover_blob: Option<MediaBlob>,
    #[serde(default)]
    pub media: Vec<ArticleMedia>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub has_full_body: bool,
}

impl Article {
    /// Best plain-text body available for indexing and summarization.
    pub fn body_text(&self) -> String {
        if let Some(pt) = self.plain_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return pt.to_string();
        }
        let joined: Vec<&str> = self
            .blocks
            .iter()
            .map(|b| b.text.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if !joined.is_empty() {
            return joined.join("\n");
        }
        self.preview_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub likes: i64,
    pub reposts: i64,
    pub replies: i64,
    pub quotes: i64,
    pub bookmarks: i64,
    pub views: Option<i64>,
}

/// A post as the UI needs it, derived from `posts.raw_tweet` at read time.
///
/// Deriving rather than storing the parsed form is the PRD §9.2 strategy:
/// when X changes shape and we ship a new parser, every stored payload is
/// re-interpreted retroactively with no re-capture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tweet {
    pub id: String,
    pub author: Author,
    /// The text to display: `note_tweet` when present, else `full_text`.
    pub text: String,
    /// The `full_text`, when it differs from `text` because this is a long post.
    pub truncated_text: Option<String>,
    pub is_long_form: bool,
    pub entities: Entities,
    /// Unix seconds. `None` if X sent a timestamp we could not read.
    pub created_at: Option<i64>,
    pub lang: Option<String>,
    pub conversation_id: Option<String>,
    pub in_reply_to_id: Option<String>,
    pub in_reply_to_handle: Option<String>,
    pub metrics: Metrics,
    pub media: Vec<Media>,
    pub card: Option<Card>,
    /// Long-form X Article attached to this post, when present.
    #[serde(default)]
    pub article: Option<Article>,
    /// The quoted post, when this tweet quotes one.
    pub quoted: Option<Box<Tweet>>,
    /// Which parser version produced this. Stored with the row so a future
    /// re-parse can find records that predate a fix.
    pub parser_version: u32,
}

impl Tweet {
    /// What X shows under the avatar: `@handle`.
    pub fn handle(&self) -> String {
        format!("@{}", self.author.handle)
    }
}

/// Where a post sits in the user's folder tree.
///
/// `path` is resolved at read time so a row can name its folder without the
/// window holding a second copy of the tree. A manual filing is the user's
/// explicit decision: a classifier run never re-asks or overwrites one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filed {
    pub category_id: String,
    /// `Parent / Child`, or the label alone at the root.
    pub path: String,
    pub manual: bool,
}

/// A `Tweet` plus the local, user-specific state we layer on top.
///
/// Kept as a separate type from `Tweet` so that everything derived purely
/// from the X payload stays independently testable, with no database in
/// scope. `#[serde(flatten)]` means the frontend sees one flat object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostView {
    #[serde(flatten)]
    pub tweet: Tweet,

    /// When *we* observed the save.
    ///
    /// Null for anything captured from a backfill scroll, because X does not
    /// expose a bookmark timestamp anywhere in the payload (PRD §6.3). Only
    /// continuous capture can fill this in, having watched the save happen.
    /// The UI must label it "saved (observed)" and must never sort by it.
    pub bookmarked_at: Option<i64>,

    /// `entries[].sortIndex` — the entry-level ordering key. See the warning
    /// in `x::tweet` about this not living under `legacy`.
    pub sort_index: Option<String>,

    pub first_seen_at: i64,
    pub last_seen_at: Option<i64>,

    /// Set when a later capture covered this post's sort-index range and did
    /// not find it. The badge reads "no longer in your bookmarks" — never
    /// "deleted", because absence cannot distinguish deletion from an
    /// unbookmark, from filtering, or from a partial capture.
    pub removed_at: Option<i64>,

    /// `capture` | `file_import`
    pub source: String,

    /// First folder this post was filed in, if any. Kept for compatibility;
    /// full set lives in `filings`.
    pub filed: Option<Filed>,

    /// Every folder / tag this post belongs to. Empty means unfiled.
    #[serde(default)]
    pub filings: Vec<Filed>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_aspect_ratio_is_none_rather_than_dividing_by_zero() {
        let mut m = Media {
            kind: MediaKind::Photo,
            url: "u".into(),
            alt_text: None,
            width: Some(0),
            height: Some(100),
            video_url: None,
            duration_ms: None,
            blob: None,
        };
        assert_eq!(m.aspect_ratio(), None);

        m.width = Some(1200);
        m.height = Some(675);
        assert_eq!(m.aspect_ratio(), Some(1200.0 / 675.0));

        m.height = None;
        assert_eq!(m.aspect_ratio(), None);
    }
}
