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
}

/// In-memory gate controlling `/install/<token>/xitter-dl-capture.user.js`.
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
        });
        Ok(value)
    }

    /// Constant-time check that `presented` matches a live, unexpired token.
    pub fn verify(&self, presented: &str, now: i64) -> bool {
        let Some(token) = &self.active else {
            return false;
        };
        if now - token.issued_at >= INSTALL_TOKEN_TTL_SECS {
            return false;
        }
        super::pairing::constant_time_eq(token.value.as_bytes(), presented.as_bytes())
    }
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
    }
}
