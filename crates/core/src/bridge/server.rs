//! The loopback receiver.
//!
//! ## Threat model, stated plainly
//!
//! Chromium's Local Network Access restriction exists because pages attacking
//! localhost services is a real threat class. Page-context `fetch` to loopback
//! is already blocked by x.com's own CSP and by LNA, and the userscript reaches
//! us through `GM_xmlhttpRequest` in the *extension* context instead. So this
//! endpoint is built as though a hostile local caller will eventually reach it:
//!
//! - **Loopback bind only.** `127.0.0.1`, never `0.0.0.0`.
//! - **Nothing listens unless the app is open.** The socket is a child of the
//!   app's lifetime, not a service that survives it.
//! - **The bearer secret is the only authentication.** No origin check, no
//!   cookie, nothing ambient. An unauthenticated request gets a rejection and
//!   nothing else.
//! - **No CORS headers, deliberately.** Requests arrive from an extension
//!   context where CORS does not apply. Pinning an origin would be defending
//!   against a mechanism that is not in play while implying that it is.
//! - **Bounded work.** Body cap, head cap, read and write timeouts, and serial
//!   handling, so a hostile client cannot pin arbitrary memory or thread count.
//!
//! ## The one unauthenticated endpoint
//!
//! `/v1/hello` exists so the script can find the app after the port moves —
//! see [`BridgeOptions`]. It is a **pure echo**: the caller sends a random
//! `probe` value and the app sends it back with its name. The app therefore
//! discloses nothing the caller did not already supply, which is what makes it
//! safe to leave unauthenticated. In particular it reveals no version, no
//! library path, no counts and no secret.
//!
//! Without it, the script would have to send its install secret to every port
//! in the fallback range to find the app — handing the secret to whichever
//! unrelated process happens to be squatting on the wrong port. Echoing is
//! strictly better than that.

