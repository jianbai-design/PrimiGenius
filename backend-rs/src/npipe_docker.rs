use std::collections::HashMap;
use std::convert::Infallible;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::{Buf, Bytes, BytesMut};
use futures_util::{Stream, StreamExt};
use http_body_util::{BodyExt, Empty, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use url::form_urlencoded;

use crate::yamux_bridge::DirectBridgeSlot;

/// Translate Windows drive paths to WSL /mnt/<drive>/... bind mounts, matching
/// `embedded_runtime.py::_wsl_bind_source`.
pub fn wsl_bind_source(source: &str) -> String {
    let bytes = source.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
    {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = source[2..].replace('\\', "/");
        let trimmed = rest.trim_start_matches('/');
        return format!("/mnt/{}/{}", drive, trimmed);
    }
    source.to_string()
}

/// Stateful streaming demultiplexer for Docker 8-byte multiplexed frames
/// (`[stream_type, 0, 0, 0, len_be32]`), safely handling headers/payloads split
/// across chunk boundaries, as well as raw TTY/non-multiplexed streams.
#[derive(Default, Debug)]
pub struct DockerStreamDemuxer {
    buf: BytesMut,
    raw_mode: bool,
    decided: bool,
}

impl DockerStreamDemuxer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<(u8, Bytes)> {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }
        let mut out = Vec::new();
        if self.raw_mode {
            if !self.buf.is_empty() {
                out.push((1, self.buf.split().freeze()));
            }
            return out;
        }

        while self.buf.len() >= 8 {
            let stype = self.buf[0];
            if !matches!(stype, 0 | 1 | 2)
                || self.buf[1] != 0
                || self.buf[2] != 0
                || self.buf[3] != 0
            {
                if !self.decided {
                    self.raw_mode = true;
                    self.decided = true;
                }
                out.push((1, self.buf.split().freeze()));
                return out;
            }
            let frame_len =
                u32::from_be_bytes([self.buf[4], self.buf[5], self.buf[6], self.buf[7]]) as usize;
            if self.buf.len() < 8 + frame_len {
                break;
            }
            self.decided = true;
            self.buf.advance(8);
            let payload = self.buf.split_to(frame_len).freeze();
            out.push((stype, payload));
        }
        out
    }

    pub fn finish(&mut self) -> Vec<(u8, Bytes)> {
        if self.buf.is_empty() {
            Vec::new()
        } else {
            vec![(1, self.buf.split().freeze())]
        }
    }
}

/// Demultiplex a Docker 8-byte multiplexed stream (`[stream_type, 0, 0, 0, len_be32]`)
/// into plain UTF-8/bytes chunks; if the payload is not framed (TTY/raw), returns it unchanged.
pub fn demux_docker_stream(buf: &[u8]) -> Vec<(u8, Bytes)> {
    let mut demux = DockerStreamDemuxer::new();
    let mut out = demux.push(buf);
    out.extend(demux.finish());
    out
}

#[cfg(windows)]
async fn open_pipe_stream(pipe_path: &str) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, String> {
    use tokio::net::windows::named_pipe::ClientOptions;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        match ClientOptions::new().open(pipe_path) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(231) => {
                // ERROR_PIPE_BUSY: wait briefly for bridge accept loop
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!("Named pipe busy timeout ({}): {}", pipe_path, e));
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            Err(e) => return Err(format!("Open named pipe failed ({}): {}", pipe_path, e)),
        }
    }
}

type NpipeBoxBody = http_body_util::combinators::BoxBody<Bytes, Infallible>;

async fn open_http1_over<IO>(
    stream: IO,
    label: &str,
) -> Result<hyper::client::conn::http1::SendRequest<NpipeBoxBody>, String>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);
    let (sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("HTTP/1.1 {} handshake failed: {}", label, e))?;

    tokio::spawn(async move {
        let _ = conn.await;
    });
    Ok(sender)
}

#[cfg(windows)]
struct PooledNpipeConn {
    sender: hyper::client::conn::http1::SendRequest<NpipeBoxBody>,
    last_used: std::time::Instant,
}

#[cfg(windows)]
static NPIPE_POOL: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Vec<PooledNpipeConn>>>> =
    std::sync::OnceLock::new();

#[cfg(windows)]
const NPIPE_IDLE_TTL: Duration = Duration::from_secs(45);
#[cfg(windows)]
const NPIPE_MAX_IDLE_DATA: usize = 4;
#[cfg(windows)]
const NPIPE_MAX_IDLE_CONTROL: usize = 2;

#[cfg(windows)]
fn npipe_pool() -> &'static std::sync::Mutex<HashMap<String, Vec<PooledNpipeConn>>> {
    NPIPE_POOL.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

#[cfg(windows)]
fn pop_pooled_conn(pipe_path: &str) -> Option<hyper::client::conn::http1::SendRequest<NpipeBoxBody>> {
    let mut pool = npipe_pool().lock().unwrap();
    let entries = pool.get_mut(pipe_path)?;
    entries.retain(|entry| entry.last_used.elapsed() < NPIPE_IDLE_TTL && !entry.sender.is_closed());
    entries.pop().map(|entry| entry.sender)
}

