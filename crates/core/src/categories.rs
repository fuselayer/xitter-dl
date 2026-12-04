//! Folders, and where a post was filed.
//!
//! A category is a folder: it has a label, a sentence saying what belongs in it,
//! and optionally a parent. The classifier reads the label and the sentence, so
//! both travel together — a bare label like "markets" is not a definition.
//!
//! ## Why the tree lives in SQL rather than in the window
//!
//! Dragging a folder into another folder is a move, and a move that produces a
//! cycle would make the tree unrenderable and the recursive filter non-
//! terminating. The check belongs next to the write, where every caller gets it,
//! rather than in one component's drop handler.
//!
//! ## Counts
//!
//! `own` is how many posts sit in this folder; `total` includes everything below
//! it, because a folder that shows zero while holding a subfolder full of posts
//! reads as broken.

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{Error, Result};

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub parent_id: Option<String>,
    pub label: String,
    /// What belongs here, in a sentence. Read by the classifier.
    pub criteria: String,
    pub position: i64,
    /// Posts filed directly in this folder.
    pub own: i64,
    /// Posts filed here or anywhere below.
    pub total: i64,
}

/// Every folder, flat, ordered the way the tree is drawn.
///
/// The window builds the tree itself: one flat pass is cheaper over IPC than a
/// nested structure, and a flat list keeps "drag into" a single-row update.
/// Where the classifier files a post that fits nothing else.
///
/// A choice with no way out is not a choice: given only real folders, a model
/// asked to pick one will pick one — confidently — even for a bare link. This
/// folder is that way out, and it is an ordinary folder so the posts that land
/// there can be read, renamed and argued with.
pub const UNSORTED_ID: &str = "unsorted";
pub const UNSORTED_LABEL: &str = "Unsorted";
pub const UNSORTED_CRITERIA: &str = "The post fits none of the other folders, or there is too little of it to judge: a bare link, a bare image, or a reply with no subject.";

/// Make sure the escape hatch exists. Idempotent, and never touches the
/// user's own folders — if it was renamed, the id still holds the verdict.
pub fn ensure_unsorted(conn: &Connection) -> Result<()> {
    let exists = conn
        .query_row("SELECT 1 FROM categories WHERE id = ?1", params![UNSORTED_ID], |_| Ok(()))
        .optional()?
        .is_some();
    if exists {
        return Ok(());
    }
    let position: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position) + 1, 0) FROM categories WHERE parent_id IS NULL",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO categories (id, parent_id, label, criteria, position, created_at)
         VALUES (?1, NULL, ?2, ?3, ?4, ?5)",
        params![UNSORTED_ID, UNSORTED_LABEL, UNSORTED_CRITERIA, position, crate::now()],
    )?;
    Ok(())
}

pub fn list(conn: &Connection) -> Result<Vec<Category>> {
    let mut posts_in: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT pc.category_id, pc.post_id
               FROM post_categories pc
               JOIN bookmarks b ON b.post_id = pc.post_id",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let cat_id: String = row.get(0)?;
            let post_id: String = row.get(1)?;
            posts_in.entry(cat_id).or_default().push(post_id);
        }
    }

    let mut out = Vec::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, parent_id, label, criteria, position
               FROM categories
              ORDER BY COALESCE(parent_id, ''), position, label",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            out.push(Category {
                own: posts_in.get(&id).map(|v| v.len() as i64).unwrap_or(0),
                id,
                parent_id: row.get(1)?,
                label: row.get(2)?,
                criteria: row.get(3)?,
                position: row.get(4)?,
                total: 0,
            });
        }
    }

    // Roll up distinct bookmarked post ids to every ancestor so tagging a post in
    // two sibling subfolders does not double-count it in their parent.
    if !out.is_empty() {
        let parent_of: std::collections::HashMap<&str, Option<&str>> = out
            .iter()
            .map(|c| (c.id.as_str(), c.parent_id.as_deref()))
            .collect();
        let mut totals: std::collections::HashMap<String, std::collections::HashSet<&str>> =
            std::collections::HashMap::new();
        for (cat_id, pids) in &posts_in {
            let mut cursor: Option<&str> = Some(cat_id.as_str());
            let mut guard = 0;
            while let Some(current) = cursor {
                guard += 1;
                if guard > 64 {
                    break; // a cycle that predates the guard; do not spin
                }
                let set = totals.entry(current.to_string()).or_default();
                for pid in pids {
                    set.insert(pid.as_str());
                }
                cursor = parent_of.get(current).copied().flatten();
            }
        }
        for c in &mut out {
            c.total = totals.get(&c.id).map(|s| s.len() as i64).unwrap_or(0);
        }
    }

    // Sorting by parent then position groups children under their parent, which
    // is what the window wants for indentation; order within a group is the
    // user's drag order.
    out.sort_by(|a, b| {
        a.parent_id
            .clone()
            .unwrap_or_default()
            .cmp(&b.parent_id.clone().unwrap_or_default())
            .then(a.position.cmp(&b.position))
            .then(a.label.cmp(&b.label))
    });
    Ok(out)
}

