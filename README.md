# xitter-dl

A local-first archive and reader for your X (Twitter) bookmarks. Unlike scrapers or SaaS bookmark managers, **xitter-dl** uses zero X APIs, OAuth tokens, or cloud sync: a tiny userscript passively clones the GraphQL responses your own browser already received on `x.com` and sends them over loopback (`127.0.0.1`) to a native desktop app, saving everything in one offline SQLite database you own forever.

- **Zero X API, zero credentials.** Clones `fetch`/`XHR` responses inside your own Firefox or Chrome session — never touches `auth_token` or `ct0`, and never sends timeline requests on its own.
- **One portable SQLite database.** Every bookmark, quoted post, raw GraphQL payload, folder assignment, and search index lives in `%APPDATA%\xitter-dl\library.sqlite` beside content-addressed `media/` thumbnails.
- **Local bookmark removal.** Click the filled bookmark ribbon under a post and confirm **Remove bookmark**. The post disappears from feeds, folders, and search, including after re-import. The `deleted_bookmarks` table keeps its `post_id` as text, its `tweet_url` as `https://x.com/i/status/<post_id>`, and its `deleted_at` time in Unix seconds (UTC). Removal happens entirely on your device.
- **Instant offline search.** Dual SQLite FTS5 indexes (`unicode61` BM25 + `trigram` substring/CJK fused with Reciprocal Rank Fusion), quoted phrase matching, folder scoping, and 7 sort orders.
- **Full X Articles and embeds.** Passively archives full article bodies, formatting, inline images, and embedded tweets for offline reading whenever you open an article on X.
- **Compact native desktop app + CLI.** Built with Rust, Tauri 2, and Svelte 5 (~13.9 MB desktop binary, ~3.3 MB `xdl` CLI) with no Electron overhead and no background daemon when closed.
- **Folders, drag-and-drop, and optional AI filing.** Organize posts across multiple nested folders by dragging tweets onto folders/tabs, `Ctrl+clicking`, or filing them with OpenAI Decisions or a JEV provider using your folder descriptions.

```text
┌────────────────────────┐     loopback HTTP      ┌─────────────────────────────┐
│ Your browser on x.com  │ ───(127.0.0.1 only)──► │ xitter-dl desktop app       │
│  • Clones timeline JSON│     Bearer-authed      │  • SQLite + FTS5 + media/   │
│  • Fetches small thumbs│                        │  • Only listens while open  │
└────────────────────────┘                        └─────────────────────────────┘
```

Import a captured GraphQL payload, search offline, and inspect your library from the CLI (`xdl`):

```powershell
xdl import .\fixtures\bookmarks-page.json
# imported 1 file(s): 4 seen, 4 new, 0 already present
# library now holds 4 bookmarks across 4 posts

xdl search "bookmarked"
# 1843712994563928064  @author0  20:12 · 2026-10-07
#     A plain [bookmarked] post.
#     [unicode61+trigram]  (1 result(s))
```

## Contents

