//! Compiled-in userscript asset and gated loopback installer.
//!
//! Serving the `.user.js` directly from `127.0.0.1` lets Tampermonkey /
//! Violentmonkey update the script in one click without waiting hours for a
//! remote `@updateURL` poll.
//!
//! Safety properties:
//! - Only the static compiled-in source of `userscript/xitter-dl-capture.user.js`
//!   is ever served; zero user data, secrets, or local paths are included.
//! - The install route returns `404` by default until the user clicks Install /
//!   Update in the desktop app, which mints a short-lived 256-bit in-memory
//!   token that is never persisted or handed to the webview.

use crate::error::Result;

/// The exact userscript compiled into the desktop binary.
pub const BUNDLED_SCRIPT: &str =
    include_str!("../../../../userscript/xitter-dl-capture.user.js");

/// Canonical filename so Tampermonkey recognises `.user.js` navigation.
pub const SCRIPT_FILENAME: &str = "xitter-dl-capture.user.js";

/// How long an issued one-click install/update URL remains valid.
pub const INSTALL_TOKEN_TTL_SECS: i64 = 120;

const TOKEN_BYTES: usize = 32;

/// Extract `@version` from the compiled-in userscript metadata block.
pub fn bundled_script_version() -> &'static str {
    let mut in_meta = false;
    for line in BUNDLED_SCRIPT.lines() {
        let trimmed = line.trim();
        if trimmed == "// ==UserScript==" {
            in_meta = true;
            continue;
        }
        if trimmed == "// ==/UserScript==" {
            break;
        }
        if !in_meta {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("//") {
            let rest = rest.trim_start();
            if let Some(after) = rest.strip_prefix("@version") {
                if after.starts_with(char::is_whitespace) {
                    return after.trim();
                }
            }
        }
    }
    ""
}

/// Returns `true` iff `installed` is a valid numeric dotted version strictly
/// smaller than `bundled`. Invalid or unparseable inputs return `false`.
pub fn version_is_older(installed: &str, bundled: &str) -> bool {
    let Some(a) = parse_version(installed) else {
        return false;
    };
    let Some(b) = parse_version(bundled) else {
        return false;
    };
    let len = a.len().max(b.len());
    for i in 0..len {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x < y {
            return true;
        }
        if x > y {
            return false;
        }
    }
    false
}

fn parse_version(raw: &str) -> Option<Vec<u64>> {
    let s = raw.trim().strip_prefix(['v', 'V']).unwrap_or(raw.trim());
    if s.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    for part in s.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        out.push(part.parse::<u64>().ok()?);
    }
    Some(out)
}

#[derive(Debug, Clone)]
struct InstallToken {
    value: String,
    issued_at: i64,
    fetched: bool,
}

/// In-memory gate controlling `/install/<token>` and `/install/<token>/xitter-dl-capture.user.js`.
///
/// Deliberately non-serializable so install tokens never hit disk.
#[derive(Debug, Default)]
pub struct ScriptInstallGate {
    active: Option<InstallToken>,
}

impl ScriptInstallGate {
    pub fn new() -> Self {
        Self { active: None }
    }

    /// Mint a fresh 256-bit token, replacing any previous one.
    pub fn issue(&mut self, now: i64) -> Result<String> {
        let value = super::pairing::random_hex(TOKEN_BYTES)?;
        self.active = Some(InstallToken {
            value: value.clone(),
            issued_at: now,
            fetched: false,
        });
        Ok(value)
    }

    /// Constant-time check that `presented` matches a live, unexpired token.
    pub fn verify(&self, presented: &str, now: i64) -> bool {
        self.status(presented, now).is_some()
    }

    /// Return `Some(fetched)` when `presented` is a live, unexpired token.
    pub fn status(&self, presented: &str, now: i64) -> Option<bool> {
        let token = self.active.as_ref()?;
        if now - token.issued_at >= INSTALL_TOKEN_TTL_SECS {
            return None;
        }
        if super::pairing::constant_time_eq(token.value.as_bytes(), presented.as_bytes()) {
            Some(token.fetched)
        } else {
            None
        }
    }

