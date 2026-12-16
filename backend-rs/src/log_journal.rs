use std::collections::{HashSet, VecDeque};
use std::convert::Infallible;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::broadcast;
use tokio_stream::Stream;

use crate::config::AppState;

const MAX_PAGE_BYTES: usize = 256 * 1024;
const LIVE_BROADCAST_CAPACITY: usize = 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LogEvent {
    pub seq: i64,
    #[serde(rename = "runId")]
    pub run_id: String,
    pub channel: String,
    pub line: String,
    pub ts: f64,
}

pub fn matches_run_id(event_run_id: &str, filter_run_id: &str) -> bool {
    if filter_run_id == "*" || event_run_id == filter_run_id {
        return true;
    }
    event_run_id.len() > filter_run_id.len()
        && event_run_id.starts_with(filter_run_id)
        && event_run_id.as_bytes()[filter_run_id.len()] == b'/'
}

struct PendingBatch {
    rows: Vec<(i64, String, String, String, f64)>,
    next_seq: i64,
    bytes: usize,
    runs: HashSet<String>,
    first_at: Option<Instant>,
    closed: bool,
    flusher_started: bool,
}

pub struct LogJournal {
    path: PathBuf,
    fresh_session: bool,
    flush_interval: Duration,
    batch_size: usize,
    max_pending_bytes: usize,
    max_buffer_items: usize,
    max_buffer_bytes: usize,
    db: Mutex<Option<Connection>>,
    initialized: AtomicBool,
    session_start_seq: Mutex<Option<i64>>,
    pending: Mutex<PendingBatch>,
    cond: Condvar,
    live_tx: broadcast::Sender<Arc<Vec<LogEvent>>>,
}

fn unix_timestamp() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

impl LogJournal {
    pub fn new(path: PathBuf, fresh_session: bool) -> Arc<Self> {
        Self::with_options(
            path,
            fresh_session,
            Duration::from_millis(50),
            200,
            256 * 1024,
            20_000,
            16 * 1024 * 1024,
        )
    }

    pub fn with_options(
        path: PathBuf,
        fresh_session: bool,
        flush_interval: Duration,
        batch_size: usize,
        max_pending_bytes: usize,
        max_buffer_items: usize,
        max_buffer_bytes: usize,
    ) -> Arc<Self> {
        let (live_tx, _) = broadcast::channel(LIVE_BROADCAST_CAPACITY);
        Arc::new(Self {
            path,
            fresh_session,
            flush_interval,
            batch_size: batch_size.max(1),
            max_pending_bytes: max_pending_bytes.max(1024),
            max_buffer_items: max_buffer_items.max(batch_size.max(1)),
            max_buffer_bytes: max_buffer_bytes.max(max_pending_bytes.max(1024)),
            db: Mutex::new(None),
            initialized: AtomicBool::new(false),
            session_start_seq: Mutex::new(None),
            pending: Mutex::new(PendingBatch {
                rows: Vec::new(),
                next_seq: 0,
                bytes: 0,
                runs: HashSet::new(),
                first_at: None,
                closed: false,
                flusher_started: false,
            }),
            cond: Condvar::new(),
            live_tx,
        })
    }

    pub fn subscribe_live(&self) -> broadcast::Receiver<Arc<Vec<LogEvent>>> {
        self.live_tx.subscribe()
    }

