# xitter-dl

Keep a searchable copy of your X (Twitter) bookmarks on Windows. Save posts as you browse, sort them into folders, and read them offline. Removing a bookmark here leaves it on X.

![A sample xitter-dl library with an illustrated train post filed under both Illustration and Travel](docs/images/bookmarks.png)

## Install on Windows

You'll need Windows 10 or later, Git, Rust with the MSVC toolchain, Visual Studio C++ Build Tools, WebView2, Node.js 20+, and pnpm. Build the app from source in PowerShell.

```powershell
git clone https://github.com/fuselayer/xitter-dl.git
cd xitter-dl
pnpm --dir ui install --frozen-lockfile
pnpm --dir ui build
cargo build --locked --release -p xitter-dl-app --features custom-protocol
.\scripts\install-windows.ps1
```

Launch **xitter-dl** from the Start menu. To update, close the app, run `git pull --ff-only`, then repeat the commands starting with `pnpm`. If you see **Update available**, expand it, choose **Update userscript**, and reload X.

## Connect your browser

1. Install Tampermonkey or Violentmonkey in Firefox or Chrome.
2. In xitter-dl, expand **Connect browser** and choose **Install userscript**. Confirm the installation in your browser and reload any open X tabs.
3. On X, open the [feather menu](docs/images/feather.gif) in the lower right. Choose **Connect to xitter-dl**, then click **Approve** in the desktop app.
4. Bookmark a post as usual. To import older saves, scroll through [Bookmarks](https://x.com/i/bookmarks). Open a saved article on X to capture its full text.

Click the feather to check the last confirmed save or see what's waiting to sync. To clear a backlog, open xitter-dl and an X tab. Revisit a bookmarked post on X to retry missing previews.

Already have a captured response? Choose **Import JSON** in the desktop app and paste it there.

## Find and organize posts

| Action | How |
| --- | --- |
| Search | Press `/` and type a few words. Use `"night train"` for an exact phrase. Press `Esc` to clear. |
| Search outside a folder | Choose **Search all**. |
| File a post | Drag its avatar onto a folder or tab. **Folders** opens as you drag. Hold `Shift` to move it out of the current folder. |
| Choose several folders | `Ctrl`-click the post or click its folder icon. |
| Copy a link | Click the chain icon at the top right of the post. The arrow beside it opens X. |
| Remove a local bookmark | Click the blue ribbon and confirm. The app keeps the link so later imports skip it. |

Reading a post here leaves its view count unchanged. A later capture from X can refresh the count.

## Storage and privacy

The [userscript](userscript/xitter-dl-capture.user.js) reads responses X already sends to your browser and passes them to the desktop app over `127.0.0.1`. It also fetches small images and video previews from X's CDN. Full videos stay on X.

To **back up your library**, close the app and copy `library.sqlite` and the `media` folder from `%APPDATA%\xitter-dl`. Keep `bridge.json` private. It contains the browser pairing secret.

**AI filing is optional.** Each run sends post and quote text, folder names and descriptions, and optionally images to your chosen provider. Configure it in **Settings → Classification**. Windows Credential Manager stores the API key.

## Command line

The optional `xdl` CLI shares the desktop library. Use `--db` to try the included sample in a separate database.

```powershell
cargo build --locked --release -p xitter-dl-cli
.\target\release\xdl.exe --db .\target\demo.sqlite import .\fixtures\bookmarks-page.json
.\target\release\xdl.exe --db .\target\demo.sqlite search bookmarked
.\target\release\xdl.exe --help
```

Licensed under [MIT](Cargo.toml#L11).