use std::io::{BufReader, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;

use crate::error::{Error, Result};
use crate::import::ImportSummary;

use super::http::{self, ReadError, Request};
use super::pairing::{Pairing, PollOutcome, CODE_TTL_SECS};
use super::script::{self, ScriptInstallGate};

/// Default port. High, unregistered, and memorable enough to recognise.
pub const DEFAULT_PORT: u16 = 8737;

/// How many ports to try after the preferred one before giving up.
pub const PORT_FALLBACK: u16 = 20;

/// How long an idle connection may take to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a response write may block.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the accept loop sleeps between polls while shutting down.
const POLL_INTERVAL: Duration = Duration::from_millis(40);

/// Cap on problem strings echoed back, so one bad import cannot produce a
/// megabyte response.
const MAX_REPORTED_PROBLEMS: usize = 20;

/// What the app does with a batch of captured NDJSON.
///
/// A closure rather than a database handle, so this module stays ignorant of
/// storage and can be tested against an in-memory library.
pub type Ingest = Arc<dyn Fn(&str, i64) -> Result<ImportSummary> + Send + Sync>;

/// Called on the server thread when something worth showing the user happens.
pub type Notify = Arc<dyn Fn(BridgeEvent) + Send + Sync>;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureReport {
    pub seen: usize,
    pub new: usize,
    pub updated: usize,
    pub bookmarks_saved: usize,
    pub bookmarks_imported: usize,
    /// Thumbnails stored from this batch.
    pub media: usize,
    /// The userscript version that sent this batch, from its `X-Xdl-Version`
    /// header. This is the only way the window can say which script is actually
    /// connected — the pairing label is whatever version paired, possibly weeks
    /// ago.
    pub script_version: Option<String>,
    /// Posts this batch changed, so the window can re-read those rows rather
    /// than reload the whole list. Capped: a truncated list would silently miss
    /// rows, so past the cap the window falls back to a full refresh.
    pub changed: Vec<String>,
    pub problems: Vec<String>,
}

/// Ids are only a shortcut for the window. Past this many in one batch the
/// saving is gone anyway, and the caller should reload.
pub const MAX_CHANGED_IDS: usize = 400;

impl CaptureReport {
    fn from_summary(s: ImportSummary, script_version: Option<String>) -> Self {
        let total = s.problems.len();
        let mut problems: Vec<String> = s.problems.into_iter().take(MAX_REPORTED_PROBLEMS).collect();
        if total > MAX_REPORTED_PROBLEMS {
            problems.push(format!("...and {} more", total - MAX_REPORTED_PROBLEMS));
        }
        let mut changed = s.stats.touched;
        changed.sort();
        changed.dedup();
        if changed.len() > MAX_CHANGED_IDS {
            changed.clear();
        }
        Self {
            seen: s.stats.seen,
            new: s.stats.new,
            updated: s.stats.updated,
            bookmarks_saved: s.stats.bookmarks_saved,
            bookmarks_imported: s.stats.bookmarks_imported,
            media: s.stats.media,
            script_version,
            changed,
            problems,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeEvent {
    /// A script exchanged a pairing code successfully.
    Paired { label: Option<String>, at: i64 },
    /// An already-paired script checked `/v1/status`. Keeps presence & version live.
    #[serde(rename_all = "camelCase")]
    Seen { script_version: Option<String>, at: i64 },
    /// A newly installed or updated userscript reported its version via `/install/<token>/ack`.
    #[serde(rename_all = "camelCase")]
    ScriptInstalled { script_version: String, at: i64 },
    /// A browser requested one-click approval inside the window.
    #[serde(rename_all = "camelCase")]
    PairRequested { id: String, label: Option<String>, at: i64 },
    /// A batch was ingested.
    Captured(CaptureReport),
    /// A request was refused. Surfaced because a wrong secret is something the
    /// user needs to be told about, not silently dropped.
    Rejected { reason: String, at: i64 },
}

#[derive(Debug, Clone)]
pub struct BridgeOptions {
    pub preferred_port: u16,
    pub fallback: u16,
}

impl Default for BridgeOptions {
    fn default() -> Self {
        Self { preferred_port: DEFAULT_PORT, fallback: PORT_FALLBACK }
    }
}

/// A running receiver. Dropping it without [`Bridge::stop`] leaves the thread
/// alive until the process exits, which is what the app wants; tests call
/// `stop()`.
pub struct Bridge {
    port: u16,
    stop: Arc<AtomicBool>,
    install_gate: Arc<Mutex<ScriptInstallGate>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Bridge {
    /// Bind and start serving.
    ///
    /// Tries `preferred_port`, then the next `fallback` ports. The chosen port
    /// is reported in every response so a script that guessed wrong can correct
    /// itself on the next exchange rather than the user re-pairing.
    pub fn start(
        pairing: Arc<Mutex<Pairing>>,
        ingest: Ingest,
        notify: Notify,
        opts: BridgeOptions,
    ) -> Result<Self> {
        let (listener, port) = bind_with_fallback(opts.preferred_port, opts.fallback)?;
        listener.set_nonblocking(true).map_err(|e| Error::io("<listener>", e))?;

        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let install_gate = Arc::new(Mutex::new(ScriptInstallGate::new()));
        let thread_gate = Arc::clone(&install_gate);

/// Cap concurrent worker threads on the loopback listener so a flood of
/// speculative browser sockets cannot exhaust threads.
const MAX_CONCURRENT_CONNS: usize = 32;

struct ConnGuard(Arc<AtomicUsize>);
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

        let ctx = Arc::new(Ctx { port, pairing, install_gate: thread_gate, ingest, notify });
        let active_conns = Arc::new(AtomicUsize::new(0));

        let thread = std::thread::Builder::new()
            .name("xdl-bridge".into())
            .spawn(move || {
                // Handle each accepted socket on a bounded worker thread so
                // idle speculative browser preconnects cannot stall Tampermonkey
                // `/install/...` or `/v1/status` fetches behind head-of-line waits.
                while !thread_stop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            if active_conns.load(Ordering::Relaxed) >= MAX_CONCURRENT_CONNS {
                                let _ = serve_one(stream, &ctx);
                                continue;
                            }
                            active_conns.fetch_add(1, Ordering::Relaxed);
                            let ctx = Arc::clone(&ctx);
                            let counter = Arc::clone(&active_conns);
                            if std::thread::Builder::new()
                                .name("xdl-bridge-conn".into())
                                .spawn(move || {
                                    let _guard = ConnGuard(counter);
                                    if let Err(e) = serve_one(stream, &ctx) {
                                        let _ = e;
                                    }
                                })
                                .is_err()
                            {
                                active_conns.fetch_sub(1, Ordering::Relaxed);
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(POLL_INTERVAL);
                        }
                        Err(_) => std::thread::sleep(POLL_INTERVAL),
                    }
                }
            })
            .map_err(|e| Error::io("<bridge thread>", e))?;

        Ok(Self { port, stop, install_gate, thread: Some(thread) })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Mint a short-lived loopback URL that serves the compiled-in userscript
    /// so Tampermonkey can install or update it in one click.
    pub fn issue_script_install_url(&self) -> Result<String> {
        let token = {
            let mut gate = self
                .install_gate
                .lock()
                .map_err(|_| Error::invalid("install gate lock poisoned"))?;
            gate.issue(crate::now())?
        };
        Ok(format!(
            "http://127.0.0.1:{}/install/{token}/{}",
            self.port,
            script::SCRIPT_FILENAME
        ))
    }

    /// Mint a short-lived loopback landing-page URL (`/install/<token>`) that
    /// opens the Tampermonkey install prompt and displays live update progress.
    pub fn issue_script_install_page_url(&self) -> Result<String> {
        let token = {
            let mut gate = self
                .install_gate
                .lock()
                .map_err(|_| Error::invalid("install gate lock poisoned"))?;
            gate.issue(crate::now())?
        };
        Ok(format!("http://127.0.0.1:{}/install/{token}", self.port))
    }

    /// Stop serving and wait for the thread to finish.
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Bind `preferred`, or the next free port within `fallback`.
fn bind_with_fallback(preferred: u16, fallback: u16) -> Result<(TcpListener, u16)> {
    let mut last: Option<std::io::Error> = None;
    for offset in 0..=fallback {
        let Some(port) = preferred.checked_add(offset) else { break };
        let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        match TcpListener::bind(addr) {
            // Report the port the OS actually bound, not the one we asked for:
            // tests pass 0 to get an arbitrary free port, and the app
            // advertises this value to the script.
            Ok(l) => {
                let bound = l.local_addr().map(|a| a.port()).unwrap_or(port);
                return Ok((l, bound));
            }
            Err(e) => last = Some(e),
        }
    }
    Err(Error::invalid(format!(
        "could not bind any port in {}..={} on loopback: {}",
        preferred,
        preferred.saturating_add(fallback),
        last.map(|e| e.to_string()).unwrap_or_else(|| "unknown".into())
    )))
}

struct Ctx {
    port: u16,
    pairing: Arc<Mutex<Pairing>>,
    install_gate: Arc<Mutex<ScriptInstallGate>>,
    ingest: Ingest,
    notify: Notify,
}

enum Response {
    Json(u16, serde_json::Value),
    Html(u16, String),
    Script {
        status: u16,
        body: &'static [u8],
        head_only: bool,
    },
}

fn serve_one(stream: TcpStream, ctx: &Ctx) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));

    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);

    let req = match http::read_request_with(&mut reader, &mut |headers| {
        // Answer `Expect: 100-continue` before blocking on the body. .NET sends
        // this by default for POSTs and will otherwise sit out its own timeout
        // waiting for permission we never give.
        let wants_continue = headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("expect") && v.eq_ignore_ascii_case("100-continue")
        });
        if wants_continue {
            writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
            writer.flush()?;
        }
        Ok(())
    }) {
        Ok(Some(req)) => req,
        // Connected and said nothing. Port probes do this constantly.
        Ok(None) => return Ok(()),
        Err(ReadError::TooLarge(m)) => {
            return http::write_json(&mut writer, 413, &err_json(&m));
        }
        Err(ReadError::UnsupportedFraming(m)) | Err(ReadError::Malformed(m)) => {
            return http::write_json(&mut writer, 400, &err_json(&m));
        }
        Err(ReadError::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock
            || e.kind() == std::io::ErrorKind::TimedOut =>
        {
            return http::write_json(&mut writer, 408, &err_json("timed out reading request"));
        }
        Err(_) => return Ok(()),
    };

    match route(&req, ctx) {
        Ok(Response::Json(status, body)) => http::write_json(&mut writer, status, &body),
        Ok(Response::Html(status, html)) => {
            http::write_response(&mut writer, status, "text/html; charset=utf-8", html.as_bytes())
        }
        Ok(Response::Script { status, body, head_only }) => {
            if head_only {
                http::write_head(&mut writer, status, "text/javascript; charset=utf-8", body.len())
            } else {
                http::write_response(&mut writer, status, "text/javascript; charset=utf-8", body)
            }
        }
        Err((status, message)) => {
            if status == 401 {
                (ctx.notify)(BridgeEvent::Rejected {
                    reason: message.clone(),
                    at: crate::now(),
                });
            }
            http::write_json(&mut writer, status, &err_json(&message))
        }
    }
}