#[cfg(windows)]
fn push_pooled_conn(pipe_path: &str, sender: hyper::client::conn::http1::SendRequest<NpipeBoxBody>) {
    if sender.is_closed() {
        return;
    }
    let max_idle = if pipe_path.ends_with("-control") {
        NPIPE_MAX_IDLE_CONTROL
    } else {
        NPIPE_MAX_IDLE_DATA
    };
    let mut pool = npipe_pool().lock().unwrap();
    let entries = pool.entry(pipe_path.to_string()).or_default();
    entries.retain(|entry| entry.last_used.elapsed() < NPIPE_IDLE_TTL && !entry.sender.is_closed());
    while entries.len() >= max_idle {
        entries.remove(0);
    }
    entries.push(PooledNpipeConn {
        sender,
        last_used: std::time::Instant::now(),
    });
}

#[cfg(windows)]
pub fn clear_npipe_pool(pipe_path: &str) {
    let mut pool = npipe_pool().lock().unwrap();
    pool.remove(pipe_path);
    pool.remove(&format!("{}-control", pipe_path));
}

#[cfg(not(windows))]
pub fn clear_npipe_pool(_pipe_path: &str) {}

#[cfg(windows)]
async fn open_npipe_http1(
    pipe_path: &str,
) -> Result<hyper::client::conn::http1::SendRequest<NpipeBoxBody>, String> {
    let client = open_pipe_stream(pipe_path).await?;
    open_http1_over(client, "npipe").await
}

fn build_npipe_request(
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &str)>,
) -> Result<Request<NpipeBoxBody>, String> {
    let mut builder = Request::builder()
        .method(method)
        .uri(path_and_query)
        .header("Host", "primigenius-engine")
        .header("Connection", "keep-alive");

    if let Some((payload, ctype)) = body {
        builder = builder.header("Content-Type", ctype);
        builder
            .body(Full::new(payload).map_err(|never| match never {}).boxed())
            .map_err(|e| e.to_string())
    } else {
        builder
            .body(Empty::<Bytes>::new().map_err(|never| match never {}).boxed())
            .map_err(|e| e.to_string())
    }
}

async fn send_on_npipe_sender(
    sender: &mut hyper::client::conn::http1::SendRequest<NpipeBoxBody>,
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &str)>,
) -> Result<(StatusCode, Bytes, bool), String> {
    sender
        .ready()
        .await
        .map_err(|e| format!("Engine HTTP connection not ready: {}", e))?;
    let req = build_npipe_request(method, path_and_query, body)?;
    let resp = sender
        .send_request(req)
        .await
        .map_err(|e| format!("Engine HTTP send failed: {}", e))?;
    let server_close = resp
        .headers()
        .get(hyper::header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("close"))
        })
        .unwrap_or(false);
    let status = resp.status();
    let collected = resp
        .into_body()
        .collect()
        .await
        .map_err(|e| format!("Engine HTTP body read failed: {}", e))?;
    Ok((status, collected.to_bytes(), server_close))
}

async fn send_stream_over<IO>(
    stream: IO,
    label: &str,
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &str)>,
) -> Result<
    (
        StatusCode,
        Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>,
    ),
    String,
>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("HTTP/1.1 {} stream handshake failed: {}", label, e))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path_and_query)
        .header("Host", "primigenius-engine")
        .header("Connection", "close");
    let req = if let Some((payload, ctype)) = body {
        builder = builder.header("Content-Type", ctype);
        builder
            .body(Full::new(payload).map_err(|never| match never {}).boxed())
            .map_err(|e| e.to_string())?
    } else {
        builder
            .body(Empty::<Bytes>::new().map_err(|never| match never {}).boxed())
            .map_err(|e| e.to_string())?
    };
    let resp = sender
        .send_request(req)
        .await
        .map_err(|e| format!("{} HTTP stream send failed: {}", label, e))?;

    let status = resp.status();
    let resp_body: Incoming = resp.into_body();
    let stream = futures_util::stream::unfold(Some(resp_body), |opt_body| async move {
        let mut b = opt_body?;
        loop {
            match b.frame().await {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        if !data.is_empty() {
                            return Some((Ok(data), Some(b)));
                        }
                    }
                }
                Some(Err(e)) => {
                    return Some((Err(format!("Engine stream read error: {}", e)), None));
                }
                None => return None,
            }
        }
    });
    Ok((status, Box::pin(stream)))
}

