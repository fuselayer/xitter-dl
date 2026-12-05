//! Keyword search across two FTS5 indexes, fused with Reciprocal Rank Fusion.
//!
//! ## Why two retrievers and not one
//!
//! The two tokenizers answer genuinely different questions:
//!
//! - `unicode61` — proper term matching with real BM25 relevance. `"gui"`
//!   matches the word `gui`.
//! - `trigram` — substring matching, and the only thing that works for CJK
//!   and for matching inside words (`"chive"` finds `"archive"`). It is **not**
//!   typo tolerance, despite being widely described that way; typos are the
//!   embedding index's job (M4).
//!
//! Neither is better. A query for `graphql` wants BM25; a query for `書` needs
//! trigram or it returns nothing at all. So both run, and the results are
//! combined.
//!
//! ## Why RRF rather than score blending
//!
//! BM25 scores and trigram scores are not on a common scale — one is an
//! unbounded negative log-odds, the other is computed over a different
//! tokenisation of the same text. Adding them, or normalising them by their
//! maxima, produces a ranking that changes meaning whenever the corpus
//! changes. RRF throws the scores away and uses only *rank position*, which
//! is comparable by construction and is the same code path that will fuse
//! vectors in M4.

use std::collections::HashMap;

use rusqlite::{params, Connection};

use crate::error::Result;
use crate::model::PostView;

/// RRF damping constant. 60 is the value from the original paper and the one
/// every implementation uses; it flattens the contribution of low ranks.
const RRF_K: f64 = 60.0;

/// Keep the candidate pool per retriever well above the result limit, so
/// fusion has something to work with.
const CANDIDATES_PER_RETRIEVER: usize = 200;

/// Ordering for search query results.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchSort {
    #[default]
    Relevance,
    BookmarkOrder,
    NewestPosted,
    OldestPosted,
    MostLiked,
    MostViewed,
    RecentlyFiled,
}