/// Create a folder at the end of its parent's list.
pub fn create(
    conn: &Connection,
    parent_id: Option<&str>,
    label: &str,
    criteria: &str,
) -> Result<Category> {
    let label = label.trim();
    if label.is_empty() {
        return Err(Error::Invalid("a category needs a name".into()));
    }
    let id = next_id(conn)?;
    let position: i64 = conn.query_row(
        "SELECT COALESCE(MAX(position) + 1, 0) FROM categories
          WHERE parent_id IS ?1",
        params![parent_id],
        |r| r.get(0),
    )?;
    conn.execute(
        "INSERT INTO categories (id, parent_id, label, criteria, position, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, parent_id, label, criteria.trim(), position, crate::now()],
    )?;
    Ok(Category {
        id,
        parent_id: parent_id.map(str::to_owned),
        label: label.to_string(),
        criteria: criteria.trim().to_string(),
        position,
        own: 0,
        total: 0,
    })
}

/// Rename a folder and rewrite what belongs in it.
pub fn update(conn: &Connection, id: &str, label: &str, criteria: &str) -> Result<()> {
    let label = label.trim();
    if label.is_empty() {
        return Err(Error::Invalid("a category needs a name".into()));
    }
    let n = conn.execute(
        "UPDATE categories SET label = ?2, criteria = ?3 WHERE id = ?1",
        params![id, label, criteria.trim()],
    )?;
    if n == 0 {
        return Err(Error::Invalid("no such category".into()));
    }
    Ok(())
}

/// Move a folder under another one (or back to the root), at `position`.
///
/// Refuses to move a folder into itself or into one of its own descendants:
/// that would detach the subtree from the root and leave a cycle in the
/// recursive filter.
pub fn move_to(
    conn: &Connection,
    id: &str,
    parent_id: Option<&str>,
    position: Option<i64>,
) -> Result<()> {
    if parent_id == Some(id) {
        return Err(Error::Invalid("a folder cannot contain itself".into()));
    }

    let previous: Option<String> = conn
        .query_row(
            "SELECT parent_id FROM categories WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| Error::Invalid("no such category".into()))?;

    if let Some(parent) = parent_id {
        let parent_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?1)",
            params![parent],
            |r| r.get(0),
        )?;
        if !parent_exists {
            return Err(Error::Invalid("no such category".into()));
        }

        let mut cursor = Some(parent.to_string());
        let mut guard = 0;
        while let Some(current) = cursor {
            guard += 1;
            if guard > 128 {
                return Err(Error::Invalid("category tree is cyclic".into()));
            }
            if current == id {
                return Err(Error::Invalid(
                    "a folder cannot be moved into its own contents".into(),
                ));
            }
            cursor = conn
                .query_row(
                    "SELECT parent_id FROM categories WHERE id = ?1",
                    params![current],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
        }
    }

    let apply_move = |c: &Connection| -> Result<()> {
        let mut siblings: Vec<String> = {
            let mut stmt = c.prepare(
                "SELECT id FROM categories WHERE parent_id IS ?1 AND id <> ?2
                  ORDER BY position, label, rowid",
            )?;
            let mut rows = stmt.query(params![parent_id, id])?;
            let mut out = Vec::new();
            while let Some(row) = rows.next()? {
                out.push(row.get(0)?);
            }
            out
        };

        let insert_at = match position {
            Some(p) if p <= 0 => 0,
            Some(p) => (p as usize).min(siblings.len()),
            None => siblings.len(),
        };
        siblings.insert(insert_at, id.to_string());

        c.execute(
            "UPDATE categories SET parent_id = ?2, position = ?3 WHERE id = ?1",
            params![id, parent_id, insert_at as i64],
        )?;
        for (index, sib) in siblings.iter().enumerate() {
            c.execute(
                "UPDATE categories SET position = ?2 WHERE id = ?1",
                params![sib, index as i64],
            )?;
        }

        if previous.as_deref() != parent_id {
            resequence(c, previous.as_deref())?;
        }
        Ok(())
    };

    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        apply_move(&tx)?;
        tx.commit()?;
    } else {
        apply_move(conn)?;
    }

    Ok(())
}