fn err_json(message: &str) -> serde_json::Value {
    serde_json::json!({ "ok": false, "error": message })
}

/// Route one request. `Err((status, message))` is a refusal with a reason.
fn route(req: &Request, ctx: &Ctx) -> std::result::Result<Response, (u16, String)> {
    match (req.method.as_str(), req.path()) {
        // ---- unauthenticated, and deliberately says nothing ----
        ("GET", "/v1/hello") => Ok(Response::Json(
            200,
            serde_json::json!({
                "app": "xitter-dl",
                "v": 1,
                "probe": probe_value(req.query()),
            }),
        )),

        // ---- exchange a code for the persistent secret ----
        ("POST", "/v1/pair") => {
            let body: serde_json::Value = serde_json::from_str(req.text().unwrap_or(""))
                .map_err(|_| (400u16, "expected a JSON body".to_string()))?;

            let code = body
                .get("code")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400u16, "missing \"code\"".to_string()))?;

            let label = body
                .get("label")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().take(120).collect::<String>());

            let now = crate::now();
            let secret = {
                let mut p = ctx.pairing.lock().map_err(|_| (500u16, "state poisoned".into()))?;
                p.redeem(code, label.clone(), now).map_err(|e| (401u16, e.to_string()))?
            };

            (ctx.notify)(BridgeEvent::Paired { label, at: now });

            Ok(Response::Json(
                200,
                serde_json::json!({ "ok": true, "v": 1, "secret": secret, "port": ctx.port }),
            ))
        }

        // ---- one-click browser pairing request / poll ----
        ("POST", "/v1/pair/request") => {
            let body: serde_json::Value = req
                .text()
                .and_then(|t| if t.trim().is_empty() { None } else { serde_json::from_str(t).ok() })
                .unwrap_or_else(|| serde_json::json!({}));
            let label = body
                .get("label")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().take(120).collect::<String>());
            let now = crate::now();
            let view = {
                let mut p = ctx.pairing.lock().map_err(|_| (500u16, "state poisoned".into()))?;
                p.request_pair(label, now).map_err(|e| (500u16, e.to_string()))?
            };
            (ctx.notify)(BridgeEvent::PairRequested {
                id: view.id.clone(),
                label: view.label.clone(),
                at: now,
            });
            Ok(Response::Json(
                200,
                serde_json::json!({
                    "ok": true,
                    "v": 1,
                    "requestId": view.id,
                    "expiresIn": CODE_TTL_SECS,
                }),
            ))
        }

        ("POST", "/v1/pair/poll") => {
            let body: serde_json::Value = serde_json::from_str(req.text().unwrap_or(""))
                .map_err(|_| (400u16, "expected a JSON body".to_string()))?;
            let request_id = body
                .get("requestId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| (400u16, "missing \"requestId\"".to_string()))?;

            let now = crate::now();
            let (outcome, label) = {
                let mut p = ctx.pairing.lock().map_err(|_| (500u16, "state poisoned".into()))?;
                let label = p.paired_label.clone();
                (p.poll_request(request_id, now), label)
            };
            match outcome {
                PollOutcome::Pending => Ok(Response::Json(
                    200,
                    serde_json::json!({ "ok": true, "v": 1, "status": "pending" }),
                )),
                PollOutcome::Approved(secret) => {
                    (ctx.notify)(BridgeEvent::Paired { label, at: now });
                    Ok(Response::Json(
                        200,
                        serde_json::json!({
                            "ok": true,
                            "v": 1,
                            "status": "approved",
                            "secret": secret,
                            "port": ctx.port,
                        }),
                    ))
                }
                PollOutcome::Denied => Ok(Response::Json(
                    200,
                    serde_json::json!({ "ok": true, "v": 1, "status": "denied" }),
                )),
                PollOutcome::NotFound => Err((404, "unknown or expired pairing request".into())),
            }
        }

        // ---- authenticated: is this secret still good? ----
        ("GET", "/v1/status") => {
            authenticate(req, ctx)?;
            let paired = ctx
                .pairing
                .lock()
                .map(|p| p.is_paired())
                .unwrap_or(false);
            let script_version = req.header("x-xdl-version").map(str::to_owned);
            (ctx.notify)(BridgeEvent::Seen {
                script_version,
                at: crate::now(),
            });
            Ok(Response::Json(
                200,
                serde_json::json!({
                    "ok": true,
                    "v": 1,
                    "paired": paired,
                    "port": ctx.port,
                    "bundledScriptVersion": script::bundled_script_version(),
                }),
            ))
        }

        // ---- authenticated: the actual capture handoff ----
        ("POST", "/v1/capture") => {
            authenticate(req, ctx)?;

            let body = req
                .text()
                .ok_or_else(|| (400u16, "body is not valid UTF-8".to_string()))?;
            if body.trim().is_empty() {
                return Err((400, "empty body".into()));
            }

            let now = crate::now();
            let summary = (ctx.ingest)(body, now).map_err(|e| (400u16, e.to_string()))?;
            let report = CaptureReport::from_summary(
                summary,
                req.header("x-xdl-version").map(str::to_owned),
            );
            (ctx.notify)(BridgeEvent::Captured(report.clone()));

            let mut value = serde_json::to_value(&report).unwrap_or_else(|_| serde_json::json!({}));
            value["ok"] = serde_json::json!(true);
            value["port"] = serde_json::json!(ctx.port);
            value["bundledScriptVersion"] = serde_json::json!(script::bundled_script_version());
            Ok(Response::Json(200, value))
        }

        // ---- gated loopback userscript installer ----
        (method, path) if path.starts_with("/install/") => {
            let rest = path.strip_prefix("/install/").unwrap_or("");
            if let Some((token, tail)) = rest.split_once('/') {
                if token.is_empty() {
                    return Err((404, "no such endpoint".into()));
                }
                if tail == script::SCRIPT_FILENAME {
                    let now = crate::now();
                    let valid = {
                        let mut gate = ctx
                            .install_gate
                            .lock()
                            .map_err(|_| (500u16, "state poisoned".to_string()))?;
                        if method == "GET" {
                            gate.mark_fetched(token, now)
                        } else {
                            gate.verify(token, now)
                        }
                    };
                    if !valid {
                        return Err((404, "no such endpoint".into()));
                    }
                    return match method {
                        "GET" => Ok(Response::Script {
                            status: 200,
                            body: script::BUNDLED_SCRIPT.as_bytes(),
                            head_only: false,
                        }),
                        "HEAD" => Ok(Response::Script {
                            status: 200,
                            body: script::BUNDLED_SCRIPT.as_bytes(),
                            head_only: true,
                        }),
                        _ => Err((405, format!("{method} is not allowed here"))),
                    };
                }
                if tail == "probe" {
                    if method != "GET" {
                        return Err((405, format!("{method} is not allowed here")));
                    }
                    let valid = {
                        let gate = ctx
                            .install_gate
                            .lock()
                            .map_err(|_| (500u16, "state poisoned".to_string()))?;
                        gate.verify(token, crate::now())
                    };
                    if !valid {
                        return Err((404, "no such endpoint".into()));
                    }
                    return Ok(Response::Html(200, script::render_probe_page().to_owned()));
                }
                if tail == "ack" {
                    if method != "POST" {
                        return Err((405, format!("{method} is not allowed here")));
                    }
                    let body: serde_json::Value = serde_json::from_str(req.text().unwrap_or(""))
                        .map_err(|_| (400u16, "expected a JSON object".to_string()))?;
                    let version = body
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|v| script::is_valid_version(v))
                        .ok_or_else(|| (400u16, "missing or invalid \"version\"".to_string()))?;
                    let now = crate::now();
                    let valid = {
                        let mut gate = ctx
                            .install_gate
                            .lock()
                            .map_err(|_| (500u16, "state poisoned".to_string()))?;
                        gate.mark_acknowledged(token, version, now)
                    };
                    if !valid {
                        return Err((404, "no such endpoint".into()));
                    }
                    (ctx.notify)(BridgeEvent::ScriptInstalled {
                        script_version: version.to_owned(),
                        at: now,
                    });
                    return Ok(Response::Json(200, serde_json::json!({ "ok": true })));
                }
                if tail == "status" {
                    if method != "GET" {
                        return Err((405, format!("{method} is not allowed here")));
                    }
                    let token_status = {
                        let gate = ctx
                            .install_gate
                            .lock()
                            .map_err(|_| (500u16, "state poisoned".to_string()))?;
                        gate.status(token, crate::now())
                    };
                    let Some(token_status) = token_status else {
                        return Err((404, "no such endpoint".into()));
                    };
                    let paired_version = ctx
                        .pairing
                        .lock()
                        .ok()
                        .and_then(|p| p.effective_script_version().map(str::to_owned));
                    let active_version = match (paired_version, token_status.acknowledged_version.clone()) {
                        (Some(p), Some(a)) => {
                            if script::version_is_older(&p, &a) {
                                Some(a)
                            } else {
                                Some(p)
                            }
                        }
                        (Some(p), None) => Some(p),
                        (None, Some(a)) => Some(a),
                        (None, None) => None,
                    };
                    let target = script::bundled_script_version();
                    let up_to_date = active_version
                        .as_deref()
                        .is_some_and(|v| !target.is_empty() && !script::version_is_older(v, target));
                    return Ok(Response::Json(
                        200,
                        serde_json::json!({
                            "ok": true,
                            "scriptFetched": token_status.fetched,
                            "acknowledgedVersion": token_status.acknowledged_version,
                            "targetVersion": target,
                            "activeVersion": active_version,
                            "upToDate": up_to_date,
                        }),
                    ));
                }
                return Err((404, "no such endpoint".into()));
            }

            if rest.is_empty() {
                return Err((404, "no such endpoint".into()));
            }
            if method != "GET" {
                return Err((405, format!("{method} is not allowed here")));
            }
            let valid = {
                let gate = ctx
                    .install_gate
                    .lock()
                    .map_err(|_| (500u16, "state poisoned".to_string()))?;
                gate.verify(rest, crate::now())
            };
            if !valid {
                return Err((404, "no such endpoint".into()));
            }
            let auto_open = ctx.pairing.lock().map(|p| p.is_paired()).unwrap_or(false);
            Ok(Response::Html(
                200,
                script::render_install_page(rest, script::bundled_script_version(), auto_open),
            ))
        }

        // ---- known path, wrong method ----
        (_, "/v1/hello")
        | (_, "/v1/pair")
        | (_, "/v1/pair/request")
        | (_, "/v1/pair/poll")
        | (_, "/v1/status")
        | (_, "/v1/capture") => {
            Err((405, format!("{} is not allowed here", req.method)))
        }

        _ => Err((404, "no such endpoint".into())),
    }
}