    fn with_conn<F, R>(&self, f: F) -> rusqlite::Result<R>
    where
        F: FnOnce(&mut Connection) -> rusqlite::Result<R>,
    {
        let mut guard = self.db.lock().unwrap();
        if guard.is_none() {
            if let Some(parent) = self.path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let conn = Connection::open(&self.path)?;
            conn.busy_timeout(Duration::from_secs(10))?;
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA synchronous=NORMAL;
                 CREATE TABLE IF NOT EXISTS events (
                     seq INTEGER PRIMARY KEY AUTOINCREMENT,
                     runId TEXT NOT NULL,
                     channel TEXT NOT NULL,
                     line TEXT NOT NULL,
                     ts REAL NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS events_run_seq ON events(runId, seq);",
            )?;
            let mut start_seq_guard = self.session_start_seq.lock().unwrap();
            if start_seq_guard.is_none() {
                if self.fresh_session {
                    conn.execute("DELETE FROM events", [])?;
                }
                let max_seq: i64 =
                    conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))?;
                *start_seq_guard = Some(max_seq);
                let mut p_guard = self.pending.lock().unwrap();
                if p_guard.next_seq < max_seq {
                    p_guard.next_seq = max_seq;
                }
            }
            self.initialized.store(true, Ordering::Release);
            *guard = Some(conn);
        }
        let conn = guard.as_mut().unwrap();
        f(conn)
    }

    pub fn session_start_seq(&self) -> i64 {
        let _ = self.with_conn(|_| Ok(()));
        self.session_start_seq.lock().unwrap().unwrap_or(0)
    }

    fn has_pending_for(&self, run_id: &str) -> bool {
        let guard = self.pending.lock().unwrap();
        if guard.rows.is_empty() {
            return false;
        }
        if run_id == "*" || guard.runs.contains(run_id) {
            return true;
        }
        let prefix = format!("{}/", run_id);
        guard.runs.iter().any(|r| r.starts_with(&prefix))
    }

    fn drain_locked(&self) -> usize {
        let (batch, batch_bytes, batch_runs) = {
            let mut guard = self.pending.lock().unwrap();
            if guard.rows.is_empty() {
                return 0;
            }
            let rows = std::mem::take(&mut guard.rows);
            let bytes = std::mem::replace(&mut guard.bytes, 0);
            let runs = std::mem::take(&mut guard.runs);
            guard.first_at = None;
            (rows, bytes, runs)
        };
        let count = batch.len();
        let res = self.with_conn(|conn| {
            let tx = conn.transaction()?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT OR IGNORE INTO events(seq, runId, channel, line, ts) VALUES(?1, ?2, ?3, ?4, ?5)",
                )?;
                for (seq, run_id, channel, line, ts) in &batch {
                    stmt.execute(params![seq, run_id, channel, line, ts])?;
                }
            }
            tx.commit()?;
            Ok(())
        });

        match res {
            Ok(()) => count,
            Err(_) => {
                let mut guard = self.pending.lock().unwrap();
                let mut restored = batch;
                restored.append(&mut guard.rows);
                guard.rows = restored;
                guard.bytes += batch_bytes;
                guard.runs.extend(batch_runs);
                if guard.first_at.is_none() {
                    guard.first_at = Some(Instant::now());
                }
                0
            }
        }
    }

    pub fn drain(&self) -> usize {
        self.drain_locked()
    }

    fn ensure_flusher(self: &Arc<Self>, guard: &mut PendingBatch) {
        if guard.flusher_started {
            return;
        }
        guard.flusher_started = true;
        let weak = Arc::downgrade(self);
        std::thread::Builder::new()
            .name("log-journal-flusher".to_string())
            .spawn(move || {
                while let Some(this) = weak.upgrade() {
                    {
                        let mut guard = this.pending.lock().unwrap();
                        while guard.rows.is_empty() && !guard.closed {
                            guard = this.cond.wait(guard).unwrap();
                        }
                        if guard.closed && guard.rows.is_empty() {
                            return;
                        }
                        while !guard.closed
                            && !guard.rows.is_empty()
                            && guard.rows.len() < this.batch_size
                            && guard.bytes < this.max_pending_bytes
                        {
                            let first = guard.first_at.unwrap_or_else(Instant::now);
                            let deadline = first + this.flush_interval;
                            let now = Instant::now();
                            if now >= deadline {
                                break;
                            }
                            let (next_guard, _) =
                                this.cond.wait_timeout(guard, deadline - now).unwrap();
                            guard = next_guard;
                        }
                    }
                    let committed = this.drain_locked();
                    if committed == 0 && this.pending.lock().unwrap().closed {
                        return;
                    }
                }
            })
            .ok();
    }

    pub fn enqueue(self: &Arc<Self>, run_id: &str, channel: &str, lines: &[String], immediate: bool) {
        if lines.is_empty() {
            return;
        }
        if !self.initialized.load(Ordering::Acquire) {
            let _ = self.with_conn(|_| Ok(()));
        }
        let now = unix_timestamp();
        let mut formatted = Vec::with_capacity(lines.len());
        let mut added_bytes = 0usize;
        for line in lines {
            let text = format!("[{}] {}", channel, line);
            added_bytes += text.len();
            formatted.push(text);
        }

        let need_sync_drain = {
            let mut guard = self.pending.lock().unwrap();
            let was_empty = guard.rows.is_empty();
            if was_empty {
                guard.first_at = Some(Instant::now());
            }
            let mut rows = Vec::with_capacity(formatted.len());
            let mut live_events = Vec::with_capacity(formatted.len());
            for text in formatted {
                guard.next_seq += 1;
                let seq = guard.next_seq;
                rows.push((seq, run_id.to_string(), channel.to_string(), text.clone(), now));
                live_events.push(LogEvent {
                    seq,
                    run_id: run_id.to_string(),
                    channel: channel.to_string(),
                    line: text,
                    ts: now,
                });
            }
            guard.rows.extend(rows);
            guard.bytes += added_bytes;
            guard.runs.insert(run_id.to_string());

            // Fan out to live SSE subscribers inside the sequence lock so broadcast order matches `seq`.
            let _ = self.live_tx.send(Arc::new(live_events));

            let sync_drain = immediate
                || guard.closed
                || self.flush_interval.is_zero()
                || guard.rows.len() >= self.max_buffer_items
                || guard.bytes >= self.max_buffer_bytes;
            if !sync_drain {
                self.ensure_flusher(&mut guard);
                if was_empty
                    || guard.rows.len() >= self.batch_size
                    || guard.bytes >= self.max_pending_bytes
                {
                    self.cond.notify_all();
                }
            }
            sync_drain
        };

        if need_sync_drain {
            self.drain_locked();
        }
    }

    pub fn read(
        &self,
        run_id: &str,
        after: i64,
        limit: i64,
        until: Option<i64>,
        drain: bool,
    ) -> Vec<LogEvent> {
        if drain && self.has_pending_for(run_id) {
            let _ = self.drain_locked();
        }

        let clamped_after = after.max(0);
        let clamped_limit = limit.clamp(1, 1000);

        self.with_conn(|conn| {
            let page = if run_id == "*" {
                if let Some(u) = until {
                    let mut stmt = conn.prepare_cached(
                        "SELECT seq, runId, channel, line, ts FROM events WHERE seq > ?1 AND seq <= ?2 ORDER BY seq LIMIT ?3",
                    )?;
                    let mapped = stmt.query_map(params![clamped_after, u, clamped_limit], map_log_row)?;
                    collect_log_rows(mapped)?
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT seq, runId, channel, line, ts FROM events WHERE seq > ?1 ORDER BY seq LIMIT ?2",
                    )?;
                    let mapped = stmt.query_map(params![clamped_after, clamped_limit], map_log_row)?;
                    collect_log_rows(mapped)?
                }
            } else {
                let p_start = format!("{}/", run_id);
                let p_end = format!("{}0", run_id);
                if let Some(u) = until {
                    let mut stmt = conn.prepare_cached(
                        "SELECT seq, runId, channel, line, ts FROM events WHERE seq > ?1 AND (runId = ?2 OR (runId >= ?3 AND runId < ?4)) AND seq <= ?5 ORDER BY seq LIMIT ?6",
                    )?;
                    let mapped = stmt.query_map(
                        params![clamped_after, run_id, p_start, p_end, u, clamped_limit],
                        map_log_row,
                    )?;
                    collect_log_rows(mapped)?
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT seq, runId, channel, line, ts FROM events WHERE seq > ?1 AND (runId = ?2 OR (runId >= ?3 AND runId < ?4)) ORDER BY seq LIMIT ?5",
                    )?;
                    let mapped = stmt.query_map(
                        params![clamped_after, run_id, p_start, p_end, clamped_limit],
                        map_log_row,
                    )?;
                    collect_log_rows(mapped)?
                }
            };
            Ok(page)
        })
        .unwrap_or_default()
    }

    pub async fn read_async(
        self: &Arc<Self>,
        run_id: String,
        after: i64,
        limit: i64,
        until: Option<i64>,
        drain: bool,
    ) -> Vec<LogEvent> {
        let this = Arc::clone(self);
        tokio::task::spawn_blocking(move || this.read(&run_id, after, limit, until, drain))
            .await
            .unwrap_or_default()
    }

    pub fn latest(&self, run_id: &str) -> i64 {
        if self.has_pending_for(run_id) {
            let _ = self.drain_locked();
        }
        self.with_conn(|conn| {
            if run_id == "*" {
                conn.query_row("SELECT COALESCE(MAX(seq), 0) FROM events", [], |r| r.get(0))
            } else {
                conn.query_row(
                    "SELECT COALESCE(MAX(seq), 0) FROM events WHERE runId = ?1 OR (runId >= ?2 AND runId < ?3)",
                    params![run_id, format!("{}/", run_id), format!("{}0", run_id)],
                    |r| r.get(0),
                )
            }
        })
        .unwrap_or(0)
    }

    pub async fn latest_async(self: &Arc<Self>, run_id: String) -> i64 {
        let this = Arc::clone(self);
        tokio::task::spawn_blocking(move || this.latest(&run_id))
            .await
            .unwrap_or(0)
    }

    pub async fn session_start_seq_async(self: &Arc<Self>) -> i64 {
        let this = Arc::clone(self);
        tokio::task::spawn_blocking(move || this.session_start_seq())
            .await
            .unwrap_or(0)
    }

    pub fn flush(&self) -> Result<(), String> {
        let _ = self.drain_locked();
        let res = self.with_conn(|conn| {
            let busy: i64 =
                conn.query_row("PRAGMA wal_checkpoint(FULL)", [], |row| row.get(0))?;
            if busy != 0 {
                return Err(rusqlite::Error::InvalidQuery);
            }
            Ok(())
        });
        res.map_err(|_| "Log checkpoint is busy; archive was preserved".to_string())
    }

    pub fn close(&self) {
        {
            let mut guard = self.pending.lock().unwrap();
            guard.closed = true;
            self.cond.notify_all();
        }
        let _ = self.drain_locked();
        let _ = self.flush();
        if let Ok(mut guard) = self.db.lock() {
            guard.take();
        }
    }
}