/// Renumber a parent's children `0..n` in their current order.
///
/// The window says "drop it third" as an index, and an index only means
/// something if the siblings are dense. Doing it on every write keeps the
/// numbers stable without the UI having to reason about gaps.
fn resequence(conn: &Connection, parent_id: Option<&str>) -> Result<()> {
    let mut ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM categories WHERE parent_id IS ?1
              ORDER BY position, rowid",
        )?;
        let mut rows = stmt.query(params![parent_id])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(row.get(0)?);
        }
        out
    };
    for (index, id) in ids.drain(..).enumerate() {
        conn.execute(
            "UPDATE categories SET position = ?2 WHERE id = ?1",
            params![id, index as i64],
        )?;
    }
    Ok(())
}

/// Delete a folder, its subfolders, and every filing inside them.
pub fn delete(conn: &Connection, id: &str) -> Result<()> {
    // `ON DELETE CASCADE` handles the subtree and the filings, but only because
    // the connection turns foreign keys on; see `db::open`.
    conn.execute("DELETE FROM categories WHERE id = ?1", params![id])?;
    Ok(())
}

/// Add a folder assignment to a post (used by tests and simple callers).
pub fn assign(conn: &Connection, post_id: &str, category_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO post_categories (post_id, category_id, classified_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(post_id, category_id) DO UPDATE SET
           classified_at = excluded.classified_at",
        params![post_id, category_id, crate::now()],
    )?;
    Ok(())
}

/// Remove every verdict (classifier and manual), leaving the folders untouched.
pub fn clear_all(conn: &Connection) -> Result<usize> {
    Ok(conn.execute("DELETE FROM post_categories", [])?)
}

/// Remove only classifier-generated filings, preserving the user's manual tags.
pub fn clear_classifier(conn: &Connection) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM post_categories WHERE IFNULL(source, 'classifier') <> 'manual'",
        [],
    )?)
}

/// File a post with the evidence that produced the classifier verdict.
///
/// Never modifies a post that already has any manual tag, and replaces prior
/// classifier verdicts for the post so stale model/taxonomy rows do not stick.
pub fn file(
    conn: &Connection,
    post_id: &str,
    category_id: &str,
    confidence: Option<f64>,
    score: Option<f64>,
    model: &str,
    taxonomy_hash: &str,
) -> Result<()> {
    let apply = |c: &Connection| -> Result<()> {
        let has_manual: bool = c.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM post_categories
                  WHERE post_id = ?1 AND IFNULL(source, 'classifier') = 'manual'
             )",
            params![post_id],
            |r| r.get(0),
        )?;
        if has_manual {
            return Ok(());
        }
        c.execute(
            "DELETE FROM post_categories
              WHERE post_id = ?1 AND IFNULL(source, 'classifier') <> 'manual'",
            params![post_id],
        )?;
        c.execute(
            "INSERT INTO post_categories
                 (post_id, category_id, confidence, score, model, taxonomy_hash, classified_at, source)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'classifier')
             ON CONFLICT(post_id, category_id) DO UPDATE SET
               confidence    = excluded.confidence,
               score         = excluded.score,
               model         = excluded.model,
               taxonomy_hash = excluded.taxonomy_hash,
               classified_at = excluded.classified_at,
               source        = 'classifier'",
            params![post_id, category_id, confidence, score, model, taxonomy_hash, crate::now()],
        )?;
        Ok(())
    };

    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        apply(&tx)?;
        tx.commit()?;
    } else {
        apply(conn)?;
    }
    Ok(())
}

