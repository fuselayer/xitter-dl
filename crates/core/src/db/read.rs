//! Reading posts back out.
//!
//! ## Why reads re-parse instead of selecting parsed columns
//!
//! `raw_tweet` holds X's original subtree. Building a [`PostView`] means
//! running the current parser over those bytes at read time rather than
//! trusting the denormalised columns.
//!
//! That costs a little CPU per read (microseconds — the rows are small) and
//! buys the property the whole storage design exists for: **a parser fix
//! applies retroactively to everything already captured**, with no
//! re-capture, no migration, and no backfill job. If X renames a field
//! tomorrow, the fix ships and yesterday's posts render correctly.
//!
//! The denormalised columns are still there, but they are for *filtering and
//! sorting* — `WHERE created_at > ?`, `ORDER BY sort_index` — not for
//! rendering.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::error::Result;
use crate::model::{Filed, MediaBlob, PostView, Tweet};
use crate::x;

/// Rebuild a [`Tweet`] from a stored `raw_tweet` column.
///
/// Two shapes are accepted, deliberately:
///
/// 1. X's original `tweet_results.result` subtree — the normal case.
/// 2. Our own serialised [`Tweet`] — only written by paths that never held a
///    raw payload.
///
/// Accepting both means a change to what we store cannot brick existing rows.
pub fn parse_stored_tweet(raw: &str) -> Option<Tweet> {
    let value: Value = serde_json::from_str(raw).ok()?;
    if let Some(t) = x::parse_tweet_result(&value) {
        return Some(t);
    }
    serde_json::from_value(value).ok()
}

const POST_COLUMNS: &str = "
    p.id, p.raw_tweet, p.first_seen_at, p.last_seen_at, p.removed_at, p.source,
    b.bookmarked_at, b.sort_index";

fn row_to_view(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<PostView>> {
    let raw: Option<String> = row.get(1)?;
    let Some(raw) = raw else { return Ok(None) };
    let Some(tweet) = parse_stored_tweet(&raw) else {
        // A row we cannot interpret. Skipped rather than fatal: one bad row
        // must not make the library unopenable.
        return Ok(None);
    };

    Ok(Some(PostView {
        tweet,
        bookmarked_at: row.get(6)?,
        sort_index: row.get(7)?,
        first_seen_at: row.get(2)?,
        last_seen_at: row.get(3)?,
        removed_at: row.get(4)?,
        source: row.get(5)?,
        filed: None,
        filings: Vec::new(),
    }))
}

/// One post by ID, whether or not it is bookmarked.
pub fn get_post(conn: &Connection, id: &str) -> Result<Option<PostView>> {
    let sql = format!(
        "SELECT {POST_COLUMNS}
           FROM posts p
           LEFT JOIN bookmarks b ON b.post_id = p.id
          WHERE p.id = ?1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params![id])?;
    let mut found = match rows.next()? {
        Some(row) => row_to_view(row)?,
        None => None,
    };
    drop(rows);
    drop(stmt);

    if let Some(view) = found.as_mut() {
        attach_blobs(conn, std::slice::from_mut(view))?;
        attach_filed(conn, std::slice::from_mut(view))?;
    }
    Ok(found)
}

/// Fill in `media[].blob` from the thumbnail table.
///
/// One query for the whole result set rather than one per post. The feed asks
/// for five hundred posts at a time, and five hundred round trips to read a few
/// kilobytes of metadata per thumbnail is how a page that should open instantly
/// takes a visible moment.
///
/// Quoted posts are included: their media are real rows in the store, and a
/// quoted photo that stayed blank while the parent's did not would read as a
/// bug rather than a scope decision.
pub fn attach_blobs(conn: &Connection, posts: &mut [PostView]) -> Result<()> {
    hydrate_quoted_articles(conn, posts)?;
    hydrate_article_embeds(conn, posts)?;

    let mut wanted: Vec<String> = Vec::new();
    for post in posts.iter() {
        for url in urls_of(&post.tweet) {
            wanted.push(url);
        }
    }
    if wanted.is_empty() {
        return Ok(());
    }
    wanted.sort_unstable();
    wanted.dedup();

    // Chunked because SQLite's bound-variable limit is 999 on some builds, and
    // a page of four-image posts with quoted posts clears that comfortably.
    let mut blobs: HashMap<String, MediaBlob> = HashMap::new();
    for chunk in wanted.chunks(400) {
        let placeholders = std::iter::repeat("?").take(chunk.len()).collect::<Vec<_>>().join(",");
        let sql = format!("SELECT url, blob_hash, mime, bytes FROM media_blobs WHERE url IN ({placeholders})");
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let url: String = row.get(0)?;
            blobs.insert(
                url,
                MediaBlob {
                    hash: row.get(1)?,
                    mime: row.get(2)?,
                    bytes: row.get(3)?,
                },
            );
        }
    }
    if blobs.is_empty() {
        return Ok(());
    }

    for post in posts.iter_mut() {
        fill_blobs(&mut post.tweet, &blobs);
    }
    Ok(())
}

