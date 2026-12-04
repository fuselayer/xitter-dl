//! Turning one `tweet_results.result` subtree into a [`Tweet`].
//!
//! ## Tolerance policy
//!
//! Every field is optional and every lookup is a `pointer()` that returns
//! `Option`. This is not laziness — X ships response-shape changes on its own
//! schedule, and the failure mode we must avoid is a parser that throws and
//! loses a payload we already hold. A tweet with a missing view count is fine.
//! A tweet that fails to parse is data loss.
//!
//! The only hard requirement is an ID, because without one we cannot dedupe
//! or key the row.

use std::collections::{BTreeSet, HashMap};

use serde_json::Value;

use crate::model::{
    Article, ArticleBlock, ArticleBlockKind, ArticleMedia, ArticleSpan, Author, AvatarShape, Card,
    Entities, EntityIndexUnits, Media, MediaKind, MentionEntity, Metrics, TagEntity, Tweet,
    UrlEntity,
};
use crate::x::date::parse_x_timestamp;

/// Bump when the output of this module changes meaning. Stored on each row so
/// a later fix can find the records that predate it.
pub const PARSER_VERSION: u32 = 1;

// ── JSON helpers ─────────────────────────────────────────────────────────────
// Small and boring on purpose. `pointer()` returns Option, which is exactly
// the shape we want; these just save repeating the type dance.

fn s<'a>(v: &'a Value, ptr: &str) -> Option<&'a str> {
    v.pointer(ptr)?.as_str().filter(|s| !s.is_empty())
}

fn i(v: &Value, ptr: &str) -> Option<i64> {
    let n = v.pointer(ptr)?;
    n.as_i64().or_else(|| n.as_str().and_then(|s| s.parse().ok()))
}

fn b(v: &Value, ptr: &str) -> bool {
    v.pointer(ptr).and_then(Value::as_bool).unwrap_or(false)
}

fn indices(v: &Value) -> Option<(usize, usize)> {
    let a = v.get("indices")?.as_array()?;
    if a.len() != 2 {
        return None;
    }
    Some((a[0].as_u64()? as usize, a[1].as_u64()? as usize))
}

/// `https://github.com/foo/bar` -> `github.com`
///
/// Hand-rolled rather than pulling in the `url` crate: this is the only URL
/// work core does, and it must not fail on the malformed strings that show up
/// in real payloads.
fn domain_of(url: &str) -> Option<String> {
    let after_scheme = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    let host = after_scheme.split(['/', '?', '#']).next()?;
    if host.is_empty() {
        return None;
    }
    // Strip a leading `www.` the way X does when it shows the card footer.
    let host = host.strip_prefix("www.").unwrap_or(host);
    Some(host.to_ascii_lowercase())
}

// ── Entry point ──────────────────────────────────────────────────────────────

/// Parse a `tweet_results.result` value.
///
/// Handles the two wrappers X puts around tweets, and returns `None` for the
/// tombstones it uses for deleted or withheld posts.
pub fn parse_tweet_result(value: &Value) -> Option<Tweet> {
    let result = match value.get("__typename").and_then(Value::as_str) {
        // A visibility-filtered tweet is a normal tweet one level down. Not
        // unwrapping this is the single most common cause of "my parser
        // randomly returns nothing".
        Some("TweetWithVisibilityResults") => value.get("tweet")?,
        // Deleted, or withheld in the viewer's region. Nothing to store.
        Some("TweetTombstone") => return None,
        _ => value,
    };

    parse_tweet(result)
}

/// Parse an unwrapped tweet object (the thing with `legacy` on it).
pub fn parse_tweet(v: &Value) -> Option<Tweet> {
    let id = s(v, "/rest_id")
        .or_else(|| s(v, "/legacy/id_str"))
        .map(str::to_owned)?;

    let legacy = v.get("legacy").unwrap_or(v);

    // ── long-form text ───────────────────────────────────────────────────────
    // `note_tweet` is the real body of a long post. `full_text` for such a
    // post is truncated with an ellipsis and a t.co link to the rest, so
    // preferring the wrong one silently loses the end of every long tweet.
    let note_text = s(v, "/note_tweet/note_tweet_results/result/text").map(str::to_owned);
    let full_text = s(legacy, "/full_text").map(str::to_owned);
    let is_long_form = note_text.is_some();

    // Entities must come from whichever text we chose — mixing a note body
    // with legacy indices misplaces every link in it.
    //
    // Note the shape difference between the two branches, which is a real
    // trap: a note's `entity_set` *is* the entity container, while a legacy
    // tweet nests the same fields one level deeper under `entities`. Passing
    // `legacy` where `legacy.entities` was meant yields an empty entity list
    // rather than an error, so every link, mention and hashtag silently loses
    // its styling.
    let entities = if is_long_form {
        parse_entities(
            v.pointer("/note_tweet/note_tweet_results/result/entity_set")
                .unwrap_or(&Value::Null),
            legacy,
        )
    } else {
        parse_entities(legacy.get("entities").unwrap_or(legacy), legacy)
    };

    let article = parse_article(v, &entities);
    let text = note_text
        .clone()
        .or_else(|| full_text.clone())
        .or_else(|| article.as_ref().map(|a| a.title.clone()))?;

    Some(Tweet {
        id,
        author: parse_author(v),
        text,
        truncated_text: if is_long_form { full_text } else { None },
        is_long_form,
        entities,
        created_at: s(legacy, "/created_at").and_then(parse_x_timestamp),
        lang: s(legacy, "/lang").map(str::to_owned),
        conversation_id: s(legacy, "/conversation_id_str").map(str::to_owned),
        in_reply_to_id: s(legacy, "/in_reply_to_status_id_str").map(str::to_owned),
        in_reply_to_handle: s(legacy, "/in_reply_to_screen_name").map(str::to_owned),
        metrics: parse_metrics(v, legacy),
        media: parse_media(legacy),
        card: parse_card(v),
        article,
        quoted: v
            .pointer("/quoted_status_result/result")
            .and_then(parse_tweet_result)
            .map(Box::new),
        parser_version: PARSER_VERSION,
    })
}