/// File a post into a folder by hand, adding it alongside any other folders.
///
/// The verdict carries no confidence, score, model or taxonomy hash on
/// purpose: those describe a model's reasoning, and this row is a decision.
/// What earns it is `source = 'manual'`, which every classifier selection
/// query treats as settled. If filed into any real folder, any stale automatic
/// `unsorted` row is cleared.
pub fn file_manual(conn: &Connection, post_id: &str, category_id: &str) -> Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM categories WHERE id = ?1)",
        params![category_id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(Error::invalid("that folder no longer exists"));
    }
    let apply = |c: &Connection| -> Result<()> {
        if category_id != UNSORTED_ID {
            c.execute(
                "DELETE FROM post_categories
                  WHERE post_id = ?1 AND category_id = ?2 AND IFNULL(source, 'classifier') <> 'manual'",
                params![post_id, UNSORTED_ID],
            )?;
        }
        c.execute(
            "INSERT INTO post_categories
                 (post_id, category_id, confidence, score, model, taxonomy_hash, classified_at, source)
             VALUES (?1, ?2, NULL, NULL, 'manual', NULL, ?3, 'manual')
             ON CONFLICT(post_id, category_id) DO UPDATE SET
               confidence    = NULL,
               score         = NULL,
               model         = 'manual',
               taxonomy_hash = NULL,
               classified_at = excluded.classified_at,
               source        = 'manual'",
            params![post_id, category_id, crate::now()],
        )?;
        Ok(())
    };

    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        apply(&tx)?;
        tx.commit()?;
    } else {
        apply(conn)?;
    }
    Ok(())
}

/// Remove a post from one specific folder. Returns whether a row was deleted.
pub fn unfile_from(conn: &Connection, post_id: &str, category_id: &str) -> Result<bool> {
    let removed = conn.execute(
        "DELETE FROM post_categories WHERE post_id = ?1 AND category_id = ?2",
        params![post_id, category_id],
    )?;
    Ok(removed > 0)
}

/// Remove all folder assignments for a post, manual or machine, so the next run asks again.
pub fn unfile(conn: &Connection, post_id: &str) -> Result<bool> {
    let removed = conn.execute("DELETE FROM post_categories WHERE post_id = ?1", params![post_id])?;
    Ok(removed > 0)
}