async fn load_image_over<IO>(
    stream: IO,
    label: &str,
    path: &str,
    mut reader: Box<dyn Read + Send>,
) -> Result<Value, String>
where
    IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("HTTP/1.1 {} handshake failed: {}", label, e))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, Infallible>>(4);
    tokio::task::spawn_blocking(move || {
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let chunk = Bytes::copy_from_slice(&buf[..n]);
                    if tx.blocking_send(Ok(Frame::data(chunk))).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let body = StreamBody::new(ReceiverStream::new(rx));
    let req = Request::builder()
        .method(Method::POST)
        .uri(path)
        .header("Host", "primigenius-engine")
        .header("Connection", "close")
        .header("Content-Type", "application/x-tar")
        .body(body)
        .map_err(|e| e.to_string())?;

    let resp = sender
        .send_request(req)
        .await
        .map_err(|e| format!("{} load_image send failed: {}", label, e))?;
    let status = resp.status();
    let raw = resp
        .into_body()
        .collect()
        .await
        .map_err(|e| format!("{} load_image read failed: {}", label, e))?
        .to_bytes();

    let text = String::from_utf8_lossy(&raw);
    let mut last_val = Value::Null;
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            if let Some(err) = v
                .get("error")
                .and_then(Value::as_str)
                .or_else(|| v.get("errorDetail").and_then(|d| d.get("message")).and_then(Value::as_str))
            {
                return Err(err.to_string());
            }
            last_val = v;
        }
    }
    if !status.is_success() {
        return Err(format!("load_image failed ({}): {}", status, text.trim()));
    }
    Ok(last_val)
}

#[cfg(windows)]
pub async fn npipe_http_request(
    pipe_path: &str,
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &str)>,
    timeout: Duration,
) -> Result<(StatusCode, Bytes), String> {
    let body_owned = body.map(|(b, ct)| (b, ct.to_string()));
    tokio::time::timeout(timeout, async move {
        if let Some(mut pooled) = pop_pooled_conn(pipe_path) {
            let attempt_body = body_owned
                .as_ref()
                .map(|(b, ct)| (b.clone(), ct.as_str()));
            if let Ok((status, bytes, server_close)) =
                send_on_npipe_sender(&mut pooled, method.clone(), path_and_query, attempt_body).await
            {
                if !server_close {
                    push_pooled_conn(pipe_path, pooled);
                }
                return Ok((status, bytes));
            }
        }

        let mut fresh = open_npipe_http1(pipe_path).await?;
        let fresh_body = body_owned
            .as_ref()
            .map(|(b, ct)| (b.clone(), ct.as_str()));
        let (status, bytes, server_close) =
            send_on_npipe_sender(&mut fresh, method, path_and_query, fresh_body).await?;
        if !server_close {
            push_pooled_conn(pipe_path, fresh);
        }
        Ok((status, bytes))
    })
    .await
    .map_err(|_| {
        format!(
            "Named pipe request timed out after {}s ({})",
            timeout.as_secs(),
            path_and_query
        )
    })?
}

#[cfg(not(windows))]
pub async fn npipe_http_request(
    _pipe_path: &str,
    _method: Method,
    _path_and_query: &str,
    _body: Option<(Bytes, &str)>,
    _timeout: Duration,
) -> Result<(StatusCode, Bytes), String> {
    Err("Windows Named Pipes are only supported on Windows".to_string())
}

#[cfg(windows)]
pub async fn npipe_http_stream(
    pipe_path: &str,
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &str)>,
    connect_timeout: Duration,
) -> Result<
    (
        StatusCode,
        Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>,
    ),
    String,
> {
    let pipe_owned = pipe_path.to_string();
    let pq = path_and_query.to_string();
    let body_owned = body.map(|(b, ct)| (b, ct.to_string()));
    tokio::time::timeout(connect_timeout, async move {
        let client = open_pipe_stream(&pipe_owned).await?;
        let b = body_owned.as_ref().map(|(bytes, ct)| (bytes.clone(), ct.as_str()));
        send_stream_over(client, "npipe", method, &pq, b).await
    })
    .await
    .map_err(|_| "Named pipe stream connect timeout".to_string())?
}

#[cfg(not(windows))]
pub async fn npipe_http_stream(
    _pipe_path: &str,
    _method: Method,
    _path_and_query: &str,
    _body: Option<(Bytes, &str)>,
    _connect_timeout: Duration,
) -> Result<
    (
        StatusCode,
        Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>,
    ),
    String,
> {
    Err("Windows Named Pipes are only supported on Windows".to_string())
}

#[derive(Clone, Debug)]
pub struct OwnedEngineClient {
    pub data_pipe: String,
    pub control_pipe: String,
    pub owner: String,
    pub api_version: String,
    pub bridge: Option<Arc<DirectBridgeSlot>>,
}

impl OwnedEngineClient {
    pub fn new(pipe: &str, owner: &str) -> Self {
        Self {
            data_pipe: pipe.to_string(),
            control_pipe: format!("{}-control", pipe),
            owner: owner.to_string(),
            api_version: "v1.41".to_string(),
            bridge: None,
        }
    }

    pub fn with_bridge(pipe: &str, owner: &str, bridge: Arc<DirectBridgeSlot>) -> Self {
        Self {
            data_pipe: pipe.to_string(),
            control_pipe: format!("{}-control", pipe),
            owner: owner.to_string(),
            api_version: "v1.41".to_string(),
            bridge: Some(bridge),
        }
    }

    fn vpath(&self, rel: &str) -> String {
        format!("/{}/{}", self.api_version, rel.trim_start_matches('/'))
    }