/// Attach the folder each post was filed in, with its full path.
///
/// One extra query per page plus the (tiny) folder table, rather than a
/// recursive CTE joined into every row: the tree is tens of rows and the page
/// is sixty, so building paths in memory is both cheaper and easier to read.
pub fn attach_filed(conn: &Connection, posts: &mut [PostView]) -> Result<()> {
    if posts.is_empty() {
        return Ok(());
    }

    let mut stmt = conn.prepare("SELECT id, parent_id, label FROM categories")?;
    let mut rows = stmt.query([])?;
    let mut tree: HashMap<String, (Option<String>, String)> = HashMap::new();
    while let Some(row) = rows.next()? {
        tree.insert(row.get(0)?, (row.get(1)?, row.get(2)?));
    }
    drop(rows);
    drop(stmt);
    if tree.is_empty() {
        return Ok(());
    }

    let ids: Vec<String> = posts.iter().map(|p| p.tweet.id.clone()).collect();
    let mut filed: HashMap<String, Vec<Filed>> = HashMap::new();
    for chunk in ids.chunks(400) {
        let placeholders = std::iter::repeat("?").take(chunk.len()).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT post_id, category_id, source FROM post_categories WHERE post_id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let post_id: String = row.get(0)?;
            let category_id: String = row.get(1)?;
            let source: Option<String> = row.get(2)?;
            if !tree.contains_key(&category_id) {
                continue;
            }
            filed.entry(post_id).or_default().push(Filed {
                path: path_of(&tree, &category_id),
                manual: source.as_deref() == Some("manual"),
                category_id,
            });
        }
    }

    for post in posts.iter_mut() {
        let mut list = filed.remove(&post.tweet.id).unwrap_or_default();
        list.sort_by(|a, b| b.manual.cmp(&a.manual).then_with(|| a.path.cmp(&b.path)));
        post.filed = list.first().cloned();
        post.filings = list;
    }
    Ok(())
}

/// `Parent / Child` for a folder id, stopping rather than looping if the tree
/// somehow contains a cycle.
fn path_of(tree: &HashMap<String, (Option<String>, String)>, id: &str) -> String {
    let mut parts = Vec::new();
    let mut cursor = Some(id.to_string());
    for _ in 0..32 {
        let Some(current) = cursor.take() else { break };
        let Some((parent, label)) = tree.get(&current) else { break };
        parts.push(label.clone());
        cursor = parent.clone();
    }
    parts.reverse();
    parts.join(" / ")
}

/// Replace preview-only quoted articles with the enriched full-article row
/// stored for that quoted tweet, when one exists.
fn hydrate_quoted_articles(conn: &Connection, posts: &mut [PostView]) -> Result<()> {
    let mut ids: Vec<String> = posts
        .iter()
        .filter_map(|p| p.tweet.quoted.as_deref())
        .filter(|q| q.article.as_ref().is_some_and(|a| !a.has_full_body))
        .map(|q| q.id.clone())
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    ids.sort_unstable();
    ids.dedup();

    let mut enriched = HashMap::new();
    for chunk in ids.chunks(400) {
        let placeholders = std::iter::repeat("?").take(chunk.len()).collect::<Vec<_>>().join(",");
        let sql = format!("SELECT id, raw_tweet FROM posts WHERE id IN ({placeholders}) AND (raw_tweet LIKE '%content_state%' OR raw_tweet LIKE '%plain_text%')");
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let raw: Option<String> = row.get(1)?;
            if let Some(t) = raw.as_deref().and_then(parse_stored_tweet) {
                if let Some(art) = t.article {
                    if art.has_full_body {
                        enriched.insert(id, art);
                    }
                }
            }
        }
    }
    if enriched.is_empty() {
        return Ok(());
    }
    for post in posts.iter_mut() {
        if let Some(quoted) = post.tweet.quoted.as_deref_mut() {
            if let Some(art) = enriched.get(&quoted.id) {
                quoted.article = Some(art.clone());
            }
        }
    }
    Ok(())
}