fn map_log_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LogEvent> {
    Ok(LogEvent {
        seq: row.get(0)?,
        run_id: row.get(1)?,
        channel: row.get(2)?,
        line: row.get(3)?,
        ts: row.get(4)?,
    })
}

fn collect_log_rows<I>(rows: I) -> rusqlite::Result<Vec<LogEvent>>
where
    I: Iterator<Item = rusqlite::Result<LogEvent>>,
{
    let mut items = Vec::new();
    let mut total_bytes = 0usize;
    for row_res in rows {
        let item = row_res?;
        total_bytes += item.line.len();
        items.push(item);
        if total_bytes >= MAX_PAGE_BYTES {
            break;
        }
    }
    Ok(items)
}

impl Drop for LogJournal {
    fn drop(&mut self) {
        let _ = self.drain_locked();
        if let Ok(mut guard) = self.db.lock() {
            if let Some(conn) = guard.take() {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(FULL);");
            }
        }
    }
}

fn run_id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$").unwrap())
}

fn channel_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{1,32}$").unwrap())
}

#[derive(Deserialize)]
pub struct AppendLogPayload {
    #[serde(rename = "runId")]
    pub run_id: Option<serde_json::Value>,
    pub channel: Option<serde_json::Value>,
    pub message: Option<serde_json::Value>,
}