    async fn http_request(
        &self,
        use_control: bool,
        method: Method,
        path_and_query: &str,
        body: Option<(Bytes, &str)>,
        timeout: Duration,
    ) -> Result<(StatusCode, Bytes), String> {
        if let Some(slot) = &self.bridge {
            let bridge = slot
                .get()
                .ok_or_else(|| "Embedded runtime bridge is not running".to_string())?;
            let body_owned = body.map(|(b, ct)| (b, ct.to_string()));
            let pq = path_and_query.to_string();
            return tokio::time::timeout(timeout, async move {
                if let Some(mut pooled) = bridge.pop_pooled_conn(use_control) {
                    let attempt_body = body_owned.as_ref().map(|(b, ct)| (b.clone(), ct.as_str()));
                    if let Ok((status, bytes, server_close)) =
                        send_on_npipe_sender(&mut pooled, method.clone(), &pq, attempt_body).await
                    {
                        if !server_close {
                            bridge.push_pooled_conn(use_control, pooled);
                        }
                        return Ok((status, bytes));
                    }
                }

                let stream = bridge.open_stream(use_control).await?;
                let mut fresh = open_http1_over(stream, "Yamux").await?;
                let fresh_body = body_owned.as_ref().map(|(b, ct)| (b.clone(), ct.as_str()));
                let (status, bytes, server_close) =
                    send_on_npipe_sender(&mut fresh, method, &pq, fresh_body).await?;
                if !server_close {
                    bridge.push_pooled_conn(use_control, fresh);
                }
                Ok((status, bytes))
            })
            .await
            .map_err(|_| {
                format!(
                    "Yamux bridge request timed out after {}s ({})",
                    timeout.as_secs(),
                    path_and_query
                )
            })?;
        }

        let pipe = if use_control {
            &self.control_pipe
        } else {
            &self.data_pipe
        };
        npipe_http_request(pipe, method, path_and_query, body, timeout).await
    }

    async fn http_stream(
        &self,
        use_control: bool,
        method: Method,
        path_and_query: &str,
        body: Option<(Bytes, &str)>,
        connect_timeout: Duration,
    ) -> Result<
        (
            StatusCode,
            Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>,
        ),
        String,
    > {
        if let Some(slot) = &self.bridge {
            let bridge = slot
                .get()
                .ok_or_else(|| "Embedded runtime bridge is not running".to_string())?;
            let pq = path_and_query.to_string();
            let body_owned = body.map(|(b, ct)| (b, ct.to_string()));
            return tokio::time::timeout(connect_timeout, async move {
                let stream = bridge.open_stream(use_control).await?;
                let b = body_owned
                    .as_ref()
                    .map(|(bytes, ct)| (bytes.clone(), ct.as_str()));
                send_stream_over(stream, "Yamux", method, &pq, b).await
            })
            .await
            .map_err(|_| "Yamux stream connect timeout".to_string())?;
        }

        let pipe = if use_control {
            &self.control_pipe
        } else {
            &self.data_pipe
        };
        npipe_http_stream(pipe, method, path_and_query, body, connect_timeout).await
    }