/// Hydrate embedded tweets referenced by `TWEET` blocks inside stored articles.
fn hydrate_article_embeds(conn: &Connection, posts: &mut [PostView]) -> Result<()> {
    let mut ids: Vec<String> = Vec::new();
    for post in posts.iter() {
        for article in [
            post.tweet.article.as_ref(),
            post.tweet.quoted.as_deref().and_then(|q| q.article.as_ref()),
        ]
        .into_iter()
        .flatten()
        {
            for b in &article.blocks {
                if let Some(tid) = &b.embed_tweet_id {
                    ids.push(tid.clone());
                }
            }
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    ids.sort_unstable();
    ids.dedup();

    let mut embedded: HashMap<String, Tweet> = HashMap::new();
    for chunk in ids.chunks(400) {
        let placeholders = std::iter::repeat("?").take(chunk.len()).collect::<Vec<_>>().join(",");
        let sql = format!("SELECT id, raw_tweet FROM posts WHERE id IN ({placeholders})");
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let raw: Option<String> = row.get(1)?;
            if let Some(t) = raw.as_deref().and_then(parse_stored_tweet) {
                embedded.insert(id, t);
            }
        }
    }
    if embedded.is_empty() {
        return Ok(());
    }

    let fill_art = |article: &mut crate::model::Article| {
        for b in article.blocks.iter_mut() {
            if let Some(tid) = &b.embed_tweet_id {
                if let Some(t) = embedded.get(tid) {
                    b.embed_tweet = Some(Box::new(t.clone()));
                }
            }
        }
    };
    for post in posts.iter_mut() {
        if let Some(art) = post.tweet.article.as_mut() {
            fill_art(art);
        }
        if let Some(q_art) = post.tweet.quoted.as_deref_mut().and_then(|q| q.article.as_mut()) {
            fill_art(q_art);
        }
    }
    Ok(())
}

/// Every media URL a tweet can show: its own, its article cover/inline/embed assets,
/// its quoted post's, and the profile pictures of both authors.
fn urls_of(tweet: &Tweet) -> Vec<String> {
    let mut out: Vec<String> = tweet.media.iter().map(|m| m.url.clone()).collect();
    if let Some(url) = &tweet.author.avatar_url {
        out.push(url.clone());
    }
    if let Some(article) = &tweet.article {
        if let Some(url) = &article.cover_url {
            out.push(url.clone());
        }
        for m in &article.media {
            out.push(m.url.clone());
        }
        for b in &article.blocks {
            if let Some(url) = &b.media_url {
                out.push(url.clone());
            }
            if let Some(et) = &b.embed_tweet {
                out.extend(urls_of(et));
            }
        }
    }
    if let Some(quoted) = &tweet.quoted {
        out.extend(urls_of(quoted));
    }
    out
}

fn fill_blobs(tweet: &mut Tweet, blobs: &HashMap<String, MediaBlob>) {
    for media in tweet.media.iter_mut() {
        media.blob = blobs.get(&media.url).cloned();
    }
    if let Some(url) = &tweet.author.avatar_url {
        tweet.author.avatar_blob = blobs.get(url).cloned();
    }
    if let Some(article) = tweet.article.as_mut() {
        if let Some(url) = &article.cover_url {
            article.cover_blob = blobs.get(url).cloned();
        }
        for m in article.media.iter_mut() {
            m.blob = blobs.get(&m.url).cloned();
        }
        for b in article.blocks.iter_mut() {
            if let Some(url) = &b.media_url {
                b.media_blob = blobs.get(url).cloned();
            }
            if let Some(et) = b.embed_tweet.as_deref_mut() {
                fill_blobs(et, blobs);
            }
        }
    }
    if let Some(quoted) = tweet.quoted.as_mut() {
        fill_blobs(quoted, blobs);
    }
}

/// The MIME type of the first blob stored under `hash`.
///
/// The extension is not in the hash, so reading a blob back needs the type it
/// was written as. Asking the database keeps that out of the request: the
/// frontend passes only a hash, and a hash cannot be a path.
pub fn blob_mime(conn: &Connection, hash: &str) -> Result<Option<String>> {
    if !crate::media::is_sha256_hex(hash) {
        return Ok(None);
    }
    Ok(conn
        .query_row(
            "SELECT mime FROM media_blobs WHERE blob_hash = ?1 LIMIT 1",
            params![hash],
            |r| r.get(0),
        )
        .optional()?)
}

/// Sentinel category filter meaning "bookmarks not filed into any folder".
pub const UNFILED_FILTER: &str = "__unfiled__";

/// Ordering for bookmark timeline queries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortOrder {
    #[default]
    BookmarkOrder,
    NewestPosted,
    OldestPosted,
    MostLiked,
    MostViewed,
    RecentlyFiled,
}