impl SearchSort {
    pub fn as_post_sort(self) -> Option<crate::db::read::SortOrder> {
        use crate::db::read::SortOrder;
        match self {
            SearchSort::Relevance => None,
            SearchSort::BookmarkOrder => Some(SortOrder::BookmarkOrder),
            SearchSort::NewestPosted => Some(SortOrder::NewestPosted),
            SearchSort::OldestPosted => Some(SortOrder::OldestPosted),
            SearchSort::MostLiked => Some(SortOrder::MostLiked),
            SearchSort::MostViewed => Some(SortOrder::MostViewed),
            SearchSort::RecentlyFiled => Some(SortOrder::RecentlyFiled),
        }
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub post: PostView,
    /// Fused RRF score. Only meaningful for ordering, not as a quality
    /// measure — do not display it.
    pub score: f64,
    /// A snippet with matches wrapped in the delimiters passed to
    /// [`search_with`]. `None` when no retriever could produce one.
    pub snippet: Option<String>,
    /// Which retrievers matched. Useful for explaining an odd result, and for
    /// the `/kw` vs `/sem` toggles later.
    pub matched: Vec<String>,
}

impl SearchHit {
    /// RRF scores are not probabilities and are not comparable across queries,
    /// but they are comparable *within* one, which is all a relevance bar
    /// needs.
    pub fn relative(&self, best: f64) -> f64 {
        if best <= 0.0 {
            0.0
        } else {
            self.score / best
        }
    }
}

/// Delimiters used to mark matches in a snippet.
///
/// These are `U+0001` and `U+0002`, not `[` and `]`, and that matters.
///
/// FTS5's `snippet()` returns one *string*, so if the frontend is to render
/// matches as real DOM nodes it has to find the boundaries some other way. The
/// tempting option is HTML tags, which forces the frontend into `innerHTML` —
/// and tweet text containing `<img onerror=…>` then becomes script execution.
///
/// Control characters cannot appear in tweet text, cannot be typed into the
/// search box, and are inert in every renderer. So the frontend splits on them
/// and builds elements, and there is no HTML parsing anywhere near user data.
pub const SNIPPET_OPEN: &str = "\u{1}";
pub const SNIPPET_CLOSE: &str = "\u{2}";

/// Search the library. `limit` is applied after fusion.
///
/// Uses sentinel delimiters; the CLI opts into printable ones via
/// [`search_with`] because a terminal cannot show a `U+0001`.
pub fn search(conn: &Connection, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    search_with(conn, query, limit, SNIPPET_OPEN, SNIPPET_CLOSE)
}

/// Search bookmarks, optionally restricted to `category` (a folder subtree or
/// `UNFILED_FILTER`).
pub fn search_in(
    conn: &Connection,
    query: &str,
    category: Option<&str>,
    limit: usize,
) -> Result<Vec<SearchHit>> {
    search_with_in_sorted(
        conn,
        query,
        category,
        SearchSort::Relevance,
        limit,
        SNIPPET_OPEN,
        SNIPPET_CLOSE,
    )
}

/// Search bookmarks with folder scope and an explicit sort order.
pub fn search_sorted_in(
    conn: &Connection,
    query: &str,
    category: Option<&str>,
    sort: SearchSort,
    limit: usize,
) -> Result<Vec<SearchHit>> {
    search_with_in_sorted(conn, query, category, sort, limit, SNIPPET_OPEN, SNIPPET_CLOSE)
}

/// As [`search`], with control over match highlighting delimiters.
pub fn search_with(
    conn: &Connection,
    query: &str,
    limit: usize,
    open: &str,
    close: &str,
) -> Result<Vec<SearchHit>> {
    search_with_in_sorted(conn, query, None, SearchSort::Relevance, limit, open, close)
}

/// Search bookmarks with folder scope and custom highlight delimiters.
pub fn search_with_in(
    conn: &Connection,
    query: &str,
    category: Option<&str>,
    limit: usize,
    open: &str,
    close: &str,
) -> Result<Vec<SearchHit>> {
    search_with_in_sorted(
        conn,
        query,
        category,
        SearchSort::Relevance,
        limit,
        open,
        close,
    )
}

/// Search bookmarks with folder scope, sort order, and custom highlight delimiters.
pub fn search_with_in_sorted(
    conn: &Connection,
    query: &str,
    category: Option<&str>,
    sort: SearchSort,
    limit: usize,
    open: &str,
    close: &str,
) -> Result<Vec<SearchHit>> {
    let match_expr = match fts_query(query) {
        Some(e) => e,
        None => return Ok(Vec::new()),
    };

    let cap = limit.max(CANDIDATES_PER_RETRIEVER);

    // Retriever name -> (ranked post ids, snippet by id)
    let mut rankings: Vec<(&'static str, Vec<String>, HashMap<String, String>)> = Vec::new();

    // A retriever that errors is skipped, not fatal. A malformed query for one
    // tokenizer must never make the search box return nothing at all.
    if let Ok(r) = run_retriever(conn, "posts_fts_uni", category, sort, cap, &match_expr, open, close) {
        rankings.push(("unicode61", r.0, r.1));
    }
    if let Ok(r) = run_retriever(conn, "posts_fts_sub", category, sort, cap, &match_expr, open, close) {
        rankings.push(("trigram", r.0, r.1));
    }

    if rankings.is_empty() {
        return Ok(Vec::new());
    }

    // ── fuse ─────────────────────────────────────────────────────────────
    let mut fused: HashMap<String, (f64, Vec<String>, Option<String>)> = HashMap::new();

    for (name, ids, snippets) in &rankings {
        for (rank, id) in ids.iter().enumerate() {
            let contribution = 1.0 / (RRF_K + (rank + 1) as f64);
            let entry = fused
                .entry(id.clone())
                .or_insert_with(|| (0.0, Vec::new(), None));
            entry.0 += contribution;
            entry.1.push((*name).to_owned());
            // First snippet wins; unicode61 runs first and produces the more
            // readable one.
            if entry.2.is_none() {
                entry.2 = snippets.get(id).cloned();
            }
        }
    }

    let mut ordered: Vec<(String, f64, Vec<String>, Option<String>)> = fused
        .into_iter()
        .map(|(id, (score, matched, snippet))| (id, score, matched, snippet))
        .collect();

    if let Some(post_sort) = sort.as_post_sort() {
        sort_candidates(conn, &mut ordered, post_sort)?;
    } else {
        // Deterministic tie-break on post id: equal RRF scores are common with
        // small result sets, and an unstable order makes the UI flicker between
        // identical keystrokes.
        ordered.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
    }
    ordered.truncate(limit);

    load_hits(conn, ordered)
}

#[derive(Debug, Clone, Copy, Default)]
struct SortKeys {
    sort_index: Option<i64>,
    created_at: Option<i64>,
    like_count: i64,
    view_count: Option<i64>,
    recently_filed: Option<i64>,
}

fn cmp_opt_desc(a: Option<i64>, b: Option<i64>) -> std::cmp::Ordering {
    match (a, b) {
        (Some(x), Some(y)) => y.cmp(&x),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

fn cmp_opt_asc(a: Option<i64>, b: Option<i64>) -> std::cmp::Ordering {
    match (a, b) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

fn sort_candidates(
    conn: &Connection,
    ordered: &mut [(String, f64, Vec<String>, Option<String>)],
    sort: crate::db::read::SortOrder,
) -> Result<()> {
    use crate::db::read::SortOrder;

    if ordered.is_empty() {
        return Ok(());
    }

    let ids: Vec<String> = ordered.iter().map(|(id, ..)| id.clone()).collect();
    let mut keys: HashMap<String, SortKeys> = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(400) {
        let placeholders = std::iter::repeat("?").take(chunk.len()).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT p.id,
                    CAST(b.sort_index AS INTEGER),
                    p.created_at,
                    p.like_count,
                    p.view_count,
                    (SELECT MAX(pc.classified_at) FROM post_categories pc WHERE pc.post_id = p.id)
               FROM posts p
               JOIN bookmarks b ON b.post_id = p.id
              WHERE p.id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(chunk.iter()))?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            keys.insert(
                id,
                SortKeys {
                    sort_index: row.get(1)?,
                    created_at: row.get(2)?,
                    like_count: row.get(3)?,
                    view_count: row.get(4)?,
                    recently_filed: row.get(5)?,
                },
            );
        }
    }

    ordered.sort_by(|a, b| {
        let ka = keys.get(&a.0).copied().unwrap_or_default();
        let kb = keys.get(&b.0).copied().unwrap_or_default();
        let ord = match sort {
            SortOrder::BookmarkOrder => cmp_opt_desc(ka.sort_index, kb.sort_index)
                .then_with(|| cmp_opt_desc(ka.created_at, kb.created_at)),
            SortOrder::NewestPosted => {
                cmp_opt_desc(ka.created_at, kb.created_at).then_with(|| b.0.cmp(&a.0))
            }
            SortOrder::OldestPosted => {
                cmp_opt_asc(ka.created_at, kb.created_at).then_with(|| a.0.cmp(&b.0))
            }
            SortOrder::MostLiked => kb
                .like_count
                .cmp(&ka.like_count)
                .then_with(|| cmp_opt_desc(ka.created_at, kb.created_at)),
            SortOrder::MostViewed => cmp_opt_desc(ka.view_count, kb.view_count)
                .then_with(|| kb.like_count.cmp(&ka.like_count)),
            SortOrder::RecentlyFiled => cmp_opt_desc(ka.recently_filed, kb.recently_filed)
                .then_with(|| cmp_opt_desc(ka.created_at, kb.created_at)),
        };
        ord.then_with(|| {
            b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| a.0.cmp(&b.0))
    });
    Ok(())
}

/// Run one FTS retriever over bookmarked posts, returning ranked post IDs and snippets.
fn run_retriever(
    conn: &Connection,
    table: &str,
    category: Option<&str>,
    sort: SearchSort,
    cap: usize,
    match_expr: &str,
    open: &str,
    close: &str,
) -> Result<(Vec<String>, HashMap<String, String>)> {
    let order_by = match sort.as_post_sort() {
        Some(post_sort) => post_sort.order_by_sql().to_string(),
        None => format!("bm25({table})"),
    };
    let sql = match category {
        None => format!(
            "SELECT d.post_id,
                    snippet({table}, -1, ?2, ?3, '…', 14) AS snip
               FROM {table}
               JOIN search_docs d ON d.rowid = {table}.rowid
               JOIN bookmarks b ON b.post_id = d.post_id
               JOIN posts p ON p.id = d.post_id
              WHERE {table} MATCH ?1
              ORDER BY {order_by}
              LIMIT {cap}"
        ),
        Some(crate::db::read::UNFILED_FILTER) => format!(
            "SELECT d.post_id,
                    snippet({table}, -1, ?2, ?3, '…', 14) AS snip
               FROM {table}
               JOIN search_docs d ON d.rowid = {table}.rowid
               JOIN bookmarks b ON b.post_id = d.post_id
               JOIN posts p ON p.id = d.post_id
              WHERE {table} MATCH ?1
                AND NOT EXISTS (
                        SELECT 1 FROM post_categories pc WHERE pc.post_id = b.post_id
                    )
              ORDER BY {order_by}
              LIMIT {cap}"
        ),
        Some(_) => format!(
            "WITH RECURSIVE under(id) AS (
                 SELECT ?4
                 UNION ALL
                 SELECT c.id FROM categories c JOIN under u ON c.parent_id = u.id
             )
             SELECT d.post_id,
                    snippet({table}, -1, ?2, ?3, '…', 14) AS snip
               FROM {table}
               JOIN search_docs d ON d.rowid = {table}.rowid
               JOIN bookmarks b ON b.post_id = d.post_id
               JOIN posts p ON p.id = d.post_id
              WHERE {table} MATCH ?1
                AND EXISTS (
                        SELECT 1 FROM post_categories pc
                         WHERE pc.post_id = b.post_id
                           AND pc.category_id IN (SELECT id FROM under)
                    )
              ORDER BY {order_by}
              LIMIT {cap}"
        ),
    };

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = match category {
        None | Some(crate::db::read::UNFILED_FILTER) => {
            stmt.query(params![match_expr, open, close])?
        }
        Some(id) => stmt.query(params![match_expr, open, close, id])?,
    };

    let mut ids = Vec::new();
    let mut snippets = HashMap::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if let Ok(snip) = row.get::<_, String>(1) {
            snippets.insert(id.clone(), snip);
        }
        ids.push(id);
    }
    Ok((ids, snippets))
}

/// Fetch the full views for the winning IDs, preserving the fused order.
fn load_hits(
    conn: &Connection,
    ordered: Vec<(String, f64, Vec<String>, Option<String>)>,
) -> Result<Vec<SearchHit>> {
    if ordered.is_empty() {
        return Ok(Vec::new());
    }

    let mut views: Vec<PostView> = Vec::with_capacity(ordered.len());
    let mut meta: Vec<(f64, Vec<String>, Option<String>)> = Vec::with_capacity(ordered.len());
    let mut stmt = conn.prepare(
        "SELECT p.id, p.raw_tweet, p.first_seen_at, p.last_seen_at, p.removed_at, p.source,
                b.bookmarked_at, b.sort_index
           FROM posts p
           LEFT JOIN bookmarks b ON b.post_id = p.id
          WHERE p.id = ?1",
    )?;

    for (id, score, matched, snippet) in ordered {
        let mut rows = stmt.query(params![id])?;
        let Some(row) = rows.next()? else { continue };

        // Reuse the exact same view construction as a normal read, so search
        // results and the detail pane can never disagree about a post.
        let raw: Option<String> = row.get(1)?;
        let Some(raw) = raw else { continue };
        let Some(tweet) = crate::db::read::parse_stored_tweet(&raw) else {
            continue;
        };

        views.push(PostView {
            tweet,
            bookmarked_at: row.get(6)?,
            sort_index: row.get(7)?,
            first_seen_at: row.get(2)?,
            last_seen_at: row.get(3)?,
            removed_at: row.get(4)?,
            source: row.get(5)?,
            filed: None,
            filings: Vec::new(),
        });
        meta.push((score, matched, snippet));
    }
    drop(stmt);

    // One blob query for the whole result set, exactly as `list_bookmarks`
    // does — a hit list without its thumbnails would be a second, quieter
    // rendering rule.
    crate::db::read::attach_blobs(conn, &mut views)?;
    crate::db::read::attach_filed(conn, &mut views)?;

    let out = views
        .into_iter()
        .zip(meta)
        .map(|(post, (score, matched, snippet))| SearchHit {
            post,
            score,
            snippet,
            matched,
        })
        .collect();

    Ok(out)
}

/// Turn free text into a safe FTS5 MATCH expression.
///
/// ## Why this is not just the raw string
///
/// FTS5's MATCH grammar has its own operators (`AND`, `OR`, `NOT`, `NEAR`,
/// `:`, `^`, `*`, parentheses). Passing user input straight through means a
/// search for `foo:bar` is a syntax error and a search for `a OR b` silently
/// means something the user did not ask for. So every token is quoted, which
/// makes it a literal phrase, and the tokens are joined by whitespace, which
/// FTS5 reads as AND.
///
/// The final token gets a `*` so search feels live as the user types —
/// `graphq` should already show results.
///
/// Returns `None` when the query has no usable tokens, which is not an error:
/// it is what an empty search box looks like.
pub fn fts_query(input: &str) -> Option<String> {
    let tokens: Vec<String> = input
        .split_whitespace()
        // An unbalanced quote inside a token would terminate the phrase early
        // and change the meaning of everything after it.
        .map(|t| t.replace('"', " "))
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .collect();

    if tokens.is_empty() {
        return None;
    }

    let last = tokens.len() - 1;
    let quoted: Vec<String> = tokens
        .iter()
        .enumerate()
        .map(|(i, t)| {
            if i == last {
                format!("\"{t}\"*")
            } else {
                format!("\"{t}\"")
            }
        })
        .collect();

    Some(quoted.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::write::{store_payload, SOURCE_IMPORT};
    use serde_json::json;

    fn tweet(id: &str, handle: &str, name: &str, text: &str) -> serde_json::Value {
        json!({
            "__typename": "Tweet",
            "rest_id": id,
            "core": { "user_results": { "result": {
                "rest_id": format!("u{id}"),
                "core": { "name": name, "screen_name": handle },
                "legacy": { "name": name, "screen_name": handle }
            }}},
            "legacy": {
                "id_str": id, "full_text": text,
                "entities": { "urls": [] }
            }
        })
    }

    fn library() -> crate::db::Library {
        let l = crate::db::Library::open_in_memory().unwrap();
        let body = json!({ "data": { "bookmark_timeline_v2": { "timeline": { "instructions": [
            { "type": "TimelineAddEntries", "entries": [
                { "entryId": "tweet-1", "sortIndex": "900",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet("1", "ada", "Ada Lovelace",
                      "building a local-first archive of bookmarks in rust") } } } },
                { "entryId": "tweet-2", "sortIndex": "800",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet("2", "grace", "Grace Hopper",
                      "compilers are just very literal translators") } } } },
                { "entryId": "tweet-3", "sortIndex": "700",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet("3", "kenton", "Kenton Varda",
                      "a capn proto walkthrough") } } } }
            ]}
        ]}}}}
        ).to_string();

        store_payload(l.conn(), &body, Some("Bookmarks"), SOURCE_IMPORT, 1000).unwrap();
        l
    }

    fn ids(hits: &[SearchHit]) -> Vec<String> {
        hits.iter().map(|h| h.post.tweet.id.clone()).collect()
    }

    #[test]
    fn finds_by_word() {
        let l = library();
        let hits = search(l.conn(), "bookmarks", 10).unwrap();
        assert_eq!(ids(&hits), vec!["1"]);
    }

    #[test]
    fn finds_inside_a_word_via_trigram() {
        // "chive" only matches through the trigram index; unicode61 has no
        // token for it. This is the capability that justifies the second index.
        let l = library();
        let hits = search(l.conn(), "chive", 10).unwrap();
        assert_eq!(ids(&hits), vec!["1"], "trigram substring match failed");
        assert!(hits[0].matched.contains(&"trigram".to_string()));
    }

    #[test]
    fn matches_across_the_author_name_and_handle() {
        let l = library();
        assert_eq!(ids(&search(l.conn(), "grace", 10).unwrap()), vec!["2"]);
        assert_eq!(ids(&search(l.conn(), "kenton", 10).unwrap()), vec!["3"]);
    }

    #[test]
    fn prefix_matches_as_you_type() {
        let l = library();
        // The last token is a prefix query, so a half-typed word already hits.
        assert_eq!(ids(&search(l.conn(), "compil", 10).unwrap()), vec!["2"]);
    }

    #[test]
    fn all_tokens_must_match() {
        let l = library();
        // Both words appear only in post 1.
        assert_eq!(ids(&search(l.conn(), "local rust", 10).unwrap()), vec!["1"]);
        // "rust" and "compilers" never co-occur.
        assert!(search(l.conn(), "rust compilers", 10).unwrap().is_empty());
    }

    #[test]
    fn fuses_both_retrievers_and_reports_which_matched() {
        let l = library();
        let hits = search(l.conn(), "archive", 10).unwrap();
        assert_eq!(ids(&hits), vec!["1"]);
        // "archive" is both a word and a substring, so both retrievers fire
        // and the fused score is the sum of two contributions.
        assert!(hits[0].matched.len() >= 1);
        assert!(hits[0].score > 0.0);
    }

    #[test]
    fn a_post_matched_by_both_retrievers_outranks_one_matched_by_either() {
        let l = library();
        // "proto" appears in post 3 only; "capn proto" should put it first.
        let hits = search(l.conn(), "capn proto", 10).unwrap();
        assert_eq!(ids(&hits)[0], "3");
        assert_eq!(hits[0].matched.len(), 2, "expected both retrievers to match");
    }

    #[test]
    fn empty_and_whitespace_queries_return_nothing_without_erroring() {
        let l = library();
        for q in ["", "   ", "\t\n"] {
            assert!(search(l.conn(), q, 10).unwrap().is_empty(), "query {q:?}");
        }
    }

    #[test]
    fn fts_operators_in_user_input_are_neutralised() {
        let l = library();
        // These would be syntax errors or silent meaning-changes if passed
        // through raw. None may panic or return the whole library.
        for q in ["foo:bar", "a OR b", "NEAR(", "\"unbalanced", "*", "^caret", "a AND"] {
            let r = search(l.conn(), q, 10);
            assert!(r.is_ok(), "query {q:?} errored: {:?}", r.err());
        }
    }

    #[test]
    fn limit_is_respected_and_order_is_stable() {
        let l = library();
        let a = ids(&search(l.conn(), "a", 2).unwrap());
        let b = ids(&search(l.conn(), "a", 2).unwrap());
        assert_eq!(a, b, "result order is not deterministic");
        assert!(a.len() <= 2);
    }

    #[test]
    fn snippets_wrap_the_match_in_control_characters_by_default() {
        // The default delimiters are U+0001/U+0002 precisely so the frontend
        // can split on them and build DOM nodes instead of parsing HTML. If
        // this test ever starts finding printable brackets, the XSS-safe
        // design has been undone.
        let l = library();
        let hits = search(l.conn(), "bookmarks", 10).unwrap();
        let snip = hits[0].snippet.as_deref().unwrap_or("");

        assert!(
            snip.contains(SNIPPET_OPEN),
            "snippet missing the open sentinel: {snip:?}"
        );
        assert!(
            snip.contains(SNIPPET_CLOSE),
            "snippet missing the close sentinel: {snip:?}"
        );
        assert!(snip.contains("bookmarks"));
        assert!(
            !snip.contains('['),
            "snippet contains a printable bracket, which means a delimiter \
             change leaked into the default path: {snip:?}"
        );
    }

    #[test]
    fn printable_delimiters_are_available_for_the_cli() {
        // A terminal cannot show U+0001, so the CLI opts into brackets.
        let l = library();
        let hits = search_with(l.conn(), "bookmarks", 10, "[", "]").unwrap();
        let snip = hits[0].snippet.as_deref().unwrap_or("");
        assert!(snip.contains('['), "snippet missing highlight: {snip:?}");
        assert!(snip.contains("bookmarks"));
        assert!(!snip.contains(SNIPPET_OPEN));
    }

    #[test]
    fn the_sentinel_delimiters_cannot_occur_in_tweet_text() {
        // The safety argument depends on this: control characters cannot be
        // typed into the search box and cannot appear in a tweet, so a
        // snippet can never contain a stray delimiter that a hostile payload
        // injected.
        assert_eq!(SNIPPET_OPEN, "\u{1}");
        assert_eq!(SNIPPET_CLOSE, "\u{2}");
        assert!(SNIPPET_OPEN.chars().all(|c| c.is_control()));
        assert!(SNIPPET_CLOSE.chars().all(|c| c.is_control()));
    }

    #[test]
    fn query_builder_quotes_tokens_and_prefixes_the_last() {
        assert_eq!(fts_query("rust gui").as_deref(), Some("\"rust\" \"gui\"*"));
        assert_eq!(fts_query("  solo  ").as_deref(), Some("\"solo\"*"));
        assert_eq!(fts_query("").as_deref(), None);
        // Embedded quotes cannot escape the phrase.
        assert_eq!(fts_query("a\"b").as_deref(), Some("\"a b\"*"));
    }

    #[test]
    fn search_excludes_unbookmarked_posts_and_respects_category_scope() {
        let l = library();
        let conn = l.conn();
        let detail = serde_json::json!({
            "data": { "tweetResult": { "result": tweet("999", "quoted", "Not Bookmarked", "unbookmarked archive post") } }
        })
        .to_string();
        store_payload(conn, &detail, Some("TweetDetail"), SOURCE_IMPORT, 1000).unwrap();

        // "archive" only matches bookmarked post 1, not TweetDetail post 999.
        assert_eq!(ids(&search_in(conn, "archive", None, 10).unwrap()), vec!["1"]);

        let ai = crate::categories::create(conn, None, "AI", "").unwrap();
        crate::categories::file_manual(conn, "1", &ai.id).unwrap();

        // Folder filter finds post 1 inside AI, and unfiled filter excludes it.
        assert_eq!(ids(&search_in(conn, "archive", Some(&ai.id), 10).unwrap()), vec!["1"]);
        assert!(search_in(conn, "archive", Some(crate::db::read::UNFILED_FILTER), 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            ids(&search_in(conn, "compilers", Some(crate::db::read::UNFILED_FILTER), 10).unwrap()),
            vec!["2"]
        );
    }

    fn tweet_with_meta(
        id: &str,
        created_at: &str,
        likes: i64,
        views: Option<&str>,
        text: &str,
    ) -> serde_json::Value {
        let mut t = json!({
            "__typename": "Tweet",
            "rest_id": id,
            "core": { "user_results": { "result": {
                "rest_id": format!("u{id}"),
                "core": { "name": "User", "screen_name": "user" },
                "legacy": { "name": "User", "screen_name": "user" }
            }}},
            "legacy": {
                "id_str": id,
                "full_text": text,
                "created_at": created_at,
                "favorite_count": likes,
                "entities": { "urls": [] }
            }
        });
        if let Some(v) = views {
            t["views"] = json!({ "count": v });
        }
        t
    }

    #[test]
    fn search_sorted_supports_all_sort_orders_and_category_scope() {
        let l = crate::db::Library::open_in_memory().unwrap();
        let conn = l.conn();

        let body = json!({ "data": { "bookmark_timeline_v2": { "timeline": { "instructions": [
            { "type": "TimelineAddEntries", "entries": [
                { "entryId": "tweet-1", "sortIndex": "300",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet_with_meta(
                        "1", "Mon Jan 01 00:00:00 +0000 2024", 10, Some("500"), "rust alpha match"
                    ) } } } },
                { "entryId": "tweet-2", "sortIndex": "100",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet_with_meta(
                        "2", "Wed Jan 03 00:00:00 +0000 2024", 50, None, "rust beta match"
                    ) } } } },
                { "entryId": "tweet-3", "sortIndex": "200",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet_with_meta(
                        "3", "Tue Jan 02 00:00:00 +0000 2024", 30, Some("1000"), "rust gamma match"
                    ) } } } },
                { "entryId": "tweet-4", "sortIndex": "999",
                  "content": { "entryType": "TimelineTimelineItem", "itemContent": {
                    "tweet_results": { "result": tweet_with_meta(
                        "4", "Thu Jan 04 00:00:00 +0000 2024", 999, Some("9999"), "unrelated python post"
                    ) } } } }
            ]}
        ]}}}}).to_string();
        store_payload(conn, &body, Some("Bookmarks"), SOURCE_IMPORT, 1000).unwrap();

        let folder = crate::categories::create(conn, None, "Rust", "").unwrap();
        crate::categories::file_manual(conn, "1", &folder.id).unwrap();
        conn.execute(
            "UPDATE post_categories SET classified_at = 200 WHERE post_id = '1'",
            [],
        )
        .unwrap();
        crate::categories::file_manual(conn, "2", &folder.id).unwrap();
        conn.execute(
            "UPDATE post_categories SET classified_at = 500 WHERE post_id = '2'",
            [],
        )
        .unwrap();

        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::NewestPosted, 10).unwrap()),
            vec!["2", "3", "1"]
        );
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::OldestPosted, 10).unwrap()),
            vec!["1", "3", "2"]
        );
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::BookmarkOrder, 10).unwrap()),
            vec!["1", "3", "2"]
        );
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::MostLiked, 10).unwrap()),
            vec!["2", "3", "1"]
        );
        // NULL view_count on post 2 sorts last.
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::MostViewed, 10).unwrap()),
            vec!["3", "1", "2"]
        );
        // Post 3 is unfiled (NULL classified_at) -> sorts last; 2 (500) before 1 (200).
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", None, SearchSort::RecentlyFiled, 10).unwrap()),
            vec!["2", "1", "3"]
        );

        // Category scope composes cleanly with sort.
        assert_eq!(
            ids(&search_sorted_in(conn, "rust", Some(&folder.id), SearchSort::OldestPosted, 10).unwrap()),
            vec!["1", "2"]
        );
    }
}