    pub async fn request_json(
        &self,
        use_control: bool,
        method: Method,
        path_and_query: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<(StatusCode, Value), String> {
        let body_bytes = body.map(|v| (Bytes::from(v.to_string()), "application/json"));
        let (status, raw) = self
            .http_request(use_control, method, path_and_query, body_bytes, timeout)
            .await?;
        if raw.is_empty() {
            return Ok((status, Value::Null));
        }
        let parsed = serde_json::from_slice::<Value>(&raw)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&raw).into_owned()));
        Ok((status, parsed))
    }

    pub fn prepare_create_payload(&self, mut payload: Value) -> Value {
        if let Some(obj) = payload.as_object_mut() {
            let mut labels = match obj.get("Labels") {
                Some(Value::Object(m)) => m.clone(),
                _ => Map::new(),
            };
            labels.insert("primigenius.owner".into(), Value::String(self.owner.clone()));
            obj.insert("Labels".into(), Value::Object(labels));

            if let Some(hc) = obj.get_mut("HostConfig").and_then(Value::as_object_mut) {
                if let Some(mounts) = hc.get_mut("Mounts").and_then(Value::as_array_mut) {
                    for m in mounts {
                        if let Some(mobj) = m.as_object_mut() {
                            if mobj.get("Type").and_then(Value::as_str) == Some("bind") {
                                if let Some(src) = mobj.get("Source").and_then(Value::as_str) {
                                    let mapped = wsl_bind_source(src);
                                    mobj.insert("Source".into(), Value::String(mapped));
                                }
                            }
                        }
                    }
                }
                if let Some(binds) = hc.get_mut("Binds").and_then(Value::as_array_mut) {
                    for b in binds {
                        if let Some(s) = b.as_str().map(ToString::to_string) {
                            let bytes = s.as_bytes();
                            if bytes.len() > 2
                                && bytes[1] == b':'
                                && (bytes[2] == b'/' || bytes[2] == b'\\')
                            {
                                if let Some((src_tail, target)) = s[2..].split_once(':') {
                                    let win_src = format!("{}{}", &s[..2], src_tail);
                                    *b = Value::String(format!(
                                        "{}:{}",
                                        wsl_bind_source(&win_src),
                                        target
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        payload
    }

    pub async fn ping_runtime(&self, timeout: Duration) -> Result<Value, String> {
        let (status, val) = self
            .request_json(true, Method::GET, "/primigenius/runtime", None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Engine ping returned status {}: {}", status, val));
        }
        Ok(val)
    }

    pub async fn shutdown_engine(&self, timeout: Duration) -> Result<(), String> {
        let (status, val) = self
            .request_json(true, Method::POST, "/primigenius/shutdown", None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Engine shutdown failed ({}): {}", status, val));
        }
        Ok(())
    }

    /// Invoke an internal `/primigenius/*` control RPC on the embedded engine.
    /// Returns `Ok(None)` on 404/405 so callers can transparently fall back to `run_wsl`
    /// when talking to an older engine binary.
    pub async fn control_rpc(
        &self,
        method: Method,
        path_and_query: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        let (status, val) = self
            .request_json(true, method, path_and_query, body, timeout)
            .await?;
        if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(format!(
                "Engine control RPC {} returned {}: {}",
                path_and_query, status, val
            ));
        }
        Ok(Some(val))
    }

    pub async fn fs_statfs(
        &self,
        path: &str,
        fallback_root: bool,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/fs/statfs",
            Some(json!({ "path": path, "fallback_root": fallback_root })),
            timeout,
        )
        .await
    }

    pub async fn fs_fstrim(&self, path: &str, timeout: Duration) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/fs/fstrim",
            Some(json!({ "path": path })),
            timeout,
        )
        .await
    }

    pub async fn reclaim_memory(
        &self,
        force: bool,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/reclaim-memory",
            Some(json!({ "force": force })),
            timeout,
        )
        .await
    }

    pub async fn scratch_prepare(
        &self,
        identity: &str,
        run_tag: &str,
        min_free_kb: u64,
        skip_df: bool,
        sweep_older_minutes: u64,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/scratch/prepare",
            Some(json!({
                "identity": identity,
                "run_tag": run_tag,
                "min_free_kb": min_free_kb,
                "skip_df": skip_df,
                "sweep_older_minutes": sweep_older_minutes,
            })),
            timeout,
        )
        .await
    }

    pub async fn scratch_cleanup(
        &self,
        identity: &str,
        run_tag: &str,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/scratch/cleanup",
            Some(json!({
                "identity": identity,
                "run_tag": run_tag,
            })),
            timeout,
        )
        .await
    }

    pub async fn rlibs_probe(
        &self,
        mirror_dir: &str,
        fingerprint: &str,
        timeout: Duration,
    ) -> Result<Option<bool>, String> {
        let Some(val) = self
            .control_rpc(
                Method::POST,
                "/primigenius/rlibs/probe",
                Some(json!({
                    "mirror_dir": mirror_dir,
                    "fingerprint": fingerprint,
                })),
                timeout,
            )
            .await?
        else {
            return Ok(None);
        };
        Ok(Some(val.get("hit").and_then(Value::as_bool).unwrap_or(false)))
    }

    pub async fn rlibs_prep(
        &self,
        mirror_dir: &str,
        fingerprint: &str,
        min_free_kb: u64,
        timeout: Duration,
    ) -> Result<Option<Value>, String> {
        self.control_rpc(
            Method::POST,
            "/primigenius/rlibs/prep",
            Some(json!({
                "mirror_dir": mirror_dir,
                "fingerprint": fingerprint,
                "min_free_kb": min_free_kb,
            })),
            timeout,
        )
        .await
    }

    pub async fn rlibs_pre_mutate(
        &self,
        mirror_dir: &str,
        mark_incomplete: bool,
        remove_packages: &[String],
        timeout: Duration,
    ) -> Result<Option<bool>, String> {
        let Some(val) = self
            .control_rpc(
                Method::POST,
                "/primigenius/rlibs/pre-mutate",
                Some(json!({
                    "mirror_dir": mirror_dir,
                    "mark_incomplete": mark_incomplete,
                    "remove_packages": remove_packages,
                })),
                timeout,
            )
            .await?
        else {
            return Ok(None);
        };
        Ok(Some(val.get("ok").and_then(Value::as_bool).unwrap_or(true)))
    }

    pub async fn rlibs_commit(
        &self,
        mirror_dir: &str,
        fingerprint: &str,
        timeout: Duration,
    ) -> Result<Option<bool>, String> {
        let Some(val) = self
            .control_rpc(
                Method::POST,
                "/primigenius/rlibs/commit",
                Some(json!({
                    "mirror_dir": mirror_dir,
                    "fingerprint": fingerprint,
                })),
                timeout,
            )
            .await?
        else {
            return Ok(None);
        };
        Ok(Some(val.get("ok").and_then(Value::as_bool).unwrap_or(true)))
    }

    pub async fn system_info(&self, timeout: Duration) -> Result<Value, String> {
        let (status, val) = self
            .request_json(false, Method::GET, &self.vpath("info"), None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Engine info failed ({}): {}", status, val));
        }
        Ok(val)
    }

    pub async fn system_version(&self, timeout: Duration) -> Result<Value, String> {
        let (status, val) = self
            .request_json(false, Method::GET, &self.vpath("version"), None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Engine version failed ({}): {}", status, val));
        }
        Ok(val)
    }

    pub async fn libpod_json(
        &self,
        libpod_api_ver: &str,
        method: Method,
        rel_path: &str,
        query: &[(&str, &str)],
        timeout: Duration,
    ) -> Result<Value, String> {
        let mut pq = format!("/{}/libpod/{}", libpod_api_ver.trim_start_matches('/'), rel_path.trim_start_matches('/'));
        if !query.is_empty() {
            let qs: String = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(query.iter().copied())
                .finish();
            pq.push('?');
            pq.push_str(&qs);
        }
        let (status, val) = self
            .request_json(true, method, &pq, None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Libpod {} failed ({}): {}", pq, status, val));
        }
        Ok(val)
    }

    pub async fn list_containers(
        &self,
        all: bool,
        filters: Option<&HashMap<&str, Vec<&str>>>,
        timeout: Duration,
    ) -> Result<Vec<Value>, String> {
        let mut pairs: Vec<(String, String)> = vec![("all".into(), if all { "true" } else { "false" }.into())];
        if let Some(f) = filters {
            pairs.push(("filters".into(), json!(f).to_string()));
        }
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .finish();
        let path = format!("{}?{}", self.vpath("containers/json"), qs);
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("List containers failed ({}): {}", status, val));
        }
        Ok(val.as_array().cloned().unwrap_or_default())
    }

    pub async fn inspect_container(&self, cid: &str, timeout: Duration) -> Result<Option<Value>, String> {
        let path = self.vpath(&format!("containers/{}/json", cid));
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, timeout)
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(format!("Inspect container {} failed ({}): {}", cid, status, val));
        }
        Ok(Some(val))
    }

    pub async fn stop_container(&self, cid: &str, timeout_secs: u64) -> Result<(), String> {
        let path = format!("{}?t={}", self.vpath(&format!("containers/{}/stop", cid)), timeout_secs);
        let (status, val) = self
            .request_json(true, Method::POST, &path, None, Duration::from_secs(timeout_secs + 10))
            .await?;
        if status == StatusCode::NOT_FOUND || status == StatusCode::NOT_MODIFIED || status.is_success() {
            return Ok(());
        }
        Err(format!("Stop container {} failed ({}): {}", cid, status, val))
    }

    pub async fn kill_container(&self, cid: &str) -> Result<(), String> {
        let path = self.vpath(&format!("containers/{}/kill", cid));
        let (status, val) = self
            .request_json(true, Method::POST, &path, None, Duration::from_secs(10))
            .await?;
        if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT || status.is_success() {
            return Ok(());
        }
        Err(format!("Kill container {} failed ({}): {}", cid, status, val))
    }

    pub async fn remove_container(&self, cid: &str, force: bool) -> Result<(), String> {
        let path = format!(
            "{}?force={}",
            self.vpath(&format!("containers/{}", cid)),
            if force { "true" } else { "false" }
        );
        let (status, val) = self
            .request_json(false, Method::DELETE, &path, None, Duration::from_secs(15))
            .await?;
        if status == StatusCode::NOT_FOUND || status.is_success() {
            return Ok(());
        }
        Err(format!("Remove container {} failed ({}): {}", cid, status, val))
    }

    pub async fn container_stats_once(&self, cid: &str) -> Result<Option<Value>, String> {
        let path = format!("{}?stream=false", self.vpath(&format!("containers/{}/stats", cid)));
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, Duration::from_secs(10))
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(format!("Container stats failed ({}): {}", status, val));
        }
        Ok(Some(val))
    }

    pub async fn container_stats_stream(
        &self,
        cid: &str,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>, String> {
        let path = format!("{}?stream=true", self.vpath(&format!("containers/{}/stats", cid)));
        let (status, stream) = self
            .http_stream(false, Method::GET, &path, None, Duration::from_secs(5))
            .await?;
        if !status.is_success() {
            return Err(format!("Stats stream failed with status {}", status));
        }
        Ok(stream)
    }

    pub async fn container_logs_stream(
        &self,
        cid: &str,
        follow: bool,
        tail: Option<usize>,
        since: Option<i64>,
        timestamps: bool,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>, String> {
        let mut pairs: Vec<(&str, String)> = vec![
            ("stdout", "true".into()),
            ("stderr", "true".into()),
            ("follow", if follow { "true" } else { "false" }.into()),
            ("timestamps", if timestamps { "true" } else { "false" }.into()),
        ];
        if let Some(t) = tail {
            pairs.push(("tail", t.to_string()));
        }
        if let Some(s) = since {
            pairs.push(("since", s.to_string()));
        }
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(pairs.iter().map(|(k, v)| (*k, v.as_str())))
            .finish();
        let path = format!("{}?{}", self.vpath(&format!("containers/{}/logs", cid)), qs);
        let (status, stream) = self
            .http_stream(false, Method::GET, &path, None, Duration::from_secs(5))
            .await?;
        if !status.is_success() {
            return Err(format!("Container logs stream failed with status {}", status));
        }
        Ok(stream)
    }

    pub async fn events_stream(
        &self,
        since: Option<i64>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>, String> {
        let mut path = self.vpath("events");
        if let Some(s) = since {
            path.push_str(&format!("?since={}", s));
        }
        let (status, stream) = self
            .http_stream(false, Method::GET, &path, None, Duration::from_secs(5))
            .await?;
        if !status.is_success() {
            return Err(format!("Events stream failed with status {}", status));
        }
        Ok(stream)
    }

    pub async fn list_images(&self, all: bool, timeout: Duration) -> Result<Vec<Value>, String> {
        let path = format!("{}?all={}", self.vpath("images/json"), if all { "true" } else { "false" });
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("List images failed ({}): {}", status, val));
        }
        Ok(val.as_array().cloned().unwrap_or_default())
    }

    pub async fn inspect_image(&self, image_ref: &str, timeout: Duration) -> Result<Option<Value>, String> {
        let encoded = url::form_urlencoded::byte_serialize(image_ref.as_bytes()).collect::<String>();
        let path = self.vpath(&format!("images/{}/json", encoded));
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, timeout)
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(format!("Inspect image {} failed ({}): {}", image_ref, status, val));
        }
        Ok(Some(val))
    }

    pub async fn remove_image(&self, image_ref: &str, force: bool) -> Result<(), String> {
        let encoded = url::form_urlencoded::byte_serialize(image_ref.as_bytes()).collect::<String>();
        let path = format!(
            "{}?force={}",
            self.vpath(&format!("images/{}", encoded)),
            if force { "true" } else { "false" }
        );
        let (status, val) = self
            .request_json(false, Method::DELETE, &path, None, Duration::from_secs(30))
            .await?;
        if status == StatusCode::NOT_FOUND || status.is_success() {
            return Ok(());
        }
        Err(format!("Remove image {} failed ({}): {}", image_ref, status, val))
    }

    pub async fn tag_image(&self, src_ref: &str, repo: &str, tag: &str) -> Result<(), String> {
        let encoded = url::form_urlencoded::byte_serialize(src_ref.as_bytes()).collect::<String>();
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("repo", repo)
            .append_pair("tag", tag)
            .finish();
        let path = format!("{}?{}", self.vpath(&format!("images/{}/tag", encoded)), qs);
        let (status, val) = self
            .request_json(false, Method::POST, &path, None, Duration::from_secs(15))
            .await?;
        if !status.is_success() {
            return Err(format!("Tag image failed ({}): {}", status, val));
        }
        Ok(())
    }

    pub async fn pull_image_stream(
        &self,
        from_image: &str,
        tag: Option<&str>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>, String> {
        let qs = {
            let mut ser = form_urlencoded::Serializer::new(String::new());
            ser.append_pair("fromImage", from_image);
            if let Some(t) = tag {
                if !t.is_empty() {
                    ser.append_pair("tag", t);
                }
            }
            ser.finish()
        };
        let path = format!("{}?{}", self.vpath("images/create"), qs);
        let (status, stream) = self
            .http_stream(false, Method::POST, &path, None, Duration::from_secs(30))
            .await?;
        if !status.is_success() {
            return Err(format!("Pull image HTTP status {}", status));
        }
        Ok(stream)
    }

    pub async fn search_images(&self, term: &str, limit: usize) -> Result<Vec<Value>, String> {
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("term", term)
            .append_pair("limit", &limit.to_string())
            .finish();
        let path = format!("{}?{}", self.vpath("images/search"), qs);
        let (status, val) = self
            .request_json(false, Method::GET, &path, None, Duration::from_secs(15))
            .await?;
        if !status.is_success() {
            return Err(format!("Search images failed ({}): {}", status, val));
        }
        Ok(val.as_array().cloned().unwrap_or_default())
    }

    pub async fn create_container(
        &self,
        name: Option<&str>,
        payload: Value,
        timeout: Duration,
    ) -> Result<String, String> {
        let prepared = self.prepare_create_payload(payload);
        let mut path = self.vpath("containers/create");
        if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
            let qs: String = form_urlencoded::Serializer::new(String::new())
                .append_pair("name", n)
                .finish();
            path.push('?');
            path.push_str(&qs);
        }
        let (status, val) = self
            .request_json(false, Method::POST, &path, Some(prepared), timeout)
            .await?;
        if !status.is_success() {
            let msg = val
                .get("message")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| val.to_string());
            return Err(format!("Create container failed ({}): {}", status, msg));
        }
        val.get("Id")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .ok_or_else(|| format!("Create container missing Id: {}", val))
    }

    pub async fn start_container(&self, cid: &str) -> Result<(), String> {
        let path = self.vpath(&format!("containers/{}/start", cid));
        let (status, val) = self
            .request_json(false, Method::POST, &path, None, Duration::from_secs(30))
            .await?;
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            return Ok(());
        }
        Err(format!("Start container {} failed ({}): {}", cid, status, val))
    }

    pub async fn wait_container(&self, cid: &str, timeout: Option<Duration>) -> Result<i64, String> {
        let path = self.vpath(&format!("containers/{}/wait", cid));
        let effective_timeout = timeout.unwrap_or_else(|| Duration::from_secs(86_400));
        let (status, val) = self
            .request_json(false, Method::POST, &path, None, effective_timeout)
            .await?;
        if !status.is_success() {
            return Err(format!("Wait container {} failed ({}): {}", cid, status, val));
        }
        Ok(val.get("StatusCode").and_then(Value::as_i64).unwrap_or(-1))
    }

    pub async fn rename_container(&self, cid: &str, new_name: &str) -> Result<(), String> {
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("name", new_name)
            .finish();
        let path = format!("{}?{}", self.vpath(&format!("containers/{}/rename", cid)), qs);
        let (status, val) = self
            .request_json(false, Method::POST, &path, None, Duration::from_secs(10))
            .await?;
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            return Ok(());
        }
        Err(format!("Rename container {} failed ({}): {}", cid, status, val))
    }

    pub async fn container_logs_once(
        &self,
        cid: &str,
        tail: Option<&str>,
        since: Option<i64>,
        timestamps: bool,
    ) -> Result<Vec<u8>, String> {
        let mut pairs: Vec<(&str, String)> = vec![
            ("stdout", "true".into()),
            ("stderr", "true".into()),
            ("follow", "false".into()),
            ("timestamps", if timestamps { "true" } else { "false" }.into()),
        ];
        if let Some(t) = tail {
            pairs.push(("tail", t.to_string()));
        }
        if let Some(s) = since {
            pairs.push(("since", s.to_string()));
        }
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .extend_pairs(pairs.iter().map(|(k, v)| (*k, v.as_str())))
            .finish();
        let path = format!("{}?{}", self.vpath(&format!("containers/{}/logs", cid)), qs);
        let (status, raw) = self
            .http_request(
                false,
                Method::GET,
                &path,
                None,
                Duration::from_secs(30),
            )
            .await?;
        if !status.is_success() {
            return Err(format!(
                "Container logs {} failed ({}): {}",
                cid,
                status,
                String::from_utf8_lossy(&raw)
            ));
        }
        Ok(raw.to_vec())
    }

    pub async fn load_image_stream(
        &self,
        reader: Box<dyn Read + Send>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let path = self.vpath("images/load");
        if let Some(slot) = &self.bridge {
            let bridge = slot
                .get()
                .ok_or_else(|| "Embedded runtime bridge is not running".to_string())?;
            return tokio::time::timeout(timeout, async move {
                let stream = bridge.open_stream(false).await?;
                load_image_over(stream, "Yamux", &path, reader).await
            })
            .await
            .map_err(|_| format!("load_image timed out after {}s", timeout.as_secs()))?;
        }

        #[cfg(windows)]
        {
            let pipe_path = self.data_pipe.clone();
            tokio::time::timeout(timeout, async move {
                let client = open_pipe_stream(&pipe_path).await?;
                load_image_over(client, "Named pipe", &path, reader).await
            })
            .await
            .map_err(|_| format!("load_image timed out after {}s", timeout.as_secs()))?
        }

        #[cfg(not(windows))]
        {
            let _ = reader;
            Err("Windows Named Pipes are only supported on Windows".to_string())
        }
    }

    pub async fn export_image_to_file(
        &self,
        image_ref: &str,
        dest_path: &Path,
        timeout: Duration,
    ) -> Result<(), String> {
        let encoded = url::form_urlencoded::byte_serialize(image_ref.as_bytes()).collect::<String>();
        let path = self.vpath(&format!("images/{}/get", encoded));
        let (status, mut stream) = self
            .http_stream(false, Method::GET, &path, None, Duration::from_secs(30))
            .await?;
        if !status.is_success() {
            return Err(format!("Export image failed ({})", status));
        }
        let mut out = File::create(dest_path)
            .map_err(|e| format!("Failed to create export target {}: {}", dest_path.display(), e))?;
        let deadline = tokio::time::Instant::now() + timeout;
        while let Some(item) = tokio::time::timeout_at(deadline, stream.next())
            .await
            .map_err(|_| "Export image timed out".to_string())?
        {
            let chunk = item?;
            out.write_all(&chunk)
                .map_err(|e| format!("Write error during export: {}", e))?;
        }
        out.flush().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn build_image_tar(
        &self,
        tar_bytes: Vec<u8>,
        dockerfile: &str,
        tag: &str,
        timeout: Duration,
    ) -> Result<Vec<String>, String> {
        let qs: String = form_urlencoded::Serializer::new(String::new())
            .append_pair("dockerfile", dockerfile)
            .append_pair("t", tag)
            .append_pair("rm", "1")
            .append_pair("pull", "false")
            .finish();
        let path = format!("{}?{}", self.vpath("build"), qs);
        let (status, raw) = self
            .http_request(
                false,
                Method::POST,
                &path,
                Some((Bytes::from(tar_bytes), "application/x-tar")),
                timeout,
            )
            .await?;
        let text = String::from_utf8_lossy(&raw);
        let mut lines = Vec::new();
        for line in text.lines() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(t) {
                if let Some(s) = v.get("stream").and_then(Value::as_str) {
                    let s_trim = s.trim();
                    if !s_trim.is_empty() {
                        lines.push(s_trim.to_string());
                    }
                }
                if let Some(err) = v.get("error").and_then(Value::as_str) {
                    return Err(err.to_string());
                }
            }
        }
        if !status.is_success() {
            return Err(format!("Build image failed ({}): {}", status, text.trim()));
        }
        Ok(lines)
    }
}