- [Getting started](#getting-started)
- [Using xitter-dl](#using-xitter-dl)
- [Command line (`xdl`)](#command-line-xdl)
- [Data and privacy](#data-and-privacy)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Getting started

### Prerequisites

- **Windows 10 or later**
- **Browser extensions:** Tampermonkey or Violentmonkey in Firefox or Chrome
- **Build tools (from source):** Rust toolchain (MSVC), Node.js 20+, and `pnpm`

### 1. Build and launch

```powershell
git clone https://github.com/fuselayer/xitter-dl.git
cd xitter-dl

cargo fetch
pnpm --dir ui install
pnpm --dir ui build

cargo build --release -p xitter-dl-app --features custom-protocol
cargo build --release -p xitter-dl-cli   # optional CLI binary (target\release\xdl.exe)

.\scripts\install-windows.ps1
```

Press **Win**, type **xitter-dl**, and press **Enter**. After each update, rebuild the UI and standalone executable, then run the install script again. It updates the same installed copy and verifies the Start menu shortcut. To use an existing installation folder, pass `-InstallDirectory` on the first run.

> **Note:** On Windows hosts that restrict unsigned local `.ps1` scripts or share a pinned repo environment, prefix Cargo/pnpm commands with `.\scripts\dev.cmd` (for example `.\scripts\dev.cmd cargo build --release -p xitter-dl-app --features custom-protocol`). Debug builds expect the Vite dev server on `http://localhost:5273` (`pnpm --dir ui dev`) and show `ERR_CONNECTION_REFUSED` on their own — always use `--release ... --features custom-protocol` for a standalone binary.

### 2. Connect your browser

1. **Install the userscript:** Open `xitter-dl` and click **Install userscript** in the left rail (or install [`userscript/xitter-dl-capture.user.js`](https://raw.githubusercontent.com/fuselayer/xitter-dl/main/userscript/xitter-dl-capture.user.js) in Tampermonkey/Violentmonkey). The in-app button serves the bundled script over a short-lived local `127.0.0.1` URL so installs and future updates happen in one click.
2. **Open X:** Visit your timeline (`https://x.com/home`), any tweet/article page, or `https://x.com/i/bookmarks` (or `https://x.com/i/history`).
3. **Pair once.** Click the xitter-dl feather near the bottom-right corner, choose **Connect to xitter-dl**, then click **Approve** in the desktop window. You can also enter the 8-character code from **Connect browser** or **Add browser**.
4. **Browse & bookmark:** Click **Bookmark** on any post across your home timeline, tweet pages, profiles, search, or explore to save it live as you go, or scroll `/i/bookmarks` to backfill existing bookmarks and `?name=small` thumbnails into your local library automatically.

Pairing survives restarts, browser updates, and app updates. You only re-pair if you click **Unpair**, clear userscript storage, or add another browser via **Add browser**.

---

## Using xitter-dl

### Search and sorting

- **Live full-text search:** Press `/` to focus the search box (`Esc` to clear). Search matches across post text, long-form notes, author names/handles, alt text, and link card titles.
- **Exact search.** Type `"claude code"` or `“claude code”` to find that phrase, in order, ignoring case. Remove the quotes to return to broad search.
- **Folder scope and sorting:** Search filters to the currently open folder by default (with a one-click **Search all** toggle), and both feeds and search results can be sorted by **Best match** (search), **Bookmark order**, **Newest posted**, **Oldest posted**, **Most liked**, **Most viewed**, or **Recently filed**.

### Folders, multi-tagging, and drag-and-drop

- **Folder tabs & tree:** Top-level folders appear in the sticky tab strip above the feed; nested subfolders live in the right rail. Selecting a parent folder includes all child folders, and switching folders preserves your scroll position.
- **Edit the tree:** Drag folders onto each other in the right rail to nest them, drag above/below to reorder, or double-click a folder to rename it and edit its classification description.
- **Drag tweets onto folders:** Grab any tweet row by its avatar, header, or card padding and drop it onto a folder in the right rail or a tab at the top (hold `Shift` while dropping to move it out of the current folder instead of adding an extra tag).
- **Quick tagger:** **Ctrl+click** (or **Cmd+click**) any post row — or click its tag button — to assign multiple folders or create a new root folder inline. Manual tags are marked and preserved across AI classification runs.

### X Articles, media, and themes

- **Offline X Article reader:** Opening an article on `x.com` lets the userscript capture its full body, formatting, inline media, and embedded tweets (`TweetResultsByRestIds`) so you can read the complete article offline in a modal.
- **Thumbnails without bloat:** Only `?name=small` previews (680 px wide, ~47 kB per image) and avatars are cached under `media\<sha256>.<ext>` — never multi-hundred-megabyte full videos or `?name=orig` files. Clicking an image opens a full-bleed lightbox.
- **Themes:** Switch between **Auto** (follows Windows), **Light**, **Dim**, and **Black** (Lights out) in the bottom-left rail.

### Optional AI auto-classification

In **Settings → Classification**, choose a provider and enter its API key. Posts are filed into folders using the folder descriptions you wrote, along with confidence and fit scores.

| Provider | Endpoint | Default / Free model | Notes |
|---|---|---|---|
| **BeatAPI** | `api.beatapi.io/v1` | `jev-1.14-free` | Free model with vision; 1 req/min default (10 req/min after top-up) |
| **TypeSafe** | `api.typesafe.ai` | `jev-latest` | 200 req/min default; billed per input token |
| **OpenCode Zen** | `opencode.ai/zen` | `jev-1.13-free` | Free tier is rate-limited |
| **OpenAI Decisions** | `api.openai.com/v1/decisions` | `gpt-6-luna` | Use a project API key from your linked organization. [Claim subscription credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) |
| **Custom** | User-configured HTTPS URL | — | Any host serving the `/v1/systemone` endpoint |

- **Keys stay in Windows Credential Manager:** API keys are never written to `settings.json` and cannot be read back by the UI.
- **Capped, resumable runs:** Choose **File N posts** (`25`, `100`, `250`, `500`, or `all`). Runs pace themselves under your configured requests-per-minute limit, handle `429` rate limits with a countdown, and can be stopped cleanly at any point.
- **Smart re-evaluation:** Editing a folder's description marks old classifier verdicts stale automatically; **Unsorted** gives ambiguous links a safe fallback. Manual tags are never overwritten.

### Manual import without the userscript

Click **Import JSON** in the left rail and paste a raw `Bookmarks`, `TweetDetail`, or `tweet_results.result` GraphQL response copied from browser DevTools — everything is parsed and stored offline.

---

## Command line (`xdl`)

The `xdl` binary shares the exact same core library and database path as the desktop app:

| Command / Flag | Description |
|---|---|
| `xdl import <PATH\|->` | Import a JSON payload, NDJSON stream, HAR archive, or directory (`-` reads stdin) |
| `xdl search <QUERY...>` | Full-text search across the library with `[match]` highlights |
| `xdl show <ID>` | Print a post, quoted tweet, card metadata, and media summary |
| `xdl stats` | Print bookmark, post, author, media, payload, and removed counts |
| `xdl bridge` | Run the loopback capture server in the foreground for debugging pairing/captures |
| `xdl paths` | Print the resolved SQLite library path |
| `--db <PATH>` / `XITTER_DL_DB` | Override the SQLite database path |
| `--limit <N>` / `--json` | Control search result count (default `20`) or emit JSON output |

---

## Data and privacy

All user data lives in one directory (override anytime via the `XITTER_DL_DB` environment variable):

| File / Folder | Purpose |
|---|---|
| `%APPDATA%\xitter-dl\library.sqlite` | Bookmarks, posts, raw JSON payloads, folders, FTS5 indexes, and blob index |
| `%APPDATA%\xitter-dl\media\<sha256>.<ext>` | Deduplicated thumbnail and avatar cache |
| `%APPDATA%\xitter-dl\bridge.json` | Persistent loopback pairing secret (local only) |
| `%APPDATA%\xitter-dl\settings.json` | Provider/model configuration (no API keys) |

X's raw `tweet_results.result` JSON subtrees are stored verbatim so parser improvements apply retroactively to past captures without re-fetching. Back up that folder to back up your entire archive.

### What xitter-dl will never do

- **No X API or OAuth.** Holds zero X credentials (`auth_token` or `ct0`).
- **No headless browsers or scraping services.** Never runs Playwright, Puppeteer, Selenium, proxies, or automated pagination/clicking.
- **No telemetry or cloud sync.** Nothing listens on any port when the desktop app is closed, and `127.0.0.1` loopback rejects non-loopback bindings. The single outbound HTTP client linked into Rust exists strictly for the optional user-configured classifier endpoint and never contacts X hosts.

---

## Troubleshooting

- **No capture pill on `x.com`:** Confirm Tampermonkey/Violentmonkey is installed and the script is enabled for `x.com`. Check DevTools console for `[xitter-dl] <version> loaded`.
- **Bookmarks aren't arriving.** Click the feather to check the connection and see whether bookmarks are waiting to sync. Open xitter-dl if the app is offline. The menu shows the last new bookmark confirmed by the app, or the number newly imported while browsing Bookmarks. Under **More options** you can copy a short diagnostic summary or unpair the browser.
- **Missing post or photos.** With the updated userscript enabled, open the saved post on X. If X marks that post as bookmarked, the script can recover it and retry missing previews. It leaves the original save time blank unless it observed the save. Scrolling through Bookmarks also fills in missing previews.
- **Classifier returns `401` or `429`:** Verify the API key for the currently selected provider in **Settings → Classification** (keys are scoped per provider), or lower **Requests per minute**.
- **Debug build shows `ERR_CONNECTION_REFUSED`:** Start the UI dev server (`pnpm --dir ui dev`) or build the standalone release binary (`cargo build --release -p xitter-dl-app --features custom-protocol`).

---

## License

MIT — see [`Cargo.toml`](Cargo.toml).