fn next_id(conn: &Connection) -> Result<String> {
    // Readable ids keep hand-edited databases and CLI output legible; the
    // tree is small, so a counter per prefix is fine.
    let mut n: i64 = conn.query_row("SELECT COUNT(*) + 1 FROM categories", [], |r| r.get(0))?;
    loop {
        let candidate = format!("c{n:04}");
        let taken: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM categories WHERE id = ?1",
                params![candidate],
                |r| r.get(0),
            )
            .optional()?;
        if taken.is_none() {
            return Ok(candidate);
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::configure(&conn).unwrap();
        crate::db::migrate(&mut conn).unwrap();
        conn
    }

    #[test]
    fn the_escape_hatch_is_created_once_and_never_overwritten() {
        let conn = db();

        ensure_unsorted(&conn).unwrap();
        let first = list(&conn).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, UNSORTED_ID);
        assert!(first[0].criteria.contains("fits none"));

        // Renaming it is the user's business; the id is what a verdict stores,
        // so a second call must not clobber the name.
        update(&conn, UNSORTED_ID, "Cherries", "odd ones").unwrap();
        ensure_unsorted(&conn).unwrap();
        let again = list(&conn).unwrap();
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].label, "Cherries");
    }

    #[test]
    fn a_manual_filing_outranks_a_later_classifier_verdict() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source) VALUES ('p1', 'hi', 0, 'capture')",
            [],
        )
        .unwrap();
        create(&conn, None, "AI", "").unwrap();
        create(&conn, None, "Books", "").unwrap();
        let folders = list(&conn).unwrap();
        let ai = folders.iter().find(|c| c.label == "AI").unwrap().id.clone();
        let books = folders.iter().find(|c| c.label == "Books").unwrap().id.clone();

        file_manual(&conn, "p1", &ai).unwrap();
        let (category, source): (String, String) = conn
            .query_row(
                "SELECT category_id, source FROM post_categories WHERE post_id = 'p1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(category, ai);
        assert_eq!(source, "manual");

        // The classifier may still run over the library; its upsert must not
        // move a row the user placed.
        file(&conn, "p1", &books, Some(0.9), None, "jev-x", "hash").unwrap();
        let after: String = conn
            .query_row(
                "SELECT category_id FROM post_categories WHERE post_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, ai);

        // Clearing it makes the post pending again, so a run picks it up.
        assert!(unfile(&conn, "p1").unwrap());
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM post_categories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0);
        file(&conn, "p1", &books, Some(0.9), None, "jev-x", "hash").unwrap();
    }

    #[test]
    fn filing_into_a_folder_that_is_gone_is_a_clean_error() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source) VALUES ('p1', 'hi', 0, 'capture')",
            [],
        )
        .unwrap();
        let err = file_manual(&conn, "p1", "c9999").unwrap_err();
        assert!(err.to_string().contains("no longer exists"), "{err}");
    }

    #[test]
    fn a_folder_can_hold_folders_and_counts_roll_up() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source)
             VALUES ('p1', 'hello', 0, 'capture'), ('p2', 'world', 0, 'capture'), ('q1', 'quoted', 0, 'capture')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO bookmarks (post_id, observed_at) VALUES ('p1', 0), ('p2', 0)",
            [],
        )
        .unwrap();
        let tech = create(&conn, None, "Tech", "Software").unwrap();
        let ai = create(&conn, Some(&tech.id), "AI", "Models").unwrap();
        assign(&conn, "p1", &tech.id).unwrap();
        assign(&conn, "p2", &ai.id).unwrap();
        assign(&conn, "q1", &ai.id).unwrap();

        let all = list(&conn).unwrap();
        let parent = all.iter().find(|c| c.id == tech.id).unwrap();
        let child = all.iter().find(|c| c.id == ai.id).unwrap();
        assert_eq!(parent.own, 1);
        assert_eq!(parent.total, 2, "parent count includes the child's bookmarked posts only");
        assert_eq!(child.own, 1);
        assert_eq!(child.total, 1);
    }

    #[test]
    fn move_to_reorders_siblings_in_both_directions() {
        let conn = db();
        let a = create(&conn, None, "A", "").unwrap();
        let _b = create(&conn, None, "B", "").unwrap();
        let c = create(&conn, None, "C", "").unwrap();

        // Move C before A (position 0): order becomes C, A, B.
        move_to(&conn, &c.id, None, Some(0)).unwrap();
        let labels: Vec<String> = list(&conn).unwrap().into_iter().map(|x| x.label).collect();
        assert_eq!(labels, vec!["C", "A", "B"]);

        // Move A after B (position 2): order becomes C, B, A.
        move_to(&conn, &a.id, None, Some(2)).unwrap();
        let labels: Vec<String> = list(&conn).unwrap().into_iter().map(|x| x.label).collect();
        assert_eq!(labels, vec!["C", "B", "A"]);
    }

    #[test]
    fn creating_after_deleting_a_middle_category_does_not_collide() {
        let conn = db();
        let _a = create(&conn, None, "A", "").unwrap();
        let b = create(&conn, None, "B", "").unwrap();
        let _c = create(&conn, None, "C", "").unwrap();

        delete(&conn, &b.id).unwrap();
        let d = create(&conn, None, "D", "").unwrap();
        let e = create(&conn, None, "E", "").unwrap();
        assert_ne!(d.id, e.id);
    }

    #[test]
    fn a_folder_cannot_be_moved_into_itself_or_its_child() {
        let conn = db();
        let a = create(&conn, None, "A", "").unwrap();
        let b = create(&conn, Some(&a.id), "B", "").unwrap();
        let c = create(&conn, Some(&b.id), "C", "").unwrap();

        assert!(move_to(&conn, &a.id, Some(&a.id), None).is_err());
        assert!(move_to(&conn, &a.id, Some(&b.id), None).is_err());
        assert!(move_to(&conn, &a.id, Some(&c.id), None).is_err());
        // The legal direction is fine.
        assert!(move_to(&conn, &c.id, None, None).is_ok());
    }

    #[test]
    fn deleting_a_folder_takes_its_children_and_their_filings() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source)
             VALUES ('p1', 'hi', 0, 'capture')",
            [],
        )
        .unwrap();
        let a = create(&conn, None, "A", "").unwrap();
        let b = create(&conn, Some(&a.id), "B", "").unwrap();
        assign(&conn, "p1", &b.id).unwrap();

        delete(&conn, &a.id).unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM categories", [], |r| r.get(0))
            .unwrap();
        let filed: i64 = conn
            .query_row("SELECT COUNT(*) FROM post_categories", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
        assert_eq!(filed, 0);
        // The post itself outlives the folder; folders are a view of it.
        let posts: i64 = conn
            .query_row("SELECT COUNT(*) FROM posts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(posts, 1);
    }

    #[test]
    fn a_post_can_live_in_multiple_folders_and_parent_deduplicates_counts() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source) VALUES ('p1', 'hi', 0, 'capture')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO bookmarks (post_id, observed_at) VALUES ('p1', 0)", [])
            .unwrap();
        ensure_unsorted(&conn).unwrap();
        let tech = create(&conn, None, "Tech", "").unwrap();
        let ai = create(&conn, Some(&tech.id), "AI", "").unwrap();
        let rust = create(&conn, Some(&tech.id), "Rust", "").unwrap();

        // Simulate classifier filing into Unsorted first, then user filing into AI + Rust.
        file(&conn, "p1", UNSORTED_ID, Some(0.4), None, "jev-x", "h").unwrap();
        file_manual(&conn, "p1", &ai.id).unwrap();
        file_manual(&conn, "p1", &rust.id).unwrap();

        let folders = list(&conn).unwrap();
        assert_eq!(folders.iter().find(|c| c.id == UNSORTED_ID).unwrap().own, 0);
        assert_eq!(folders.iter().find(|c| c.id == ai.id).unwrap().own, 1);
        assert_eq!(folders.iter().find(|c| c.id == rust.id).unwrap().own, 1);
        // Parent holds p1 via two subfolders, counted once as 1 distinct bookmark.
        let p = folders.iter().find(|c| c.id == tech.id).unwrap();
        assert_eq!(p.own, 0);
        assert_eq!(p.total, 1);

        // Removing one keeps the other.
        assert!(unfile_from(&conn, "p1", &ai.id).unwrap());
        let folders = list(&conn).unwrap();
        assert_eq!(folders.iter().find(|c| c.id == ai.id).unwrap().own, 0);
        assert_eq!(folders.iter().find(|c| c.id == rust.id).unwrap().own, 1);
        assert_eq!(folders.iter().find(|c| c.id == tech.id).unwrap().total, 1);
    }

    #[test]
    fn clear_classifier_keeps_manual_filings() {
        let conn = db();
        conn.execute(
            "INSERT INTO posts (id, text, first_seen_at, source)
             VALUES ('p1', 'manual', 0, 'capture'), ('p2', 'ai', 0, 'capture')",
            [],
        )
        .unwrap();
        let c1 = create(&conn, None, "AI", "").unwrap();
        file_manual(&conn, "p1", &c1.id).unwrap();
        file(&conn, "p2", &c1.id, Some(0.9), None, "jev-x", "h").unwrap();

        let removed = clear_classifier(&conn).unwrap();
        assert_eq!(removed, 1);
        let left: Vec<String> = {
            let mut s = conn.prepare("SELECT post_id FROM post_categories").unwrap();
            s.query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };
        assert_eq!(left, vec!["p1"]);
    }
}