impl SortOrder {
    pub(crate) fn order_by_sql(self) -> &'static str {
        match self {
            SortOrder::BookmarkOrder => {
                // A bookmarked status can arrive before its timeline position.
                // Use its observation for ordering only, never as the save time.
                "CASE \
                   WHEN b.sort_index IS NULL AND (b.bookmarked_at IS NOT NULL OR p.source = 'capture') THEN 0 \
                   WHEN b.sort_index IS NOT NULL THEN 1 \
                   ELSE 2 \
                 END ASC, \
                 CASE WHEN b.sort_index IS NULL THEN COALESCE(b.bookmarked_at, \
                      CASE WHEN p.source = 'capture' THEN b.observed_at END) END DESC NULLS LAST, \
                 CAST(b.sort_index AS INTEGER) DESC NULLS LAST, \
                 p.created_at DESC"
            }
            SortOrder::NewestPosted => "p.created_at DESC NULLS LAST, p.id DESC",
            SortOrder::OldestPosted => "p.created_at ASC NULLS LAST, p.id ASC",
            SortOrder::MostLiked => "p.like_count DESC, p.created_at DESC",
            SortOrder::MostViewed => "p.view_count DESC NULLS LAST, p.like_count DESC",
            SortOrder::RecentlyFiled => {
                "(SELECT MAX(pc.classified_at) FROM post_categories pc WHERE pc.post_id = p.id) DESC NULLS LAST, p.created_at DESC"
            }
        }
    }
}

/// The library, newest bookmark first.
///
/// Ordering is by `sort_index` — the bookmark ordering key X itself assigns —
/// descending, so the list matches what the user sees on x.com. It is
/// deliberately **not** `bookmarked_at`: that column is null for everything
/// captured from a backfill scroll, which is most of an established library,
/// and sorting by it would silently bury the oldest and most valuable rows
/// (PRD §6.3).
pub fn list_bookmarks(conn: &Connection, limit: usize, offset: usize) -> Result<Vec<PostView>> {
    list_bookmarks_in(conn, None, limit, offset)
}

/// Bookmarks filed in `category` or in any folder below it, newest first.
pub fn list_bookmarks_in(
    conn: &Connection,
    category: Option<&str>,
    limit: usize,
    offset: usize,
) -> Result<Vec<PostView>> {
    list_bookmarks_sorted(conn, category, SortOrder::BookmarkOrder, limit, offset)
}

/// Bookmarks in all, unfiled, or a folder subtree, ordered by `sort`.
///
/// The descendant walk is a recursive CTE so selecting a folder shows what is
/// inside its subfolders too — a folder that hides its children's posts would
/// be a filter, not a folder. `EXISTS` avoids duplicating a post filed into
/// multiple folders inside the same subtree.
pub fn list_bookmarks_sorted(
    conn: &Connection,
    category: Option<&str>,
    sort: SortOrder,
    limit: usize,
    offset: usize,
) -> Result<Vec<PostView>> {
    let order = sort.order_by_sql();
    let sql = match category {
        None => format!(
            "SELECT {POST_COLUMNS}
               FROM bookmarks b
               JOIN posts p ON p.id = b.post_id
              ORDER BY {order}
              LIMIT ?1 OFFSET ?2"
        ),
        Some(UNFILED_FILTER) => format!(
            "SELECT {POST_COLUMNS}
               FROM bookmarks b
               JOIN posts p ON p.id = b.post_id
              WHERE NOT EXISTS (
                        SELECT 1 FROM post_categories pc WHERE pc.post_id = b.post_id
                    )
              ORDER BY {order}
              LIMIT ?1 OFFSET ?2"
        ),
        Some(_) => format!(
            "WITH RECURSIVE under(id) AS (
                 SELECT ?3
                 UNION ALL
                 SELECT c.id FROM categories c JOIN under u ON c.parent_id = u.id
             )
             SELECT {POST_COLUMNS}
               FROM bookmarks b
               JOIN posts p ON p.id = b.post_id
              WHERE EXISTS (
                        SELECT 1 FROM post_categories pc
                         WHERE pc.post_id = b.post_id
                           AND pc.category_id IN (SELECT id FROM under)
                    )
              ORDER BY {order}
              LIMIT ?1 OFFSET ?2"
        ),
    };
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = match category {
        None | Some(UNFILED_FILTER) => stmt.query(params![limit as i64, offset as i64])?,
        Some(id) => stmt.query(params![limit as i64, offset as i64, id])?,
    };

    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        if let Some(view) = row_to_view(row)? {
            out.push(view);
        }
    }
    drop(rows);
    drop(stmt);

    attach_blobs(conn, &mut out)?;
    attach_filed(conn, &mut out)?;
    Ok(out)
}

/// Aggregate counts for the status bar and the CLI summary.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStats {
    pub posts: i64,
    pub bookmarks: i64,
    pub authors: i64,
    pub media: i64,
    pub payloads: i64,
    /// Posts flagged as no longer present in a later capture.
    pub removed: i64,
    /// Bookmarks not filed into any folder yet.
    pub unfiled: i64,
}