pub async fn append_client_logs(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    let Some(obj) = payload.as_object() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "Log event required"})),
        )
            .into_response();
    };
    let run_id = obj.get("runId").and_then(|v| v.as_str()).unwrap_or("");
    let channel = obj.get("channel").and_then(|v| v.as_str()).unwrap_or("");
    let message = obj.get("message").and_then(|v| v.as_str());

    let Some(msg) = message else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "Invalid log event"})),
        )
            .into_response();
    };

    let valid_run = run_id == "__system__" || run_id_regex().is_match(run_id);
    if !valid_run || !channel_regex().is_match(channel) || msg.len() > 256 * 1024 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "Invalid log event"})),
        )
            .into_response();
    }

    let lines: Vec<String> = {
        let mut l: Vec<String> = msg.lines().map(ToString::to_string).collect();
        if l.is_empty() {
            l.push(String::new());
        }
        l
    };
    state.log_journal.enqueue(run_id, channel, &lines, false);
    Json(json!({ "status": "success" })).into_response()
}

#[derive(Deserialize)]
pub struct LogHistoryQuery {
    #[serde(rename = "runId")]
    pub run_id: Option<String>,
    #[serde(rename = "afterSeq")]
    pub after_seq: Option<String>,
    pub limit: Option<String>,
    pub scope: Option<String>,
}