// ── Author ───────────────────────────────────────────────────────────────────

fn parse_author(v: &Value) -> Author {
    // X moved these from `legacy` to `core` in 2024 and kept both for a
    // while. Read `core` first, fall back to `legacy`; that ordering matters
    // because on some responses `legacy` is stale.
    let user = v.pointer("/core/user_results/result").unwrap_or(&Value::Null);

    let handle = s(user, "/core/screen_name")
        .or_else(|| s(user, "/legacy/screen_name"))
        .unwrap_or("unknown")
        .to_owned();

    let name = s(user, "/core/name")
        .or_else(|| s(user, "/legacy/name"))
        .unwrap_or(&handle)
        .to_owned();

    let avatar_url = s(user, "/avatar/image_url")
        .or_else(|| s(user, "/legacy/profile_image_url_https"))
        .map(str::to_owned);

    let verified_type = s(user, "/verification/verified_type")
        .or_else(|| s(user, "/legacy/verified_type"))
        .map(str::to_owned);

    // Business and brand accounts can upload a square logo; X says so here and
    // draws the picture uncropped. Current payloads hoist it onto the user
    // result, beside `avatar`; older ones (and the v1.1 shape) keep it on
    // `legacy`, so both are read. Measured: 1,267 circles and 141 squares
    // across the stored payloads, all of them at the hoisted path.
    let avatar_shape = AvatarShape::parse(
        s(user, "/profile_image_shape").or_else(|| s(user, "/legacy/profile_image_shape")),
    );

    Author {
        id: s(user, "/rest_id").unwrap_or_default().to_owned(),
        handle,
        name,
        avatar_url,
        verified: b(user, "/legacy/verified") || b(user, "/verification/verified"),
        blue_verified: b(user, "/is_blue_verified"),
        verified_type,
        // Whether the library holds the picture is a read-time question.
        avatar_blob: None,
        avatar_shape,
    }
}

// ── Metrics ──────────────────────────────────────────────────────────────────

fn parse_metrics(v: &Value, legacy: &Value) -> Metrics {
    Metrics {
        likes: i(legacy, "/favorite_count").unwrap_or(0),
        reposts: i(legacy, "/retweet_count").unwrap_or(0),
        replies: i(legacy, "/reply_count").unwrap_or(0),
        quotes: i(legacy, "/quote_count").unwrap_or(0),
        bookmarks: i(legacy, "/bookmark_count").unwrap_or(0),
        // Arrives as a *string* and is sometimes absent entirely when the
        // author has hidden view counts. Not an error, just missing.
        views: i(v, "/views/count"),
    }
}

// ── Entities ─────────────────────────────────────────────────────────────────