pub fn stats(conn: &Connection) -> Result<LibraryStats> {
    let one = |sql: &str| -> Result<i64> { Ok(conn.query_row(sql, [], |r| r.get(0))?) };
    Ok(LibraryStats {
        posts: one("SELECT count(*) FROM posts")?,
        bookmarks: one("SELECT count(*) FROM bookmarks")?,
        authors: one("SELECT count(*) FROM authors")?,
        media: one("SELECT count(*) FROM media")?,
        payloads: one("SELECT count(*) FROM capture_payloads")?,
        removed: one("SELECT count(*) FROM posts WHERE removed_at IS NOT NULL")?,
        unfiled: one(
            "SELECT count(*) FROM bookmarks b WHERE NOT EXISTS (SELECT 1 FROM post_categories pc WHERE pc.post_id = b.post_id)",
        )?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::write::{store_payload, SOURCE_IMPORT};
    use serde_json::json;

    fn tweet_result(id: &str, text: &str) -> Value {
        json!({
            "__typename": "Tweet",
            "rest_id": id,
            "core": { "user_results": { "result": {
                "rest_id": "42",
                "core": { "name": "Ada Lovelace", "screen_name": "ada" },
                "avatar": { "image_url": "https://pbs.twimg.com/a.jpg" }
            }}},
            "legacy": {
                "id_str": id,
                "full_text": text,
                "created_at": "Wed Oct 10 20:19:24 +0000 2018",
                "entities": { "urls": [] }
            }
        })
    }

    fn single_tweet_payload(id: &str, text: &str) -> String {
        json!({ "data": { "tweetResult": { "result": tweet_result(id, text) } } }).to_string()
    }

    /// Two bookmarks, in a real bookmarks-page envelope with sortIndex.
    fn seeded() -> crate::db::Library {
        let l = crate::db::Library::open_in_memory().unwrap();
        let body = json!({
            "data": { "bookmark_timeline_v2": { "timeline": { "instructions": [
                { "type": "TimelineAddEntries", "entries": [
                    { "entryId": "tweet-1", "sortIndex": "900",
                      "content": { "entryType": "TimelineTimelineItem",
                        "itemContent": { "tweet_results": { "result": tweet_result("1", "first") } } } },
                    { "entryId": "tweet-2", "sortIndex": "800",
                      "content": { "entryType": "TimelineTimelineItem",
                        "itemContent": { "tweet_results": { "result": tweet_result("2", "second") } } } }
                ]}
            ]}}}
        })
        .to_string();

        store_payload(l.conn(), &body, Some("Bookmarks"), SOURCE_IMPORT, 1000).unwrap();
        l
    }

    #[test]
    fn round_trips_a_single_tweet() {
        let l = crate::db::Library::open_in_memory().unwrap();
        store_payload(
            l.conn(),
            &single_tweet_payload("123", "hello"),
            Some("TweetDetail"),
            SOURCE_IMPORT,
            1000,
        )
        .unwrap();

        let p = get_post(l.conn(), "123").unwrap().expect("post should exist");
        assert_eq!(p.tweet.text, "hello");
        assert_eq!(p.tweet.author.handle, "ada");
        assert_eq!(p.tweet.author.name, "Ada Lovelace");
        assert_eq!(p.tweet.created_at, Some(1_539_202_764));
        assert_eq!(p.source, "file_import");
        // Not bookmarked: TweetDetail is enrichment, not a bookmark source.
        assert!(p.bookmarked_at.is_none());
    }

    #[test]
    fn lists_bookmarks_in_x_ordering() {
        let l = seeded();
        let posts = list_bookmarks(l.conn(), 10, 0).unwrap();
        assert_eq!(posts.len(), 2);
        // sortIndex 900 > 800, so "first" leads — matching x.com's order.
        assert_eq!(posts[0].tweet.text, "first");
        assert_eq!(posts[1].tweet.text, "second");
        assert_eq!(posts[0].sort_index.as_deref(), Some("900"));
    }

    #[test]
    fn pagination_does_not_repeat_or_skip() {
        let l = seeded();
        let page1 = list_bookmarks(l.conn(), 1, 0).unwrap();
        let page2 = list_bookmarks(l.conn(), 1, 1).unwrap();
        assert_eq!(page1[0].tweet.text, "first");
        assert_eq!(page2[0].tweet.text, "second");
    }

    #[test]
    fn a_missing_post_is_none_not_an_error() {
        let l = crate::db::Library::open_in_memory().unwrap();
        assert!(get_post(l.conn(), "does-not-exist").unwrap().is_none());
    }

    #[test]
    fn parses_the_original_subtree_preferentially() {
        // X's shape.
        let x_subtree = r#"{"__typename":"Tweet","rest_id":"5",
            "legacy":{"id_str":"5","full_text":"from x"}}"#;
        assert_eq!(parse_stored_tweet(x_subtree).unwrap().text, "from x");

        // Our own model, for rows written by a path with no raw payload.
        let ours = r#"{"id":"6","author":{"id":"1","handle":"h","name":"n",
            "avatarUrl":null,"verified":false,"blueVerified":false,"verifiedType":null},
            "text":"from us","truncatedText":null,"isLongForm":false,
            "entities":{"units":"utf16","urls":[],"mentions":[],"hashtags":[],
                        "symbols":[],"mediaIndices":[]},
            "createdAt":null,"lang":null,"conversationId":null,"inReplyToId":null,
            "inReplyToHandle":null,
            "metrics":{"likes":0,"reposts":0,"replies":0,"quotes":0,"bookmarks":0,"views":null},
            "media":[],"card":null,"quoted":null,"parserVersion":1}"#;
        assert_eq!(parse_stored_tweet(ours).unwrap().text, "from us");
    }

    #[test]
    fn garbage_in_raw_tweet_does_not_break_reads() {
        assert!(parse_stored_tweet("not json").is_none());
        assert!(parse_stored_tweet("{}").is_none());
    }

    #[test]
    fn stats_counts_what_the_ui_shows() {
        let l = seeded();
        let s = stats(l.conn()).unwrap();
        assert_eq!(s.bookmarks, 2);
        assert_eq!(s.posts, 2);
        assert_eq!(s.authors, 1);
        assert_eq!(s.payloads, 1);
        assert_eq!(s.removed, 0);
        assert_eq!(s.unfiled, 2);
    }

    #[test]
    fn unfiled_filter_multi_folder_dedup_and_sort_orders_work() {
        let l = seeded();
        let conn = l.conn();
        conn.execute("UPDATE posts SET like_count = 10, view_count = 50, created_at = 200 WHERE id = '1'", []).unwrap();
        conn.execute("UPDATE posts SET like_count = 99, view_count = 200, created_at = 300 WHERE id = '2'", []).unwrap();

        let root = crate::categories::create(conn, None, "Tech", "").unwrap();
        let c1 = crate::categories::create(conn, Some(&root.id), "AI", "").unwrap();
        let c2 = crate::categories::create(conn, Some(&root.id), "Rust", "").unwrap();

        crate::categories::file_manual(conn, "1", &c1.id).unwrap();
        crate::categories::file_manual(conn, "1", &c2.id).unwrap();

        // Stats reflect 1 unfiled remaining.
        assert_eq!(stats(conn).unwrap().unfiled, 1);

        // Unfiled view returns only post 2.
        let unfiled = list_bookmarks_sorted(conn, Some(UNFILED_FILTER), SortOrder::BookmarkOrder, 10, 0).unwrap();
        assert_eq!(unfiled.len(), 1);
        assert_eq!(unfiled[0].tweet.id, "2");

        // Parent folder lists post 1 once even though filed in two children, and exposes both filings.
        let in_root = list_bookmarks_sorted(conn, Some(&root.id), SortOrder::BookmarkOrder, 10, 0).unwrap();
        assert_eq!(in_root.len(), 1);
        assert_eq!(in_root[0].filings.len(), 2);

        // Sort by MostLiked / NewestPosted puts post 2 ahead of post 1.
        let by_likes = list_bookmarks_sorted(conn, None, SortOrder::MostLiked, 10, 0).unwrap();
        assert_eq!(by_likes[0].tweet.id, "2");
        let by_newest = list_bookmarks_sorted(conn, None, SortOrder::NewestPosted, 10, 0).unwrap();
        assert_eq!(by_newest[0].tweet.id, "2");
        let by_oldest = list_bookmarks_sorted(conn, None, SortOrder::OldestPosted, 10, 0).unwrap();
        assert_eq!(by_oldest[0].tweet.id, "1");
    }

    #[test]
    fn hydrates_article_cover_inline_blobs_and_quoted_full_body() {
        let l = crate::db::Library::open_in_memory().unwrap();
        let conn = l.conn();

        let quote_bookmark = r#"{"data":{"bookmark_timeline_v2":{"timeline":{"instructions":[{"type":"TimelineAddEntries","entries":[{
          "entryId":"tweet-901","sortIndex":"950",
          "content":{"entryType":"TimelineTimelineItem","itemContent":{"tweet_results":{"result":{
            "__typename":"Tweet","rest_id":"901",
            "core":{"user_results":{"result":{"rest_id":"1","core":{"name":"A","screen_name":"a"}}}},
            "legacy":{"id_str":"901","full_text":"worth reading","entities":{"urls":[]}},
            "quoted_status_result":{"result":{
              "__typename":"Tweet","rest_id":"900",
              "core":{"user_results":{"result":{"rest_id":"2","core":{"name":"B","screen_name":"b"}}}},
              "legacy":{"id_str":"900","full_text":"https://t.co/art900","entities":{"urls":[]}},
              "article":{"article_results":{"result":{
                "rest_id":"9900",
                "title":"Quoted Art",
                "preview_text":"Teaser",
                "cover_media":{"media_info":{"original_img_url":"https://pbs.twimg.com/media/cov900.jpg"}}
              }}}
            }}
          }}}}
        }]}]}}}}"#;

        let full_detail = r#"{"data":{"tweetResult":{"result":{
          "__typename":"Tweet","rest_id":"900",
          "core":{"user_results":{"result":{"rest_id":"2","core":{"name":"B","screen_name":"b"}}}},
          "legacy":{"id_str":"900","full_text":"https://t.co/art900","entities":{"urls":[]}},
          "article":{"article_results":{"result":{
            "rest_id":"9900",
            "title":"Quoted Art",
            "preview_text":"Teaser",
            "plain_text":"Full essay body",
            "cover_media":{"media_info":{"original_img_url":"https://pbs.twimg.com/media/cov900.jpg"}},
            "media_entities":[{"media_id":"m1","media_info":{"original_img_url":"https://pbs.twimg.com/media/fig900.jpg"}}],
            "content_state":{
              "blocks":[
                {"key":"b1","type":"unstyled","text":"Full essay body","inlineStyleRanges":[],"entityRanges":[]},
                {"key":"b2","type":"atomic","text":" ","inlineStyleRanges":[],"entityRanges":[{"offset":0,"length":1,"key":0}]}
              ],
              "entityMap":[{"key":"0","value":{"type":"MEDIA","data":{"mediaItems":[{"mediaId":"m1"}]}}}]
            }
          }}}
        }}}}"#;

        store_payload(conn, quote_bookmark, Some("Bookmarks"), SOURCE_IMPORT, 1000).unwrap();
        crate::db::write::store_enrichment_payload(conn, full_detail, Some("TweetDetail"), SOURCE_IMPORT, 2000).unwrap();

        let h1 = "0".repeat(64);
        let h2 = "1".repeat(64);
        crate::db::write::attach_media_blob(conn, "https://pbs.twimg.com/media/cov900.jpg", &h1, "image/jpeg", 100, 3000).unwrap();
        crate::db::write::attach_media_blob(conn, "https://pbs.twimg.com/media/fig900.jpg", &h2, "image/jpeg", 200, 3000).unwrap();

        let view = get_post(conn, "901").unwrap().unwrap();
        let q_art = view.tweet.quoted.unwrap().article.unwrap();
        assert!(q_art.has_full_body, "quoted article should hydrate from enriched post 900");
        assert_eq!(q_art.cover_blob.unwrap().hash, h1);
        assert_eq!(q_art.blocks[1].media_blob.as_ref().unwrap().hash, h2);
    }

    #[test]
    fn hydrates_article_tweet_embeds_and_their_media_blobs() {
        let l = crate::db::Library::open_in_memory().unwrap();
        let conn = l.conn();

        let article_post = r#"{"data":{"bookmark_timeline_v2":{"timeline":{"instructions":[{"type":"TimelineAddEntries","entries":[{
          "entryId":"tweet-950","sortIndex":"960",
          "content":{"entryType":"TimelineTimelineItem","itemContent":{"tweet_results":{"result":{
            "__typename":"Tweet","rest_id":"950",
            "core":{"user_results":{"result":{"rest_id":"1","core":{"name":"A","screen_name":"a"}}}},
            "legacy":{"id_str":"950","full_text":"https://t.co/art950","entities":{"urls":[]}},
            "article":{"article_results":{"result":{
              "rest_id":"9950",
              "title":"Essay With Embed",
              "plain_text":"Look at this tweet",
              "content_state":{
                "blocks":[
                  {"key":"b1","type":"unstyled","text":"Look at this tweet","inlineStyleRanges":[],"entityRanges":[]},
                  {"key":"b2","type":"atomic","text":" ","inlineStyleRanges":[],"entityRanges":[{"offset":0,"length":1,"key":0}]}
                ],
                "entityMap":[{"key":"0","value":{"type":"TWEET","data":{"tweetId":"777"}}}]
              }
            }}}
          }}}}
        }]}]}}}}"#;

        let embeds = r#"{"data":{"tweetResult":[{"result":{
          "__typename":"Tweet","rest_id":"777",
          "core":{"user_results":{"result":{"rest_id":"22","core":{"name":"Embedded Author","screen_name":"emb"},"avatar":{"image_url":"https://pbs.twimg.com/profile_images/22/emb.jpg"}}}},
          "legacy":{
            "id_str":"777",
            "full_text":"chart attached",
            "entities":{"urls":[]},
            "extended_entities":{"media":[{"type":"photo","media_url_https":"https://pbs.twimg.com/media/embpic.jpg","original_info":{"width":800,"height":600}}]}
          }
        }}]}}"#;

        store_payload(conn, article_post, Some("Bookmarks"), SOURCE_IMPORT, 1000).unwrap();
        crate::db::write::store_embedded_tweets(
            conn,
            embeds,
            Some("TweetResultsByRestIds"),
            &["777".to_string()],
            Some("950"),
            SOURCE_IMPORT,
            2000,
        )
        .unwrap();

        let h_ava = "a".repeat(64);
        let h_pic = "b".repeat(64);
        crate::db::write::attach_media_blob(conn, "https://pbs.twimg.com/profile_images/22/emb.jpg", &h_ava, "image/jpeg", 50, 3000).unwrap();
        crate::db::write::attach_media_blob(conn, "https://pbs.twimg.com/media/embpic.jpg", &h_pic, "image/jpeg", 150, 3000).unwrap();

        let view = get_post(conn, "950").unwrap().unwrap();
        let art = view.tweet.article.unwrap();
        let et = art.blocks[1].embed_tweet.as_ref().expect("embedded tweet should hydrate");
        assert_eq!(et.author.handle, "emb");
        assert_eq!(et.author.avatar_blob.as_ref().unwrap().hash, h_ava);
        assert_eq!(et.media[0].blob.as_ref().unwrap().hash, h_pic);
    }

    #[test]
    fn recovered_status_is_visible_without_inventing_a_save_time() {
        let l = seeded();
        let conn = l.conn();
        let line = json!({
            "kind": "bookmark", "v": 1, "op": "TweetDetail", "captured_at": 5000,
            "bookmarked_at": null, "raw_tweet": tweet_result("77", "first recovered bookmark")
        });
        crate::import::ndjson::import_str(conn, &line.to_string(), 5000).unwrap();
        let listed = list_bookmarks(conn, 10, 0).unwrap();
        assert_eq!(listed[0].tweet.id, "77");
        assert_eq!(listed[0].bookmarked_at, None);
        let results = crate::search::search_sorted_in(
            conn, "first", None, crate::search::SearchSort::BookmarkOrder, 10,
        ).unwrap();
        assert_eq!(results[0].post.tweet.id, "77");
        crate::db::write::mark_bookmarked(conn, "77", Some("850"), None, 6000).unwrap();
        let backfilled = list_bookmarks(conn, 10, 0).unwrap();
        assert_eq!(backfilled[1].tweet.id, "77");
        assert_eq!(backfilled[1].bookmarked_at, None);
    }

    #[test]
    fn live_saved_bookmarks_appear_at_top_until_backfilled_with_sort_index() {
        let l = seeded();
        let conn = l.conn();

        // Older post 10 saved live (no sort_index yet, newer bookmarked_at = 5000).
        crate::db::write::store_tweet_value(
            conn,
            &tweet_result("10", "live-older-save"),
            SOURCE_IMPORT,
            5000,
            true,
            None,
            Some(5000),
        )
        .unwrap();

        // Post 11 saved live even more recently (bookmarked_at = 6000).
        crate::db::write::store_tweet_value(
            conn,
            &tweet_result("11", "live-newest-save"),
            SOURCE_IMPORT,
            6000,
            true,
            None,
            Some(6000),
        )
        .unwrap();

        // Undated import with neither sort_index nor bookmarked_at falls to the bottom.
        crate::db::write::store_tweet_value(
            conn,
            &tweet_result("12", "undated-import"),
            SOURCE_IMPORT,
            7000,
            true,
            None,
            None,
        )
        .unwrap();

        let listed: Vec<String> = list_bookmarks(conn, 20, 0)
            .unwrap()
            .into_iter()
            .map(|p| p.tweet.id)
            .collect();
        assert_eq!(listed, vec!["11", "10", "1", "2", "12"]);

        // Once post 10 gets a real sort_index from a bookmarks backfill (850, between 900 and 800),
        // it sorts strictly by sort_index alongside other backfilled bookmarks.
        crate::db::write::mark_bookmarked(conn, "10", Some("850"), Some(5000), 8000).unwrap();
        let after_backfill: Vec<String> = list_bookmarks(conn, 20, 0)
            .unwrap()
            .into_iter()
            .map(|p| p.tweet.id)
            .collect();
        assert_eq!(after_backfill, vec!["11", "1", "10", "2", "12"]);
    }
}