pub async fn log_history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LogHistoryQuery>,
) -> Response {
    let run_id = q.run_id.as_deref().unwrap_or("").trim().to_string();
    if run_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "runId required"})),
        )
            .into_response();
    }

    let after_raw: i64 = match q.after_seq.as_deref() {
        Some(s) if !s.is_empty() => match s.parse::<i64>() {
            Ok(v) => v.max(0),
            Err(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"status": "error", "message": "Invalid log cursor"})),
                )
                    .into_response()
            }
        },
        _ => 0,
    };
    let limit: i64 = match q.limit.as_deref() {
        Some(s) if !s.is_empty() => match s.parse::<i64>() {
            Ok(v) => v.clamp(1, 1000),
            Err(_) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"status": "error", "message": "Invalid log cursor"})),
                )
                    .into_response()
            }
        },
        _ => 500,
    };

    let scope_session = q.scope.as_deref() == Some("session");
    let journal = Arc::clone(&state.log_journal);
    let (latest, events, effective_after) = tokio::task::spawn_blocking(move || {
        let after = if scope_session {
            after_raw.max(journal.session_start_seq())
        } else {
            after_raw
        };
        let latest = journal.latest(&run_id);
        let events = journal.read(&run_id, after, limit, Some(latest), true);
        (latest, events, after)
    })
    .await
    .unwrap_or((0, Vec::new(), after_raw));

    let next_seq = events.last().map(|e| e.seq).unwrap_or(effective_after);
    Json(json!({
        "status": "success",
        "events": events,
        "nextSeq": next_seq,
        "latestSeq": latest,
        "has_more": next_seq < latest,
    }))
    .into_response()
}

#[derive(Deserialize)]
pub struct LogDownloadQuery {
    #[serde(rename = "runId")]
    pub run_id: Option<String>,
    pub scope: Option<String>,
}

pub async fn download_run_logs(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LogDownloadQuery>,
) -> Response {
    let run_id = q.run_id.as_deref().unwrap_or("").trim().to_string();
    if run_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "runId required"})),
        )
            .into_response();
    }

    let start_seq = if q.scope.as_deref() == Some("session") {
        state.log_journal.session_start_seq_async().await
    } else {
        0
    };
    let latest = state.log_journal.latest_async(run_id.clone()).await;
    let journal = Arc::clone(&state.log_journal);

    let stream = async_stream_log_chunks(journal, run_id, start_seq, latest);
    let mut resp = Response::new(Body::from_stream(stream));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        "text/plain; charset=utf-8".parse().unwrap(),
    );
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        "attachment; filename=\"primigenius-log.txt\"".parse().unwrap(),
    );
    resp
}

