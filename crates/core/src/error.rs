//! Error type for the whole core crate.
//!
//! Deliberately one enum rather than a per-module error type. The callers are
//! a CLI and an IPC layer; both want to show a human a sentence, and neither
//! wants to match on a taxonomy. Variants exist to distinguish *what failed*,
//! not to be exhaustively handled.

use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("database error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("could not read {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// Kept separate from [`Error::Io`] because "could not read" is actively
    /// wrong for a failure to *create* a directory, and the wrong verb sends
    /// the reader hunting for a permissions problem on a file that does not
    /// exist yet. A failure to create the library's parent reported itself as
    /// "could not read <dir>" for exactly this reason, and cost real time.
    #[error("could not create {path}: {source}")]
    CreateDir {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("malformed JSON: {0}")]
    Json(#[from] serde_json::Error),

    /// The file parsed as JSON but contains no recognisable tweet. This is the
    /// expected outcome for a HAR file full of analytics beacons, not a bug.
    #[error("no tweets found in {context}")]
    NoTweets { context: String },

    /// A payload we could open but whose shape we do not recognise. Kept
    /// distinct from `NoTweets` because it means the parser is out of date
    /// rather than the input being irrelevant — worth a different UI message.
    #[error("unrecognised payload shape: {0}")]
    UnrecognisedPayload(String),

    #[error("{0}")]
    Invalid(String),

    /// A call to the inference provider failed: transport, TLS, a status the
    /// provider returned, or a body we could not read. Kept apart from
    /// [`Error::Invalid`] because "the user typed something wrong" and "the
    /// network is down" want different words in front of a human.
    #[error("{0}")]
    Network(String),

    /// The provider asked us to slow down. Separate from [`Error::Network`]
    /// because retrying it four times with a sixty-second wait each is how a
    /// run that could have paused for thirty seconds instead looks like a
    /// frozen window.
    #[error("{0}")]
    RateLimited(String),

    /// A non-retryable provider failure (invalid key, unknown model, missing
    /// payment, or an unparseable response). A run aborts immediately instead
    /// of trying every remaining post in the wave.
    #[error("{0}")]
    ProviderFatal(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Error::Io { path: path.into(), source }
    }

    pub fn create_dir(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Error::CreateDir { path: path.into(), source }
    }

    pub fn invalid(msg: impl Into<String>) -> Self {
        Error::Invalid(msg.into())
    }
}