/// Build the entity set.
///
/// `text_source` is where the text's own entities live (either `legacy` or the
/// note's `entity_set`); `media_source` is always `legacy`, because media is
/// never part of a note's entity set.
fn parse_entities(text_source: &Value, media_source: &Value) -> Entities {
    let urls = text_source
        .get("urls")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|u| {
                    let (start, end) = indices(u)?;
                    Some(UrlEntity {
                        url: s(u, "/url").unwrap_or_default().to_owned(),
                        display: s(u, "/display_url")
                            .or_else(|| s(u, "/expanded_url"))
                            .unwrap_or_default()
                            .to_owned(),
                        // The real destination. This is what replaces t.co
                        // unfurling — see model.rs and PRD §7.7.
                        expanded: s(u, "/expanded_url")
                            .or_else(|| s(u, "/url"))
                            .unwrap_or_default()
                            .to_owned(),
                        start,
                        end,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mentions = text_source
        .get("user_mentions")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let (start, end) = indices(m)?;
                    Some(MentionEntity {
                        handle: s(m, "/screen_name").unwrap_or_default().to_owned(),
                        name: s(m, "/name").map(str::to_owned),
                        start,
                        end,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let tags = |key: &str| -> Vec<TagEntity> {
        text_source
            .get(key)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|t| {
                        let (start, end) = indices(t)?;
                        Some(TagEntity {
                            text: s(t, "/text").unwrap_or_default().to_owned(),
                            start,
                            end,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    let media_indices = media_source
        .pointer("/extended_entities/media")
        .or_else(|| media_source.pointer("/entities/media"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(indices).collect())
        .unwrap_or_default();

    Entities {
        // The web client slices with JS String.slice, so UTF-16 is the likelier
        // convention. The renderer verifies each slice regardless and falls
        // back to plain text on a mismatch, so a wrong guess here degrades
        // rather than corrupts.
        units: Some(EntityIndexUnits::Utf16),
        urls,
        mentions,
        hashtags: tags("hashtags"),
        symbols: tags("symbols"),
        media_indices,
    }
}

// ── Media ────────────────────────────────────────────────────────────────────

fn parse_media(legacy: &Value) -> Vec<Media> {
    // `extended_entities` is the one with video variants; `entities.media` is
    // the degraded copy. Prefer the former, fall back to the latter.
    let items = legacy
        .pointer("/extended_entities/media")
        .or_else(|| legacy.pointer("/entities/media"))
        .and_then(Value::as_array);

    let Some(items) = items else {
        return Vec::new();
    };

    items
        .iter()
        .filter_map(|m| {
            let kind = match s(m, "/type") {
                Some("photo") => MediaKind::Photo,
                Some("video") => MediaKind::Video,
                Some("animated_gif") => MediaKind::Gif,
                _ => return None,
            };

            // Highest-bitrate progressive MP4. X itself plays the HLS
            // manifest, but we are archiving a file, not streaming.
            let video_url = m
                .pointer("/video_info/variants")
                .and_then(Value::as_array)
                .and_then(|vs| {
                    vs.iter()
                        .filter(|v| s(v, "/content_type") == Some("video/mp4"))
                        .max_by_key(|v| i(v, "/bitrate").unwrap_or(0))
                })
                .and_then(|v| s(v, "/url"))
                .map(str::to_owned);

            let url = s(m, "/media_url_https").or_else(|| s(m, "/media_url"))?.to_owned();

            // Prefer `original_info` (true pixel dimensions) over `sizes`,
            // which describes display buckets rather than the image.
            let width = i(m, "/original_info/width").or_else(|| i(m, "/sizes/large/w"));
            let height = i(m, "/original_info/height").or_else(|| i(m, "/sizes/large/h"));

            Some(Media {
                kind,
                url,
                alt_text: s(m, "/ext_alt_text").map(str::to_owned),
                width,
                height,
                video_url,
                duration_ms: i(m, "/video_info/duration_millis"),
                // The parser only ever describes what X sent. Local bytes are
                // attached by `db::read`.
                blob: None,
            })
        })
        .collect()
}

// ── Card ─────────────────────────────────────────────────────────────────────

/// Parse a link-preview card.
///
/// The card is a `binding_values` list of key/value pairs with a type tag per
/// value, which is why this looks like a lookup table rather than a struct
/// read. Image keys differ per card type, so several are tried in order.
fn parse_card(v: &Value) -> Option<Card> {
    let card = v.get("card")?;
    let bindings = card.pointer("/legacy/binding_values").and_then(Value::as_array)?;

    let string_at = |key: &str| -> Option<String> {
        bindings
            .iter()
            .find(|b| s(b, "/key") == Some(key))
            .and_then(|b| s(b, "/value/string_value"))
            .map(str::to_owned)
    };

    let image_at = |key: &str| -> Option<(String, Option<i64>, Option<i64>)> {
        let val = bindings
            .iter()
            .find(|b| s(b, "/key") == Some(key))?
            .pointer("/value/image_value")?;
        Some((s(val, "/url")?.to_owned(), i(val, "/width"), i(val, "/height")))
    };

    // Order matters: the first key present wins, largest image first.
    let image = [
        "photo_image_full_size_original",
        "summary_photo_image_original",
        "thumbnail_image_original",
        "player_image_original",
        "thumbnail_image",
    ]
    .iter()
    .find_map(|k| image_at(k));

    let card = Card {
        name: s(card, "/legacy/name")
            .or_else(|| s(card, "/name"))
            .map(str::to_owned),
        title: string_at("title"),
        description: string_at("description"),
        url: string_at("card_url")
            .or_else(|| string_at("vanity_url"))
            .or_else(|| string_at("domain")),
        domain: string_at("vanity_url")
            .as_deref()
            .and_then(domain_of)
            .or_else(|| string_at("card_url").as_deref().and_then(domain_of)),
        image_url: image.as_ref().map(|(u, _, _)| u.clone()),
        image_width: image.as_ref().and_then(|(_, w, _)| *w),
        image_height: image.as_ref().and_then(|(_, _, h)| *h),
    };

    // A card with nothing in it is noise; do not store an empty object that
    // the UI then has to special-case.
    if card.title.is_none() && card.description.is_none() && card.image_url.is_none() {
        return None;
    }
    Some(card)
}

// ── Article ──────────────────────────────────────────────────────────────────

/// Parse an X Article (`article.article_results.result`) attached to a tweet.
fn parse_article(v: &Value, entities: &Entities) -> Option<Article> {
    let art = v
        .pointer("/article/article_results/result")
        .or_else(|| v.pointer("/article_results/result"))?;

    let id = s(art, "/rest_id")
        .or_else(|| s(art, "/id"))
        .unwrap_or_default()
        .to_owned();
    let title = s(art, "/title").unwrap_or_default().to_owned();
    let preview_text = s(art, "/preview_text").map(str::to_owned);
    let plain_text = s(art, "/plain_text").map(str::to_owned);
    let content_state = art.get("content_state");

    if title.is_empty() && plain_text.is_none() && content_state.is_none() {
        return None;
    }

    let cover_url = s(art, "/cover_media/media_info/original_img_url")
        .or_else(|| s(art, "/cover_media/media_url_https"))
        .map(str::to_owned);
    let cover_width = i(art, "/cover_media/media_info/original_img_width");
    let cover_height = i(art, "/cover_media/media_info/original_img_height");

    let mut media = Vec::new();
    let mut media_by_key: HashMap<String, ArticleMedia> = HashMap::new();
    if let Some(items) = art.get("media_entities").and_then(Value::as_array) {
        for item in items {
            let Some(url) = s(item, "/media_info/original_img_url")
                .or_else(|| s(item, "/media_url_https"))
                .map(str::to_owned)
            else {
                continue;
            };
            let entry = ArticleMedia {
                id: s(item, "/media_id")
                    .or_else(|| s(item, "/media_key"))
                    .or_else(|| s(item, "/id"))
                    .map(str::to_owned),
                url,
                alt_text: s(item, "/media_info/alt_text")
                    .or_else(|| s(item, "/alt_text"))
                    .or_else(|| s(item, "/ext_alt_text"))
                    .map(str::to_owned),
                width: i(item, "/media_info/original_img_width"),
                height: i(item, "/media_info/original_img_height"),
                blob: None,
            };
            for key_ptr in ["/media_id", "/media_key", "/id"] {
                if let Some(k) = s(item, key_ptr) {
                    media_by_key.insert(k.to_owned(), entry.clone());
                }
            }
            media.push(entry);
        }
    }

    let blocks = content_state
        .map(|cs| parse_article_blocks(cs, &media_by_key))
        .unwrap_or_default();

    let url = entities
        .urls
        .iter()
        .find(|u| u.expanded.contains("/i/article/") || u.expanded.contains("/article/"))
        .map(|u| u.expanded.clone())
        .or_else(|| (!id.is_empty()).then(|| format!("https://x.com/i/article/{id}")));

    let has_full_body =
        !blocks.is_empty() || plain_text.as_deref().is_some_and(|t| !t.trim().is_empty());

    Some(Article {
        id,
        title,
        preview_text,
        plain_text,
        blocks,
        cover_url,
        cover_width,
        cover_height,
        cover_blob: None,
        media,
        url,
        has_full_body,
    })
}

/// Build an entity-key lookup supporting both Draft.js object maps and X's array maps.
fn parse_entity_map(cs: &Value) -> HashMap<String, &Value> {
    let mut map = HashMap::new();
    match cs.get("entityMap") {
        Some(Value::Object(obj)) => {
            for (k, v) in obj {
                map.insert(k.clone(), v);
            }
        }
        Some(Value::Array(arr)) => {
            for item in arr {
                let key = item
                    .get("key")
                    .and_then(|k| k.as_str().map(str::to_owned).or_else(|| k.as_i64().map(|n| n.to_string())));
                if let (Some(k), Some(val)) = (key, item.get("value")) {
                    map.insert(k, val);
                }
            }
        }
        _ => {}
    }
    map
}

fn parse_article_blocks(cs: &Value, media_by_key: &HashMap<String, ArticleMedia>) -> Vec<ArticleBlock> {
    let Some(raw_blocks) = cs.get("blocks").and_then(Value::as_array) else {
        return Vec::new();
    };
    let entity_map = parse_entity_map(cs);
    let mut out = Vec::with_capacity(raw_blocks.len());

    for block in raw_blocks {
        let block_type = s(block, "/type").unwrap_or("unstyled");
        let text = block.get("text").and_then(Value::as_str).unwrap_or_default();

        if block_type == "atomic" {
            if let Some(atomic) = parse_atomic_block(block, &entity_map, media_by_key) {
                out.push(atomic);
            }
            continue;
        }

        let kind = match block_type {
            "header-one" => ArticleBlockKind::Heading1,
            "header-two" => ArticleBlockKind::Heading2,
            "header-three" => ArticleBlockKind::Heading3,
            "blockquote" => ArticleBlockKind::Blockquote,
            "unordered-list-item" => ArticleBlockKind::BulletItem,
            "ordered-list-item" => ArticleBlockKind::OrderedItem,
            "code-block" => ArticleBlockKind::Code,
            _ => ArticleBlockKind::Paragraph,
        };

        let spans = parse_block_spans(block, text, &entity_map);
        out.push(ArticleBlock {
            kind,
            text: text.to_owned(),
            spans,
            media_url: None,
            media_width: None,
            media_height: None,
            media_blob: None,
            caption: None,
            embed_url: None,
            embed_tweet_id: None,
            embed_tweet: None,
            language: None,
        });
    }

    out
}

fn parse_atomic_block(
    block: &Value,
    entity_map: &HashMap<String, &Value>,
    media_by_key: &HashMap<String, ArticleMedia>,
) -> Option<ArticleBlock> {
    let first_key = block
        .get("entityRanges")
        .and_then(Value::as_array)?
        .first()
        .and_then(|r| {
            r.get("key")
                .and_then(|k| k.as_str().map(str::to_owned).or_else(|| k.as_i64().map(|n| n.to_string())))
        })?;
    let entity = entity_map.get(&first_key)?;
    let etype = s(entity, "/type").unwrap_or_default();
    let data = entity.get("data").unwrap_or(&Value::Null);

    match etype {
        "MEDIA" => {
            let media_id = data
                .pointer("/mediaItems/0/mediaId")
                .or_else(|| data.pointer("/mediaItems/0/media_id"))
                .or_else(|| data.get("mediaId"))
                .or_else(|| data.get("media_id"))
                .and_then(Value::as_str);
            let media = media_id.and_then(|id| media_by_key.get(id));
            let media_url = media
                .map(|m| m.url.clone())
                .or_else(|| s(data, "/url").map(str::to_owned));
            let caption = s(data, "/caption")
                .or_else(|| media.and_then(|m| m.alt_text.as_deref()))
                .map(str::to_owned);
            media_url.as_ref()?;
            Some(ArticleBlock {
                kind: ArticleBlockKind::Image,
                text: caption.clone().unwrap_or_default(),
                spans: Vec::new(),
                media_url,
                media_width: media.and_then(|m| m.width),
                media_height: media.and_then(|m| m.height),
                media_blob: None,
                caption,
                embed_url: None,
                embed_tweet_id: None,
                embed_tweet: None,
                language: None,
            })
        }
        "DIVIDER" => Some(ArticleBlock {
            kind: ArticleBlockKind::Divider,
            text: String::new(),
            spans: Vec::new(),
            media_url: None,
            media_width: None,
            media_height: None,
            media_blob: None,
            caption: None,
            embed_url: None,
            embed_tweet_id: None,
            embed_tweet: None,
            language: None,
        }),
        "MARKDOWN" => {
            let raw_md = s(data, "/markdown").unwrap_or_default();
            let (language, code) = unwrap_fenced_code(raw_md);
            Some(ArticleBlock {
                kind: ArticleBlockKind::Code,
                text: code,
                spans: Vec::new(),
                media_url: None,
                media_width: None,
                media_height: None,
                media_blob: None,
                caption: None,
                embed_url: None,
                embed_tweet_id: None,
                embed_tweet: None,
                language,
            })
        }
        "TWEET" => {
            let tweet_id = s(data, "/tweetId").or_else(|| s(data, "/tweet_id"))?;
            let embed_url = format!("https://x.com/i/status/{tweet_id}");
            Some(ArticleBlock {
                kind: ArticleBlockKind::Embed,
                text: embed_url.clone(),
                spans: Vec::new(),
                media_url: None,
                media_width: None,
                media_height: None,
                media_blob: None,
                caption: None,
                embed_url: Some(embed_url),
                embed_tweet_id: Some(tweet_id.to_owned()),
                embed_tweet: None,
                language: None,
            })
        }
        "LINK" => {
            let url = s(data, "/url").or_else(|| s(data, "/href"))?.to_owned();
            Some(ArticleBlock {
                kind: ArticleBlockKind::Embed,
                text: url.clone(),
                spans: Vec::new(),
                media_url: None,
                media_width: None,
                media_height: None,
                media_blob: None,
                caption: None,
                embed_url: Some(url),
                embed_tweet_id: None,
                embed_tweet: None,
                language: None,
            })
        }
        _ => None,
    }
}

fn unwrap_fenced_code(raw: &str) -> (Option<String>, String) {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        if let Some((lang_line, rest)) = after_open.split_once('\n') {
            let lang = lang_line.trim();
            let body = rest.trim_end().strip_suffix("```").unwrap_or(rest).trim_end_matches(['\r', '\n']);
            return (
                (!lang.is_empty()).then(|| lang.to_owned()),
                body.to_owned(),
            );
        }
    }
    (None, raw.to_owned())
}

fn utf16_byte_map(s: &str) -> Vec<usize> {
    let mut map = Vec::with_capacity(s.len() + 1);
    for (byte_idx, ch) in s.char_indices() {
        for _ in 0..ch.len_utf16() {
            map.push(byte_idx);
        }
    }
    map.push(s.len());
    map
}

fn parse_block_spans(
    block: &Value,
    text: &str,
    entity_map: &HashMap<String, &Value>,
) -> Vec<ArticleSpan> {
    if text.is_empty() {
        return Vec::new();
    }
    let u16_map = utf16_byte_map(text);
    let max_u16 = u16_map.len() - 1;
    let u16_to_byte = |pos: usize| -> usize { u16_map[pos.min(max_u16)] };

    #[derive(Clone, Default)]
    struct StyleRange {
        start: usize,
        end: usize,
        bold: bool,
        italic: bool,
        code: bool,
        strikethrough: bool,
    }
    struct LinkRange {
        start: usize,
        end: usize,
        href: String,
    }

    let mut styles = Vec::new();
    let mut links = Vec::new();
    let mut cuts = BTreeSet::new();
    cuts.insert(0usize);
    cuts.insert(text.len());

    if let Some(arr) = block.get("inlineStyleRanges").and_then(Value::as_array) {
        for item in arr {
            let Some(off) = item.get("offset").and_then(Value::as_u64) else { continue };
            let Some(len) = item.get("length").and_then(Value::as_u64) else { continue };
            let Some(style) = s(item, "/style") else { continue };
            let start = u16_to_byte(off as usize);
            let end = u16_to_byte((off + len) as usize);
            if end <= start {
                continue;
            }
            let mut sr = StyleRange { start, end, ..Default::default() };
            match style.to_ascii_uppercase().as_str() {
                "BOLD" => sr.bold = true,
                "ITALIC" => sr.italic = true,
                "CODE" => sr.code = true,
                "STRIKETHROUGH" => sr.strikethrough = true,
                _ => continue,
            }
            cuts.insert(start);
            cuts.insert(end);
            styles.push(sr);
        }
    }

    if let Some(arr) = block.get("entityRanges").and_then(Value::as_array) {
        for item in arr {
            let Some(off) = item.get("offset").and_then(Value::as_u64) else { continue };
            let Some(len) = item.get("length").and_then(Value::as_u64) else { continue };
            let key = item
                .get("key")
                .and_then(|k| k.as_str().map(str::to_owned).or_else(|| k.as_i64().map(|n| n.to_string())));
            let Some(key) = key else { continue };
            let Some(ent) = entity_map.get(&key) else { continue };
            let etype = s(ent, "/type").unwrap_or_default();
            if etype != "LINK" {
                continue;
            }
            let Some(href) = s(ent, "/data/url").or_else(|| s(ent, "/data/href")) else {
                continue;
            };
            let start = u16_to_byte(off as usize);
            let end = u16_to_byte((off + len) as usize);
            if end <= start {
                continue;
            }
            cuts.insert(start);
            cuts.insert(end);
            links.push(LinkRange { start, end, href: href.to_owned() });
        }
    }

    let boundaries: Vec<usize> = cuts.into_iter().collect();
    let mut out: Vec<ArticleSpan> = Vec::new();
    for pair in boundaries.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        if b <= a {
            continue;
        }
        let slice = &text[a..b];
        let mut bold = false;
        let mut italic = false;
        let mut code = false;
        let mut strikethrough = false;
        for sr in &styles {
            if sr.start <= a && b <= sr.end {
                bold |= sr.bold;
                italic |= sr.italic;
                code |= sr.code;
                strikethrough |= sr.strikethrough;
            }
        }
        let href = links
            .iter()
            .find(|lr| lr.start <= a && b <= lr.end)
            .map(|lr| lr.href.clone());

        if let Some(prev) = out.last_mut() {
            if prev.bold == bold
                && prev.italic == italic
                && prev.code == code
                && prev.strikethrough == strikethrough
                && prev.href == href
            {
                prev.text.push_str(slice);
                continue;
            }
        }
        out.push(ArticleSpan {
            text: slice.to_owned(),
            bold,
            italic,
            code,
            strikethrough,
            href,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn minimal_tweet() -> Value {
        json!({
            "__typename": "Tweet",
            "rest_id": "1000",
            "core": {
                "user_results": {
                    "result": {
                        "rest_id": "42",
                        "core": { "name": "Ada", "screen_name": "ada" },
                        "avatar": { "image_url": "https://pbs.twimg.com/a.jpg" },
                        "is_blue_verified": true
                    }
                }
            },
            "legacy": {
                "id_str": "1000",
                "full_text": "hello world",
                "created_at": "Wed Oct 10 20:19:24 +0000 2018",
                "lang": "en",
                "favorite_count": 7,
                "retweet_count": 2,
                "reply_count": 1,
                "quote_count": 0,
                "bookmark_count": 3,
                "entities": { "urls": [], "user_mentions": [], "hashtags": [] }
            },
            "views": { "count": "1234" }
        })
    }

    #[test]
    fn reads_the_avatar_shape_x_uses_for_business_accounts() {
        // X hoists the shape onto the user result, next to `avatar`. Only
        // square accounts get a value at all, so a missing field means circle.
        let mut v = minimal_tweet();
        assert_eq!(parse_tweet_result(&v).unwrap().author.avatar_shape, AvatarShape::Circle);

        v["core"]["user_results"]["result"]["profile_image_shape"] = json!("Square");
        assert_eq!(parse_tweet_result(&v).unwrap().author.avatar_shape, AvatarShape::Square);

        // Case is X's to change, not ours to trust.
        v["core"]["user_results"]["result"]["profile_image_shape"] = json!("square");
        assert_eq!(parse_tweet_result(&v).unwrap().author.avatar_shape, AvatarShape::Square);

        // The v1.1 shape, which older payloads and archives carry.
        v["core"]["user_results"]["result"]
            .as_object_mut()
            .unwrap()
            .remove("profile_image_shape");
        v["core"]["user_results"]["result"]["legacy"] = json!({ "profile_image_shape": "Square" });
        assert_eq!(parse_tweet_result(&v).unwrap().author.avatar_shape, AvatarShape::Square);
    }

    #[test]
    fn parses_a_minimal_tweet() {
        let t = parse_tweet_result(&minimal_tweet()).expect("should parse");
        assert_eq!(t.id, "1000");
        assert_eq!(t.text, "hello world");
        assert_eq!(t.author.handle, "ada");
        assert_eq!(t.author.name, "Ada");
        assert!(t.author.blue_verified);
        assert_eq!(t.metrics.likes, 7);
        assert_eq!(t.metrics.views, Some(1234)); // string in, number out
        assert_eq!(t.created_at, Some(1_539_202_764));
        assert!(!t.is_long_form);
    }

    #[test]
    fn unwraps_visibility_limited_tweets() {
        // Without this unwrap the parser silently returns nothing, which is
        // the most common "my exporter misses tweets" bug.
        let wrapped = json!({
            "__typename": "TweetWithVisibilityResults",
            "tweet": minimal_tweet()
        });
        let t = parse_tweet_result(&wrapped).expect("wrapper should be unwrapped");
        assert_eq!(t.id, "1000");
    }

    #[test]
    fn tombstones_are_skipped_not_errored() {
        let tomb = json!({ "__typename": "TweetTombstone", "tombstone": { "text": "gone" } });
        assert!(parse_tweet_result(&tomb).is_none());
    }

    #[test]
    fn prefers_note_tweet_text_for_long_posts() {
        let mut v = minimal_tweet();
        v["note_tweet"] = json!({
            "note_tweet_results": {
                "result": {
                    "text": "the full long body",
                    "entity_set": { "urls": [], "user_mentions": [], "hashtags": [] }
                }
            }
        });
        let t = parse_tweet_result(&v).unwrap();
        assert_eq!(t.text, "the full long body");
        assert_eq!(t.truncated_text.as_deref(), Some("hello world"));
        assert!(t.is_long_form);
    }

    #[test]
    fn a_missing_id_is_the_only_hard_failure() {
        let mut v = minimal_tweet();
        v.as_object_mut().unwrap().remove("rest_id");
        v["legacy"].as_object_mut().unwrap().remove("id_str");
        assert!(parse_tweet_result(&v).is_none());
    }

    #[test]
    fn reads_card_bindings() {
        let mut v = minimal_tweet();
        v["card"] = json!({
            "name": "summary_large_image",
            "legacy": {
                "binding_values": [
                    { "key": "title", "value": { "string_value": "A Title" } },
                    { "key": "description", "value": { "string_value": "A desc" } },
                    { "key": "card_url", "value": { "string_value": "https://www.example.com/x" } },
                    { "key": "summary_photo_image_original",
                      "value": { "image_value": { "url": "https://pbs.twimg.com/c.jpg", "width": 800, "height": 419 } } }
                ]
            }
        });
        let c = parse_tweet_result(&v).unwrap().card.unwrap();
        assert_eq!(c.title.as_deref(), Some("A Title"));
        assert_eq!(c.image_url.as_deref(), Some("https://pbs.twimg.com/c.jpg"));
        assert_eq!(c.domain.as_deref(), Some("example.com")); // www. stripped
        assert_eq!(c.image_width, Some(800));
    }

    #[test]
    fn reads_card_name_from_legacy_when_top_level_is_absent() {
        let mut v = minimal_tweet();
        v["card"] = json!({
            "legacy": {
                "name": "summary_large_image",
                "binding_values": [
                    { "key": "title", "value": { "string_value": "Legacy Card" } }
                ]
            }
        });
        let c = parse_tweet_result(&v).unwrap().card.unwrap();
        assert_eq!(c.name.as_deref(), Some("summary_large_image"));
        assert_eq!(c.title.as_deref(), Some("Legacy Card"));
    }

    #[test]
    fn empty_cards_are_dropped() {
        let mut v = minimal_tweet();
        v["card"] = json!({ "name": "summary", "legacy": { "binding_values": [] } });
        assert!(parse_tweet_result(&v).unwrap().card.is_none());
    }

    #[test]
    fn picks_highest_bitrate_mp4_for_video() {
        let mut v = minimal_tweet();
        v["legacy"]["extended_entities"] = json!({
            "media": [{
                "type": "video",
                "media_url_https": "https://pbs.twimg.com/thumb.jpg",
                "original_info": { "width": 1280, "height": 720 },
                "video_info": {
                    "duration_millis": 4200,
                    "variants": [
                        { "bitrate": 256000, "content_type": "video/mp4", "url": "https://v/low.mp4" },
                        { "bitrate": 2176000, "content_type": "video/mp4", "url": "https://v/high.mp4" },
                        { "content_type": "application/x-mpegURL", "url": "https://v/playlist.m3u8" }
                    ]
                }
            }]
        });
        let t = parse_tweet_result(&v).unwrap();
        assert_eq!(t.media.len(), 1);
        assert_eq!(t.media[0].kind, MediaKind::Video);
        assert_eq!(t.media[0].video_url.as_deref(), Some("https://v/high.mp4"));
        assert_eq!(t.media[0].duration_ms, Some(4200));
    }

    #[test]
    fn parses_entities_with_indices() {
        let mut v = minimal_tweet();
        v["legacy"]["full_text"] = json!("see https://t.co/abc now");
        v["legacy"]["entities"] = json!({
            "urls": [{
                "url": "https://t.co/abc",
                "display_url": "example.com/page",
                "expanded_url": "https://example.com/page",
                "indices": [4, 20]
            }],
            "user_mentions": [], "hashtags": []
        });
        let t = parse_tweet_result(&v).unwrap();
        assert_eq!(t.entities.urls.len(), 1);
        assert_eq!(t.entities.urls[0].display, "example.com/page");
        assert_eq!(t.entities.urls[0].expanded, "https://example.com/page");
        assert_eq!((t.entities.urls[0].start, t.entities.urls[0].end), (4, 20));
        // The slice the renderer will verify actually matches. "see " is four
        // characters and "https://t.co/abc" is sixteen, so the entity occupies
        // [4, 20) — end is exclusive.
        assert_eq!(&t.text[4..20], "https://t.co/abc");
    }

    #[test]
    fn malformed_entity_is_skipped_without_losing_the_tweet() {
        let mut v = minimal_tweet();
        v["legacy"]["entities"] = json!({
            "urls": [{ "url": "https://t.co/x" }],   // no indices
            "user_mentions": [], "hashtags": []
        });
        let t = parse_tweet_result(&v).unwrap();
        assert!(t.entities.urls.is_empty());
        assert_eq!(t.text, "hello world");
    }

    #[test]
    fn domain_extraction_handles_awkward_input() {
        assert_eq!(domain_of("https://www.example.com/a/b?c=d").as_deref(), Some("example.com"));
        assert_eq!(domain_of("http://sub.example.co.uk").as_deref(), Some("sub.example.co.uk"));
        assert_eq!(domain_of("not a url").as_deref(), Some("not a url"));
        assert_eq!(domain_of(""), None);
    }

    #[test]
    fn parses_preview_article_from_timeline_payload() {
        let mut v = minimal_tweet();
        v["legacy"]["full_text"] = json!("https://t.co/art123");
        v["legacy"]["entities"] = json!({
            "urls": [{
                "url": "https://t.co/art123",
                "display_url": "x.com/i/article/999",
                "expanded_url": "https://x.com/i/article/999",
                "indices": [0, 19]
            }],
            "user_mentions": [],
            "hashtags": []
        });
        v["article"] = json!({
            "article_results": {
                "result": {
                    "rest_id": "999",
                    "title": "On Local Archives",
                    "preview_text": "Why local-first tools win...",
                    "cover_media": {
                        "media_info": {
                            "original_img_url": "https://pbs.twimg.com/media/cover.jpg",
                            "original_img_width": 2500,
                            "original_img_height": 1000
                        }
                    }
                }
            }
        });
        let t = parse_tweet_result(&v).unwrap();
        let art = t.article.expect("article should parse");
        assert_eq!(art.id, "999");
        assert_eq!(art.title, "On Local Archives");
        assert_eq!(art.preview_text.as_deref(), Some("Why local-first tools win..."));
        assert_eq!(art.cover_url.as_deref(), Some("https://pbs.twimg.com/media/cover.jpg"));
        assert_eq!(art.cover_width, Some(2500));
        assert_eq!(art.cover_height, Some(1000));
        assert_eq!(art.url.as_deref(), Some("https://x.com/i/article/999"));
        assert!(!art.has_full_body);
    }

    #[test]
    fn parses_full_article_content_state_with_array_and_object_entity_maps() {
        let mut v = minimal_tweet();
        // Include an astral emoji (2 UTF-16 code units) before styled/linked spans.
        v["article"] = json!({
            "article_results": {
                "result": {
                    "rest_id": "777",
                    "title": "Deep Dive",
                    "plain_text": "Section\n🚀 Bold link text\nFirst item",
                    "media_entities": [{
                        "media_id": "m1",
                        "media_info": {
                            "original_img_url": "https://pbs.twimg.com/media/inline1.jpg",
                            "original_img_width": 1200,
                            "original_img_height": 800,
                            "alt_text": "Diagram"
                        }
                    }],
                    "content_state": {
                        "blocks": [
                            { "key": "b1", "type": "header-one", "text": "Section", "inlineStyleRanges": [], "entityRanges": [] },
                            {
                                "key": "b2",
                                "type": "unstyled",
                                "text": "🚀 Bold link text",
                                "inlineStyleRanges": [{ "offset": 3, "length": 4, "style": "Bold" }],
                                "entityRanges": [{ "offset": 8, "length": 4, "key": 0 }]
                            },
                            { "key": "b3", "type": "unordered-list-item", "text": "First item", "inlineStyleRanges": [], "entityRanges": [] },
                            { "key": "b4", "type": "atomic", "text": " ", "inlineStyleRanges": [], "entityRanges": [{ "offset": 0, "length": 1, "key": 1 }] },
                            { "key": "b5", "type": "atomic", "text": " ", "inlineStyleRanges": [], "entityRanges": [{ "offset": 0, "length": 1, "key": 2 }] },
                            { "key": "b6", "type": "atomic", "text": " ", "inlineStyleRanges": [], "entityRanges": [{ "offset": 0, "length": 1, "key": 3 }] },
                            { "key": "b7", "type": "atomic", "text": " ", "inlineStyleRanges": [], "entityRanges": [{ "offset": 0, "length": 1, "key": 4 }] }
                        ],
                        "entityMap": [
                            { "key": "0", "value": { "type": "LINK", "data": { "url": "https://example.com" } } },
                            { "key": "1", "value": { "type": "MEDIA", "data": { "mediaItems": [{ "mediaId": "m1" }], "caption": "Fig 1" } } },
                            { "key": "2", "value": { "type": "MARKDOWN", "data": { "markdown": "```rust\nfn main() {}\n```" } } },
                            { "key": "3", "value": { "type": "DIVIDER", "data": {} } },
                            { "key": "4", "value": { "type": "TWEET", "data": { "tweetId": "555" } } }
                        ]
                    }
                }
            }
        });
        let art = parse_tweet_result(&v).unwrap().article.unwrap();
        assert!(art.has_full_body);
        assert_eq!(art.blocks.len(), 7);
        assert_eq!(art.blocks[0].kind, ArticleBlockKind::Heading1);
        assert_eq!(art.blocks[1].spans.len(), 5);
        assert_eq!(art.blocks[1].spans[0].text, "🚀 ");
        assert!(art.blocks[1].spans[1].bold);
        assert_eq!(art.blocks[1].spans[1].text, "Bold");
        assert_eq!(art.blocks[1].spans[2].text, " ");
        assert_eq!(art.blocks[1].spans[3].href.as_deref(), Some("https://example.com"));
        assert_eq!(art.blocks[1].spans[3].text, "link");
        assert_eq!(art.blocks[1].spans[4].text, " text");

        // Also verify standard object-shaped entityMap works identically.
        v["article"]["article_results"]["result"]["content_state"]["entityMap"] = json!({
            "0": { "type": "LINK", "data": { "url": "https://example.com" } },
            "1": { "type": "MEDIA", "data": { "mediaItems": [{ "mediaId": "m1" }], "caption": "Fig 1" } },
            "2": { "type": "MARKDOWN", "data": { "markdown": "```rust\nfn main() {}\n```" } },
            "3": { "type": "DIVIDER", "data": {} },
            "4": { "type": "TWEET", "data": { "tweetId": "555" } }
        });
        let art_obj = parse_tweet_result(&v).unwrap().article.unwrap();
        assert_eq!(art_obj, art);
        assert_eq!(art.blocks[2].kind, ArticleBlockKind::BulletItem);
        assert_eq!(art.blocks[3].kind, ArticleBlockKind::Image);
        assert_eq!(art.blocks[3].media_url.as_deref(), Some("https://pbs.twimg.com/media/inline1.jpg"));
        assert_eq!(art.blocks[3].caption.as_deref(), Some("Fig 1"));
        assert_eq!(art.blocks[4].kind, ArticleBlockKind::Code);
        assert_eq!(art.blocks[4].language.as_deref(), Some("rust"));
        assert_eq!(art.blocks[4].text, "fn main() {}");
        assert_eq!(art.blocks[5].kind, ArticleBlockKind::Divider);
        assert_eq!(art.blocks[6].kind, ArticleBlockKind::Embed);
        assert_eq!(art.blocks[6].embed_url.as_deref(), Some("https://x.com/i/status/555"));
        assert_eq!(art.blocks[6].embed_tweet_id.as_deref(), Some("555"));
    }

    #[test]
    fn parses_article_inside_quoted_tweet() {
        let mut q = minimal_tweet();
        q["rest_id"] = json!("2000");
        q["article"] = json!({
            "article_results": { "result": { "rest_id": "888", "title": "Quoted Essay" } }
        });
        let mut v = minimal_tweet();
        v["quoted_status_result"] = json!({ "result": q });
        let t = parse_tweet_result(&v).unwrap();
        assert_eq!(t.quoted.unwrap().article.unwrap().title, "Quoted Essay");
    }
}