fn async_stream_log_chunks(
    journal: Arc<LogJournal>,
    run_id: String,
    start_seq: i64,
    latest: i64,
) -> impl Stream<Item = Result<String, Infallible>> + Send {
    futures_util::stream::unfold(Some(start_seq), move |cursor_opt| {
        let journal = Arc::clone(&journal);
        let run_id = run_id.clone();
        async move {
            let after = cursor_opt?;
            let batch = journal
                .read_async(run_id.clone(), after, 500, Some(latest), true)
                .await;
            if batch.is_empty() {
                return None;
            }
            let mut buf = String::new();
            let mut next_after = after;
            for event in &batch {
                if run_id == "*" || event.run_id != run_id {
                    buf.push_str(&format!("[RUN:{}] ", event.run_id));
                }
                buf.push_str(&event.line);
                buf.push('\n');
                next_after = event.seq;
            }
            Some((Ok(buf), Some(next_after)))
        }
    })
}

fn sse_event_from_log(ev: &LogEvent) -> Event {
    let payload = json!({
        "type": "log",
        "seq": ev.seq,
        "runId": ev.run_id,
        "channel": if ev.channel.is_empty() { "Linux" } else { &ev.channel },
        "line": ev.line,
        "ts": ev.ts,
    })
    .to_string();
    Event::default().id(ev.seq.to_string()).data(payload)
}

#[derive(Deserialize)]
pub struct LogStreamQuery {
    #[serde(rename = "runId")]
    pub run_id: Option<String>,
    #[serde(rename = "lastSeq")]
    pub last_seq: Option<String>,
}

pub async fn stream_run_logs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<LogStreamQuery>,
) -> Response {
    let run_id = q.run_id.as_deref().unwrap_or("").trim().to_string();
    if run_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"status": "error", "message": "runId is required"})),
        )
            .into_response();
    }

    let initial_seq = headers
        .get("Last-Event-ID")
        .and_then(|v| v.to_str().ok())
        .or(q.last_seq.as_deref())
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);

    let journal = Arc::clone(&state.log_journal);
    // Subscribe before catch-up read so zero live events can slip between SQLite history and RAM stream.
    let live_rx = journal.subscribe_live();

    struct SseState {
        journal: Arc<LogJournal>,
        live_rx: broadcast::Receiver<Arc<Vec<LogEvent>>>,
        run_id: String,
        last_seq: i64,
        sent_hello: bool,
        needs_catchup: bool,
        pending: VecDeque<Event>,
    }

    let init_state = SseState {
        journal,
        live_rx,
        run_id,
        last_seq: initial_seq,
        sent_hello: false,
        needs_catchup: true,
        pending: VecDeque::new(),
    };

    let stream = futures_util::stream::unfold(init_state, |mut st| async move {
        if let Some(ev) = st.pending.pop_front() {
            return Some((Ok::<Event, Infallible>(ev), st));
        }

        if !st.sent_hello {
            st.sent_hello = true;
            let hello = json!({ "type": "hello", "runId": st.run_id }).to_string();
            return Some((Ok(Event::default().data(hello)), st));
        }

        loop {
            if st.needs_catchup {
                let batch = st
                    .journal
                    .read_async(st.run_id.clone(), st.last_seq, 500, None, true)
                    .await;
                if batch.is_empty() {
                    st.needs_catchup = false;
                } else {
                    for ev in &batch {
                        if ev.seq > st.last_seq {
                            st.last_seq = ev.seq;
                            st.pending.push_back(sse_event_from_log(ev));
                        }
                    }
                    if let Some(first) = st.pending.pop_front() {
                        return Some((Ok(first), st));
                    }
                    continue;
                }
            }

            match tokio::time::timeout(Duration::from_secs(3), st.live_rx.recv()).await {
                Ok(Ok(batch)) => {
                    for ev in batch.iter() {
                        if ev.seq > st.last_seq && matches_run_id(&ev.run_id, &st.run_id) {
                            st.last_seq = ev.seq;
                            st.pending.push_back(sse_event_from_log(ev));
                        }
                    }
                    if let Some(first) = st.pending.pop_front() {
                        return Some((Ok(first), st));
                    }
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                    st.needs_catchup = true;
                }
                Ok(Err(broadcast::error::RecvError::Closed)) => {
                    return None;
                }
                Err(_) => {
                    let hb = json!({ "type": "heartbeat", "runId": st.run_id }).to_string();
                    return Some((Ok(Event::default().data(hb)), st));
                }
            }
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}