    /// Verify `presented` and mark its `.user.js` payload as having been requested.
    pub fn mark_fetched(&mut self, presented: &str, now: i64) -> bool {
        let Some(token) = self.active.as_mut() else {
            return false;
        };
        if now - token.issued_at >= INSTALL_TOKEN_TTL_SECS {
            return false;
        }
        if !super::pairing::constant_time_eq(token.value.as_bytes(), presented.as_bytes()) {
            return false;
        }
        token.fetched = true;
        true
    }
}

/// Self-contained local HTML landing page opened for one-click Tampermonkey
/// install/updates so the browser never sits on an empty `.user.js` tab.
pub fn render_install_page(token: &str, version: &str) -> String {
    let token_esc = escape_html(token);
    let ver_esc = escape_html(version);
    format!(
        r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>xitter-dl userscript updater (v{ver_esc})</title>
  <style>
    :root {{ color-scheme: dark; }}
    body {{
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      background: #000; color: #e7e9ea;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }}
    .card {{
      width: min(460px, 100%); background: #16181c; border: 1px solid #2f3336;
      border-radius: 16px; padding: 24px; display: flex; flex-direction: column; gap: 14px;
    }}
    .brand {{ display: flex; align-items: center; gap: 10px; }}
    .mark {{
      width: 30px; height: 30px; border-radius: 8px; background: #1d9bf0; color: #fff;
      display: grid; place-items: center; font-weight: 800; font-size: 13px;
    }}
    h1 {{ margin: 0; font-size: 18px; font-weight: 800; }}
    .status {{
      display: flex; align-items: center; gap: 10px; padding: 12px 14px;
      border-radius: 12px; background: #0d0f12; border: 1px solid #2f3336;
      font-size: 14px; line-height: 1.4;
    }}
    .dot {{ width: 9px; height: 9px; border-radius: 50%; flex: none; background: #ffd400; }}
    .dot.ok {{ background: #00ba7c; }}
    .dot.sent {{ background: #1d9bf0; }}
    .actions {{ display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px; }}
    .btn {{
      display: inline-flex; align-items: center; justify-content: center;
      border-radius: 9999px; padding: 9px 16px; font-size: 13px; font-weight: 700;
      text-decoration: none; cursor: pointer; border: 1px solid #2f3336;
      background: transparent; color: #e7e9ea;
    }}
    .btn:hover {{ background: rgba(255,255,255,0.06); }}
    .btn.primary {{ background: #1d9bf0; border-color: #1d9bf0; color: #fff; }}
    .btn.primary:hover {{ background: #1a8cd8; }}
    .hint {{ margin: 0; font-size: 12px; color: #71767b; line-height: 1.45; }}
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="mark">xdl</div>
      <h1>Userscript Updater &middot; v{ver_esc}</h1>
    </div>
    <div class="status">
      <span id="dot" class="dot"></span>
      <span id="msg">Opening Tampermonkey prompt for v{ver_esc}&hellip;</span>
    </div>
    <div class="actions">
      <a id="install-link" class="btn primary" href="/install/{token_esc}/{filename}" target="_blank" rel="noopener">
        Install / Update v{ver_esc}
      </a>
      <a class="btn" href="https://x.com/i/bookmarks">Open x.com Bookmarks</a>
      <button id="close-btn" class="btn" type="button">Close tab</button>
    </div>
    <p class="hint">
      Click <strong>Update</strong> in Tampermonkey&rsquo;s prompt, then reload any open <code>x.com</code> tab.
      The desktop app will focus automatically once the new script checks in.
    </p>
  </main>
  <script>
    (function () {{
      const scriptUrl = '/install/{token_esc}/{filename}';
      const statusUrl = '/install/{token_esc}/status';
      const dot = document.getElementById('dot');
      const msg = document.getElementById('msg');
      const closeBtn = document.getElementById('close-btn');
      let opened = false;
      closeBtn.addEventListener('click', function () {{ window.close(); }});

      // Open the .user.js target on load so Tampermonkey intercepts without leaving this tab blank.
      setTimeout(function () {{
        if (!opened) {{
          opened = true;
          try {{
            const w = window.open(scriptUrl, '_blank', 'noopener');
            if (!w) {{
              msg.textContent = 'Click "Install / Update v{ver_esc}" below to open Tampermonkey.';
            }}
          }} catch (_) {{}}
        }}
      }}, 150);

      async function poll() {{
        try {{
          const r = await fetch(statusUrl, {{ cache: 'no-store' }});
          if (!r.ok) {{
            msg.textContent = 'Install link expired — click Update again inside xitter-dl.';
            return;
          }}
          const s = await r.json();
          if (s.upToDate) {{
            dot.className = 'dot ok';
            msg.textContent = '\u2713 Updated & connected (v' + (s.activeVersion || s.targetVersion) + ') \u2014 you can close this tab.';
            return;
          }}
          if (s.scriptFetched) {{
            dot.className = 'dot sent';
            msg.textContent = '\u2713 Delivered to Tampermonkey \u2014 click Update in Tampermonkey, then reload your x.com tab to activate v' + s.targetVersion + '.';
          }} else {{
            msg.textContent = 'Waiting for Tampermonkey \u2014 click Install / Update v' + s.targetVersion + ' below if no prompt appeared.';
          }}
        }} catch (_) {{}}
        setTimeout(poll, 1200);
      }}
      poll();
    }})();
  </script>
</body>
</html>"##,
        filename = SCRIPT_FILENAME
    )
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_script_header_and_cfg_version_match() {
        let ver = bundled_script_version();
        assert!(!ver.is_empty(), "expected non-empty @version in bundled script");
        assert!(parse_version(ver).is_some(), "@version must be numeric dotted semver: {ver}");
        assert!(BUNDLED_SCRIPT.starts_with("// ==UserScript=="));
        assert!(
            BUNDLED_SCRIPT.contains(&format!("scriptVersion: '{ver}'")),
            "CFG.scriptVersion must match @version {ver}"
        );
        assert!(!BUNDLED_SCRIPT.contains("AppData"));
        assert!(!BUNDLED_SCRIPT.contains(r"C:\Users"));
    }

    #[test]
    fn version_is_older_handles_semver_and_invalid_inputs() {
        assert!(version_is_older("0.4.5", "0.4.6"));
        assert!(version_is_older("0.4", "0.4.1"));
        assert!(version_is_older("v0.4.5", "0.5.0"));
        assert!(version_is_older("0.9.9", "0.10.0"));

        assert!(!version_is_older("0.4.6", "0.4.6"));
        assert!(!version_is_older("0.4.7", "0.4.6"));
        assert!(!version_is_older("0.4.6.0", "0.4.6"));
        assert!(!version_is_older("", "0.4.6"));
        assert!(!version_is_older("0.4.5-beta", "0.4.6"));
        assert!(!version_is_older("0.4.5", "unknown"));
    }

    #[test]
    fn install_gate_is_closed_by_default_expires_and_rotates() {
        let mut gate = ScriptInstallGate::new();
        assert!(!gate.verify("anything", 1000));

        let first = gate.issue(1000).unwrap();
        assert_eq!(first.len(), TOKEN_BYTES * 2);
        assert!(gate.verify(&first, 1000));
        assert!(gate.verify(&first, 1000 + INSTALL_TOKEN_TTL_SECS - 1));
        assert!(!gate.verify(&first, 1000 + INSTALL_TOKEN_TTL_SECS));

        // Issuing a new token invalidates the previous one.
        let second = gate.issue(1010).unwrap();
        assert_ne!(first, second);
        assert!(!gate.verify(&first, 1010));
        assert!(gate.verify(&second, 1010));
        assert_eq!(gate.status(&second, 1010), Some(false));
        assert!(gate.mark_fetched(&second, 1011));
        assert_eq!(gate.status(&second, 1012), Some(true));
    }
}