/// The bearer secret is the only authentication. Anything else is refused
/// before the body is looked at.
fn authenticate(req: &Request, ctx: &Ctx) -> std::result::Result<(), (u16, String)> {
    let header = req
        .header("authorization")
        .ok_or_else(|| (401u16, "missing Authorization header".to_string()))?;

    let presented = header
        .strip_prefix("Bearer ")
        .or_else(|| header.strip_prefix("bearer "))
        .ok_or_else(|| (401u16, "Authorization must be a Bearer token".to_string()))?
        .trim();

    let pairing = ctx
        .pairing
        .lock()
        .map_err(|_| (500u16, "state poisoned".to_string()))?;

    if pairing.verify(presented) {
        Ok(())
    } else {
        Err((401, "unrecognised install secret".into()))
    }
}

/// Pull `probe` out of a query string without pulling in a URL parser.
///
/// Percent-decoding is applied because a script may send a value that needed
/// escaping; the cap keeps a hostile query from echoing something enormous.
fn probe_value(query: &str) -> String {
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("probe=") {
            return percent_decode(v).chars().take(128).collect();
        }
    }
    String::new()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// Start a bridge backed by an in-memory library, on an OS-chosen port.
    fn start_test_bridge() -> (Bridge, Arc<Mutex<Pairing>>, Arc<Mutex<Vec<BridgeEvent>>>) {
        start_test_bridge_with(|_, _| Ok(ImportSummary::default()))
    }

    fn start_test_bridge_with<F>(ingest: F) -> (Bridge, Arc<Mutex<Pairing>>, Arc<Mutex<Vec<BridgeEvent>>>)
    where
        F: Fn(&str, i64) -> Result<ImportSummary> + Send + Sync + 'static,
    {
        let pairing = Arc::new(Mutex::new(Pairing::generate().unwrap()));
        let events: Arc<Mutex<Vec<BridgeEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let notify: Notify = Arc::new(move |e| sink.lock().unwrap().push(e));

        // Port 0 lets the OS pick, so tests never collide with a running app.
        let bridge = Bridge::start(
            Arc::clone(&pairing),
            Arc::new(ingest),
            notify,
            BridgeOptions { preferred_port: 0, fallback: 0 },
        )
        .unwrap();
        (bridge, pairing, events)
    }

    /// Send a raw request and return (status, body).
    fn raw(port: u16, request: &str) -> (u16, String) {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        s.flush().unwrap();
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        let status = buf
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = buf.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default();
        (status, body)
    }

    fn get(port: u16, path: &str, auth: Option<&str>) -> (u16, String) {
        let auth = auth.map(|a| format!("Authorization: Bearer {a}\r\n")).unwrap_or_default();
        raw(port, &format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}\r\n"))
    }

    fn post(port: u16, path: &str, body: &str, auth: Option<&str>) -> (u16, String) {
        let auth = auth.map(|a| format!("Authorization: Bearer {a}\r\n")).unwrap_or_default();
        raw(
            port,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\n{auth}\r\n{body}",
                body.len()
            ),
        )
    }

    #[test]
    fn hello_echoes_the_probe_and_discloses_nothing() {
        let (mut b, _, _) = start_test_bridge();
        let (status, body) = get(b.port(), "/v1/hello?probe=abc123", None);
        assert_eq!(status, 200);
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["app"], "xitter-dl");
        assert_eq!(v["probe"], "abc123");

        // The app must not volunteer anything the caller did not send.
        let text = v.to_string();
        assert!(!text.contains("secret"), "hello leaked a secret: {text}");
        assert!(!text.contains("version"), "hello leaked a version: {text}");
        assert!(!text.contains("path"), "hello leaked a path: {text}");
        b.stop();
    }

    #[test]
    fn hello_works_without_a_probe_and_without_auth() {
        let (mut b, _, _) = start_test_bridge();
        let (status, body) = get(b.port(), "/v1/hello", None);
        assert_eq!(status, 200);
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["probe"], "");
        b.stop();
    }

    #[test]
    fn capture_without_a_secret_is_refused() {
        let (mut b, _, _) = start_test_bridge();
        let (status, body) = post(b.port(), "/v1/capture", "{}", None);
        assert_eq!(status, 401);
        assert!(body.contains("error"), "{body}");
        b.stop();
    }

    #[test]
    fn capture_with_the_wrong_secret_is_refused() {
        let (mut b, _, _) = start_test_bridge();
        let (status, _) = post(b.port(), "/v1/capture", "{}", Some(&"0".repeat(64)));
        assert_eq!(status, 401);
        b.stop();
    }

    #[test]
    fn a_refused_request_is_surfaced_to_the_user() {
        // Silently dropping a bad secret would leave the user staring at a
        // script that appears connected and captures nothing.
        let (mut b, _, events) = start_test_bridge();
        post(b.port(), "/v1/capture", "{}", Some("wrong"));
        let seen = events.lock().unwrap();
        assert!(matches!(seen.first(), Some(BridgeEvent::Rejected { .. })), "{seen:?}");
        b.stop();
    }

    #[test]
    fn pairing_exchanges_a_code_for_the_secret() {
        let (mut b, pairing, events) = start_test_bridge();
        let code = pairing.lock().unwrap().show_code(crate::now()).unwrap();

        let body = serde_json::json!({ "code": code, "label": "test script" }).to_string();
        let (status, resp) = post(b.port(), "/v1/pair", &body, None);
        assert_eq!(status, 200, "{resp}");

        let v: serde_json::Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(v["secret"].as_str().unwrap(), pairing.lock().unwrap().secret());
        assert_eq!(v["port"].as_u64().unwrap() as u16, b.port());
        assert!(matches!(events.lock().unwrap().first(), Some(BridgeEvent::Paired { .. })));
        b.stop();
    }

    #[test]
    fn pairing_with_a_wrong_code_is_refused() {
        let (mut b, pairing, _) = start_test_bridge();
        pairing.lock().unwrap().show_code(crate::now()).unwrap();
        let body = serde_json::json!({ "code": "WRONG234" }).to_string();
        let (status, _) = post(b.port(), "/v1/pair", &body, None);
        assert_eq!(status, 401);
        b.stop();
    }

    #[test]
    fn pairing_with_no_live_code_is_refused() {
        // The panel is closed, so nothing should be exchangeable.
        let (mut b, _, _) = start_test_bridge();
        let body = serde_json::json!({ "code": "ABCD2345" }).to_string();
        let (status, _) = post(b.port(), "/v1/pair", &body, None);
        assert_eq!(status, 401);
        b.stop();
    }

    #[test]
    fn route_paths_and_methods_are_enforced() {
        let (mut b, _, _) = start_test_bridge();
        let (s404, _) = get(b.port(), "/v1/nope", None);
        assert_eq!(s404, 404);
        let (s405, _) = get(b.port(), "/v1/capture", Some("x"));
        assert_eq!(s405, 405, "GET on a POST-only route must be 405");
        b.stop();
    }

    #[test]
    fn a_trailing_slash_still_routes() {
        let (mut b, _, _) = start_test_bridge();
        let (status, _) = get(b.port(), "/v1/hello/", None);
        assert_eq!(status, 200);
        b.stop();
    }

    #[test]
    fn an_oversize_body_is_rejected_with_413() {
        let (mut b, _, _) = start_test_bridge();
        let request = format!(
            "POST /v1/capture HTTP/1.1\r\nHost: x\r\nContent-Length: {}\r\n\r\n",
            http::MAX_BODY_BYTES + 1
        );
        let (status, _) = raw(b.port(), &request);
        assert_eq!(status, 413);
        b.stop();
    }

    #[test]
    fn a_request_declaring_its_length_both_ways_is_rejected_with_400() {
        // The smuggling shape. Chunked on its own is fine and is exercised by
        // the http unit tests; this is the genuinely ambiguous case.
        let (mut b, _, _) = start_test_bridge();
        let request = "POST /v1/capture HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\
                       Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
        let (status, _) = raw(b.port(), request);
        assert_eq!(status, 400);
        b.stop();
    }

    #[test]
    fn a_chunked_capture_is_accepted() {
        // Node's http.request sends chunked whenever Content-Length is omitted.
        // Refusing it produced a 400 the script had no way to explain.
        let seen_text = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&seen_text);
        let (mut b, pairing, _) = start_test_bridge_with(move |text, _now| {
            *sink.lock().unwrap() = text.to_string();
            Ok(ImportSummary::default())
        });
        let secret = pairing.lock().unwrap().secret().to_string();

        let body = "{\"v\":1,\"kind\":\"page\"}";
        let request = format!(
            "POST /v1/capture HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {secret}\r\n\
             Transfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
            body.len()
        );
        let (status, resp) = raw(b.port(), &request);

        assert_eq!(status, 200, "{resp}");
        assert_eq!(&*seen_text.lock().unwrap(), body);
        b.stop();
    }

    #[test]
    fn a_valid_capture_reaches_the_ingest_callback() {
        let seen_text = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&seen_text);
        let (mut b, pairing, events) = start_test_bridge_with(move |text, _now| {
            *sink.lock().unwrap() = text.to_string();
            Ok(ImportSummary::default())
        });

        let secret = pairing.lock().unwrap().secret().to_string();
        let line = r#"{"v":1,"kind":"bookmark","captured_at":1000}"#;
        let (status, resp) = post(b.port(), "/v1/capture", line, Some(&secret));

        assert_eq!(status, 200, "{resp}");
        assert_eq!(&*seen_text.lock().unwrap(), line);
        assert!(matches!(events.lock().unwrap().last(), Some(BridgeEvent::Captured(_))));
        b.stop();
    }

    #[test]
    fn a_failing_import_is_reported_not_swallowed() {
        let (mut b, pairing, _) = start_test_bridge_with(|_, _| {
            Err(Error::invalid("no tweets found in NDJSON file"))
        });
        let secret = pairing.lock().unwrap().secret().to_string();
        let (status, resp) = post(b.port(), "/v1/capture", "{}", Some(&secret));
        assert_eq!(status, 400);
        assert!(resp.contains("no tweets"), "{resp}");
        b.stop();
    }

    #[test]
    fn status_requires_auth_and_confirms_a_good_secret() {
        let (mut b, pairing, _) = start_test_bridge();
        let (s401, _) = get(b.port(), "/v1/status", None);
        assert_eq!(s401, 401);

        let secret = pairing.lock().unwrap().secret().to_string();
        let (s200, body) = get(b.port(), "/v1/status", Some(&secret));
        assert_eq!(s200, 200);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["ok"], true);
        b.stop();
    }

    #[test]
    fn the_secret_is_never_echoed_back_anywhere() {
        let (mut b, pairing, _) = start_test_bridge();
        let secret = pairing.lock().unwrap().secret().to_string();

        // Everything reachable without the secret.
        for (status, body) in [
            get(b.port(), "/v1/hello?probe=x", None),
            post(b.port(), "/v1/capture", "{}", None),
            post(b.port(), "/v1/pair", r#"{"code":"WRONG234"}"#, None),
            get(b.port(), "/v1/status", None),
        ] {
            assert!(!body.contains(&secret), "status {status} leaked the secret: {body}");
        }
        b.stop();
    }

    #[test]
    fn port_fallback_moves_off_an_occupied_port() {
        // Occupy a port, then ask the bridge to prefer it.
        let squatter = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let taken = squatter.local_addr().unwrap().port();

        let pairing = Arc::new(Mutex::new(Pairing::generate().unwrap()));
        let notify: Notify = Arc::new(|_| {});
        let ingest: Ingest = Arc::new(|_, _| Ok(ImportSummary::default()));

        let mut b = Bridge::start(
            pairing,
            ingest,
            notify,
            BridgeOptions { preferred_port: taken, fallback: 5 },
        )
        .unwrap();

        assert_ne!(b.port(), taken, "must not have taken an occupied port");
        assert!(b.port() > taken, "should have moved forward, not backward");
        b.stop();
    }

    #[test]
    fn percent_encoded_probes_round_trip() {
        assert_eq!(probe_value("probe=a%20b"), "a b");
        assert_eq!(probe_value("x=1&probe=zz&y=2"), "zz");
        assert_eq!(probe_value("nothing=here"), "");
        // A mangled escape must not panic or truncate the rest.
        assert_eq!(probe_value("probe=%zz"), "%zz");
    }

    #[test]
    fn a_probe_is_capped_so_it_cannot_be_used_to_echo_something_huge() {
        let big = format!("probe={}", "a".repeat(5000));
        assert_eq!(probe_value(&big).len(), 128);
    }

    #[test]
    fn script_install_endpoint_requires_active_token_and_serves_bundled_script() {
        let (mut b, _, _) = start_test_bridge();

        // Closed by default.
        let (s0, _) = get(b.port(), &format!("/install/notatoken/{}", script::SCRIPT_FILENAME), None);
        assert_eq!(s0, 404);

        let url = b.issue_script_install_url().unwrap();
        let expected_prefix = format!("http://127.0.0.1:{}/install/", b.port());
        let path = url.strip_prefix(&format!("http://127.0.0.1:{}", b.port())).unwrap();
        assert!(url.starts_with(&expected_prefix));
        assert!(path.ends_with(&format!("/{}", script::SCRIPT_FILENAME)));

        // Wrong token stays 404.
        let (s_bad, _) = get(b.port(), &format!("/install/wrongtoken/{}", script::SCRIPT_FILENAME), None);
        assert_eq!(s_bad, 404);

        // Valid token serves exact bundled userscript over GET and works twice
        // (browser open + Tampermonkey fetch).
        for _ in 0..2 {
            let full = raw(b.port(), &format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"));
            assert_eq!(full.0, 200);
            assert_eq!(full.1, script::BUNDLED_SCRIPT);
        }

        // Verify response headers directly on GET and HEAD.
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, b.port())).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(format!("HEAD {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
            .unwrap();
        s.flush().unwrap();
        let mut head_buf = String::new();
        let _ = s.read_to_string(&mut head_buf);
        let (head, body) = head_buf.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
        assert!(head.contains("Content-Type: text/javascript; charset=utf-8\r\n"), "{head}");
        assert!(head.contains("Cache-Control: no-store\r\n"), "{head}");
        assert!(
            head.contains(&format!("Content-Length: {}\r\n", script::BUNDLED_SCRIPT.len())),
            "{head}"
        );
        assert!(body.is_empty(), "HEAD must not send a body");

        // Non-GET/HEAD methods are rejected.
        let (s_post, _) = post(b.port(), path, "{}", None);
        assert_eq!(s_post, 405);

        b.stop();
    }

    #[test]
    fn authenticated_endpoints_report_bundled_script_version() {
        let (mut b, pairing, _) = start_test_bridge_with(|_, _| {
            let mut summary = ImportSummary::default();
            summary.stats.bookmarks_saved = 1;
            summary.stats.bookmarks_imported = 7;
            Ok(summary)
        });
        let secret = pairing.lock().unwrap().secret().to_string();

        let (s_status, body_status) = get(b.port(), "/v1/status", Some(&secret));
        assert_eq!(s_status, 200);
        let v_status: serde_json::Value = serde_json::from_str(&body_status).unwrap();
        assert_eq!(v_status["bundledScriptVersion"], script::bundled_script_version());

        let (s_cap, body_cap) = post(
            b.port(),
            "/v1/capture",
            r#"{"v":1,"kind":"bookmark","captured_at":1000}"#,
            Some(&secret),
        );
        assert_eq!(s_cap, 200);
        let v_cap: serde_json::Value = serde_json::from_str(&body_cap).unwrap();
        assert_eq!(v_cap["bundledScriptVersion"], script::bundled_script_version());
        assert_eq!(v_cap["bookmarksSaved"], 1);
        assert_eq!(v_cap["bookmarksImported"], 7);

        b.stop();
    }

    #[test]
    fn status_emits_seen_and_one_click_pairing_round_trips() {
        let (mut b, pairing, events) = start_test_bridge();
        let secret = pairing.lock().unwrap().secret().to_string();

        // /v1/status with X-Xdl-Version emits Seen.
        let (s, _) = raw(
            b.port(),
            &format!(
                "GET /v1/status HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {secret}\r\nX-Xdl-Version: 0.4.7\r\n\r\n"
            ),
        );
        assert_eq!(s, 200);
        assert!(events.lock().unwrap().iter().any(|e| matches!(
            e,
            BridgeEvent::Seen { script_version: Some(v), .. } if v == "0.4.7"
        )));

        // One-click pair flow.
        let (s_req, b_req) = post(b.port(), "/v1/pair/request", r#"{"label":"test 0.4.7"}"#, None);
        assert_eq!(s_req, 200, "{b_req}");
        let req_id = serde_json::from_str::<serde_json::Value>(&b_req).unwrap()["requestId"]
            .as_str()
            .unwrap()
            .to_string();

        let (s_p1, b_p1) = post(
            b.port(),
            "/v1/pair/poll",
            &format!(r#"{{"requestId":"{req_id}"}}"#),
            None,
        );
        assert_eq!(s_p1, 200);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&b_p1).unwrap()["status"], "pending");

        pairing.lock().unwrap().approve_request(&req_id, crate::now()).unwrap();
        let (s_p2, b_p2) = post(
            b.port(),
            "/v1/pair/poll",
            &format!(r#"{{"requestId":"{req_id}"}}"#),
            None,
        );
        assert_eq!(s_p2, 200);
        let v_p2: serde_json::Value = serde_json::from_str(&b_p2).unwrap();
        assert_eq!(v_p2["status"], "approved");
        assert_eq!(v_p2["secret"], secret);

        // Secret is never handed out a second time.
        let (s_p3, _) = post(
            b.port(),
            "/v1/pair/poll",
            &format!(r#"{{"requestId":"{req_id}"}}"#),
            None,
        );
        assert_eq!(s_p3, 404);

        b.stop();
    }

    #[test]
    fn idle_preconnect_socket_does_not_block_concurrent_requests() {
        let (mut b, _, _) = start_test_bridge();
        // Open an idle speculative TCP socket and write nothing to it.
        let _idle = TcpStream::connect((Ipv4Addr::LOCALHOST, b.port())).unwrap();
        std::thread::sleep(Duration::from_millis(20));

        // A second request must still answer immediately instead of waiting for READ_TIMEOUT.
        let start = std::time::Instant::now();
        let (status, body) = get(b.port(), "/v1/hello?probe=concurrent", None);
        assert_eq!(status, 200);
        assert!(body.contains("concurrent"));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "concurrent request stalled behind idle socket: {:?}",
            start.elapsed()
        );

        b.stop();
    }

    #[test]
    fn install_landing_page_and_status_track_script_fetch() {
        let (mut b, _, events) = start_test_bridge();
        let page_url = b.issue_script_install_page_url().unwrap();
        let page_path = page_url.strip_prefix(&format!("http://127.0.0.1:{}", b.port())).unwrap();
        let status_path = format!("{page_path}/status");
        let probe_path = format!("{page_path}/probe");
        let ack_path = format!("{page_path}/ack");
        let script_path = format!("{page_path}/{}", script::SCRIPT_FILENAME);

        let (s_html, body_html) = raw(b.port(), &format!("GET {page_path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"));
        assert_eq!(s_html, 200);
        assert!(body_html.contains(&script_path));
        assert!(body_html.contains(&probe_path));

        let (s_probe, body_probe) = raw(b.port(), &format!("GET {probe_path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"));
        assert_eq!(s_probe, 200);
        assert!(body_probe.contains("xdl probe"));

        let (s1, b1) = get(b.port(), &status_path, None);
        assert_eq!(s1, 200);
        let v1: serde_json::Value = serde_json::from_str(&b1).unwrap();
        assert_eq!(v1["scriptFetched"], false);
        assert_eq!(v1["upToDate"], false);

        let (s_js, _) = get(b.port(), &script_path, None);
        assert_eq!(s_js, 200);

        let (s2, b2) = get(b.port(), &status_path, None);
        assert_eq!(s2, 200);
        let v2: serde_json::Value = serde_json::from_str(&b2).unwrap();
        assert_eq!(v2["scriptFetched"], true);
        assert_eq!(v2["upToDate"], false);

        // Invalid version or wrong token rejected.
        let (s_bad_ver, _) = post(b.port(), &ack_path, r#"{"version":"bad"}"#, None);
        assert_eq!(s_bad_ver, 400);
        let (s_bad_tok, _) = post(b.port(), "/install/wrong/ack", r#"{"version":"9.9.9"}"#, None);
        assert_eq!(s_bad_tok, 404);

        // Valid ack updates status and emits ScriptInstalled even when unpaired.
        let bundled = script::bundled_script_version();
        let (s_ack, _) = post(b.port(), &ack_path, &format!(r#"{{"version":"{bundled}"}}"#), None);
        assert_eq!(s_ack, 200);

        let (s3, b3) = get(b.port(), &status_path, None);
        assert_eq!(s3, 200);
        let v3: serde_json::Value = serde_json::from_str(&b3).unwrap();
        assert_eq!(v3["acknowledgedVersion"], bundled);
        assert_eq!(v3["activeVersion"], bundled);
        assert_eq!(v3["upToDate"], true);
        assert!(events.lock().unwrap().iter().any(|e| matches!(
            e,
            BridgeEvent::ScriptInstalled { script_version, .. } if script_version == bundled
        )));

        let (s_bad, _) = get(b.port(), "/install/wrong/status", None);
        assert_eq!(s_bad, 404);

        b.stop();
    }
}
