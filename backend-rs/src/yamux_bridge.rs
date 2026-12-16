use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::fs;
use std::io;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use bytes::{Buf, BufMut, Bytes, BytesMut};
use http_body_util::combinators::BoxBody;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};

const YAMUX_VERSION: u8 = 0;

const TYPE_DATA: u8 = 0;
const TYPE_WINDOW_UPDATE: u8 = 1;
const TYPE_PING: u8 = 2;
const TYPE_GO_AWAY: u8 = 3;

const FLAG_SYN: u16 = 0x1;
const FLAG_ACK: u16 = 0x2;
const FLAG_FIN: u16 = 0x4;
const FLAG_RST: u16 = 0x8;

/// Matches `runtime/bridge/main.go`: `MaxStreamWindowSize = 256 * 1024`.
pub const INITIAL_STREAM_WINDOW: u32 = 256 * 1024;
const WINDOW_UPDATE_THRESHOLD: u32 = INITIAL_STREAM_WINDOW / 2;
const MAX_DATA_CHUNK: usize = 32 * 1024;
const MAX_INCOMING_FRAME_LEN: usize = 16 * 1024 * 1024;

const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Matches `runtime/bridge/main_windows.go` lane concurrency reservations.
const DATA_LANE_LIMIT: usize = 96;
const CONTROL_LANE_LIMIT: usize = 16;

const POOL_IDLE_TTL: Duration = Duration::from_secs(45);
const POOL_MAX_IDLE_DATA: usize = 4;
const POOL_MAX_IDLE_CONTROL: usize = 2;

pub type BridgeBoxBody = BoxBody<Bytes, Infallible>;

#[derive(Debug)]
struct OutgoingFrame {
    msg_type: u8,
    flags: u16,
    stream_id: u32,
    length: u32,
    payload: Bytes,
}

impl OutgoingFrame {
    fn encode_into(&self, dst: &mut BytesMut) {
        dst.reserve(12 + self.payload.len());
        dst.put_u8(YAMUX_VERSION);
        dst.put_u8(self.msg_type);
        dst.put_u16(self.flags);
        dst.put_u32(self.stream_id);
        dst.put_u32(self.length);
        if !self.payload.is_empty() {
            dst.extend_from_slice(&self.payload);
        }
    }
}

struct StreamInner {
    send_window: u32,
    recv_buf: VecDeque<Bytes>,
    recv_consumed: u32,
    local_fin: bool,
    remote_fin: bool,
    reset: bool,
    read_waker: Option<Waker>,
    write_waker: Option<Waker>,
}

impl StreamInner {
    fn new() -> Self {
        Self {
            send_window: INITIAL_STREAM_WINDOW,
            recv_buf: VecDeque::new(),
            recv_consumed: 0,
            local_fin: false,
            remote_fin: false,
            reset: false,
            read_waker: None,
            write_waker: None,
        }
    }

    fn wake_both(&mut self) {
        if let Some(w) = self.read_waker.take() {
            w.wake();
        }
        if let Some(w) = self.write_waker.take() {
            w.wake();
        }
    }
}

pub struct YamuxSession {
    closed: AtomicBool,
    next_stream_id: AtomicU32,
    next_ping_id: AtomicU32,
    last_ping_ack: AtomicU32,
    ping_notify: Notify,
    high_tx: mpsc::UnboundedSender<OutgoingFrame>,
    low_tx: mpsc::UnboundedSender<OutgoingFrame>,
    streams: Arc<Mutex<HashMap<u32, Arc<Mutex<StreamInner>>>>>,
    data_sem: Arc<Semaphore>,
    control_sem: Arc<Semaphore>,
    last_error: Mutex<String>,
}

impl YamuxSession {
    pub fn new<R, W>(reader: R, writer: W) -> Arc<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (high_tx, high_rx) = mpsc::unbounded_channel();
        let (low_tx, low_rx) = mpsc::unbounded_channel();

        let session = Arc::new(Self {
            closed: AtomicBool::new(false),
            // Client streams use odd IDs starting at 1 per Yamux spec.
            next_stream_id: AtomicU32::new(1),
            next_ping_id: AtomicU32::new(1),
            last_ping_ack: AtomicU32::new(0),
            ping_notify: Notify::new(),
            high_tx,
            low_tx,
            streams: Arc::new(Mutex::new(HashMap::new())),
            data_sem: Arc::new(Semaphore::new(DATA_LANE_LIMIT)),
            control_sem: Arc::new(Semaphore::new(CONTROL_LANE_LIMIT)),
            last_error: Mutex::new(String::new()),
        });

        let w_sess = Arc::clone(&session);
        tokio::spawn(async move {
            w_sess.writer_loop(writer, high_rx, low_rx).await;
        });

        let r_sess = Arc::clone(&session);
        tokio::spawn(async move {
            r_sess.reader_loop(reader).await;
        });

        let k_sess = Arc::clone(&session);
        tokio::spawn(async move {
            k_sess.keepalive_loop().await;
        });

        session
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub fn last_error(&self) -> String {
        self.last_error.lock().unwrap().clone()
    }

    fn close_with_reason(&self, reason: impl Into<String>) {
        let already = self.closed.swap(true, Ordering::AcqRel);
        if !already {
            let msg = reason.into();
            if !msg.is_empty() {
                *self.last_error.lock().unwrap() = msg;
            }
        }
        self.data_sem.close();
        self.control_sem.close();
        self.ping_notify.notify_waiters();

        let drained: Vec<Arc<Mutex<StreamInner>>> = {
            let mut map = self.streams.lock().unwrap();
            map.drain().map(|(_, s)| s).collect()
        };
        for st in drained {
            let mut inner = st.lock().unwrap();
            inner.wake_both();
        }
    }

    pub fn go_away_and_close(&self, reason_code: u32, reason: impl Into<String>) {
        if !self.is_closed() {
            let _ = self.high_tx.send(OutgoingFrame {
                msg_type: TYPE_GO_AWAY,
                flags: 0,
                stream_id: 0,
                length: reason_code,
                payload: Bytes::new(),
            });
        }
        self.close_with_reason(reason);
    }

    pub async fn open_stream(self: &Arc<Self>, use_control: bool) -> Result<YamuxStream, String> {
        if self.is_closed() {
            let err = self.last_error();
            return Err(if err.is_empty() {
                "Yamux bridge session is closed".to_string()
            } else {
                format!("Yamux bridge session is closed: {}", err)
            });
        }

        let sem = if use_control {
            Arc::clone(&self.control_sem)
        } else {
            Arc::clone(&self.data_sem)
        };
        let permit = sem
            .acquire_owned()
            .await
            .map_err(|_| "Yamux bridge session closed while waiting for stream slot".to_string())?;

        if self.is_closed() {
            return Err("Yamux bridge session is closed".to_string());
        }

        let stream_id = self.next_stream_id.fetch_add(2, Ordering::Relaxed);
        let inner = Arc::new(Mutex::new(StreamInner::new()));
        {
            let mut map = self.streams.lock().unwrap();
            if self.is_closed() {
                return Err("Yamux bridge session is closed".to_string());
            }
            map.insert(stream_id, Arc::clone(&inner));
        }

        // Send SYN on high_tx so it always precedes any data-lane writes.
        if self
            .high_tx
            .send(OutgoingFrame {
                msg_type: TYPE_WINDOW_UPDATE,
                flags: FLAG_SYN,
                stream_id,
                length: 0,
                payload: Bytes::new(),
            })
            .is_err()
        {
            self.streams.lock().unwrap().remove(&stream_id);
            return Err("Yamux writer task closed".to_string());
        }

        Ok(YamuxStream {
            session: Arc::clone(self),
            stream_id,
            use_control,
            inner,
            _permit: permit,
        })
    }

    async fn writer_loop<W>(
        self: Arc<Self>,
        mut writer: W,
        mut high_rx: mpsc::UnboundedReceiver<OutgoingFrame>,
        mut low_rx: mpsc::UnboundedReceiver<OutgoingFrame>,
    ) where
        W: AsyncWrite + Unpin,
    {
        let mut out_buf = BytesMut::with_capacity(64 * 1024);

        loop {
            let first = tokio::select! {
                biased;
                frame = high_rx.recv() => {
                    match frame {
                        Some(f) => f,
                        None => break,
                    }
                }
                frame = low_rx.recv() => {
                    match frame {
                        Some(f) => f,
                        None => {
                            if let Some(hf) = high_rx.recv().await {
                                hf
                            } else {
                                break;
                            }
                        }
                    }
                }
            };

            out_buf.clear();
            first.encode_into(&mut out_buf);

            // Coalesce immediately available frames (high priority first) to reduce pipe WriteFile calls.
            while out_buf.len() < 64 * 1024 {
                if let Ok(hf) = high_rx.try_recv() {
                    hf.encode_into(&mut out_buf);
                } else if let Ok(lf) = low_rx.try_recv() {
                    lf.encode_into(&mut out_buf);
                } else {
                    break;
                }
            }

            let res = tokio::time::timeout(WRITE_TIMEOUT, async {
                writer.write_all(&out_buf).await?;
                writer.flush().await
            })
            .await;

            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    self.close_with_reason(format!("Yamux write error: {}", e));
                    return;
                }
                Err(_) => {
                    self.close_with_reason("Yamux write timeout");
                    return;
                }
            }

            if self.is_closed() {
                break;
            }
        }

        self.close_with_reason("Yamux writer channel closed");
    }

    async fn reader_loop<R>(self: Arc<Self>, mut reader: R)
    where
        R: AsyncRead + Unpin,
    {
        let mut hdr = [0u8; 12];
        loop {
            if let Err(e) = reader.read_exact(&mut hdr).await {
                if e.kind() == io::ErrorKind::UnexpectedEof {
                    self.close_with_reason("Yamux remote EOF");
                } else {
                    self.close_with_reason(format!("Yamux read error: {}", e));
                }
                return;
            }

            let version = hdr[0];
            if version != YAMUX_VERSION {
                self.close_with_reason(format!("Invalid Yamux protocol version: {}", version));
                return;
            }
            let msg_type = hdr[1];
            let flags = u16::from_be_bytes([hdr[2], hdr[3]]);
            let stream_id = u32::from_be_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
            let length = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);

            match msg_type {
                TYPE_DATA => {
                    let len = length as usize;
                    if len > MAX_INCOMING_FRAME_LEN {
                        self.close_with_reason(format!("Yamux frame too large: {}", len));
                        return;
                    }
                    let payload = if len > 0 {
                        let mut buf = BytesMut::zeroed(len);
                        if let Err(e) = reader.read_exact(&mut buf).await {
                            self.close_with_reason(format!("Yamux payload read error: {}", e));
                            return;
                        }
                        buf.freeze()
                    } else {
                        Bytes::new()
                    };

                    let stream_opt = self.streams.lock().unwrap().get(&stream_id).cloned();
                    match stream_opt {
                        Some(st) => {
                            let should_remove = {
                                let mut inner = st.lock().unwrap();
                                if !payload.is_empty() {
                                    inner.recv_buf.push_back(payload);
                                }
                                if flags & FLAG_FIN != 0 {
                                    inner.remote_fin = true;
                                }
                                if flags & FLAG_RST != 0 {
                                    inner.reset = true;
                                }
                                inner.wake_both();
                                inner.reset || (inner.local_fin && inner.remote_fin)
                            };
                            if should_remove {
                                self.streams.lock().unwrap().remove(&stream_id);
                            }
                        }
                        None => {
                            if flags & (FLAG_FIN | FLAG_RST) == 0 && stream_id != 0 {
                                let _ = self.high_tx.send(OutgoingFrame {
                                    msg_type: TYPE_WINDOW_UPDATE,
                                    flags: FLAG_RST,
                                    stream_id,
                                    length: 0,
                                    payload: Bytes::new(),
                                });
                            }
                        }
                    }
                }
                TYPE_WINDOW_UPDATE => {
                    if flags & FLAG_SYN != 0 && stream_id != 0 {
                        // Client only expects server-side opens to be rejected unless already known.
                        let known = self.streams.lock().unwrap().contains_key(&stream_id);
                        if !known {
                            let _ = self.high_tx.send(OutgoingFrame {
                                msg_type: TYPE_WINDOW_UPDATE,
                                flags: FLAG_RST,
                                stream_id,
                                length: 0,
                                payload: Bytes::new(),
                            });
                            continue;
                        }
                    }
                    let stream_opt = self.streams.lock().unwrap().get(&stream_id).cloned();
                    if let Some(st) = stream_opt {
                        let should_remove = {
                            let mut inner = st.lock().unwrap();
                            if length > 0 {
                                inner.send_window = inner.send_window.saturating_add(length);
                            }
                            if flags & FLAG_FIN != 0 {
                                inner.remote_fin = true;
                            }
                            if flags & FLAG_RST != 0 {
                                inner.reset = true;
                            }
                            inner.wake_both();
                            inner.reset || (inner.local_fin && inner.remote_fin)
                        };
                        if should_remove {
                            self.streams.lock().unwrap().remove(&stream_id);
                        }
                    }
                }
                TYPE_PING => {
                    if flags & FLAG_SYN != 0 {
                        let _ = self.high_tx.send(OutgoingFrame {
                            msg_type: TYPE_PING,
                            flags: FLAG_ACK,
                            stream_id: 0,
                            length,
                            payload: Bytes::new(),
                        });
                    }
                    if flags & FLAG_ACK != 0 {
                        self.last_ping_ack.store(length, Ordering::Release);
                        self.ping_notify.notify_waiters();
                    }
                }
                TYPE_GO_AWAY => {
                    self.close_with_reason(format!("Yamux remote GoAway code {}", length));
                    return;
                }
                other => {
                    self.close_with_reason(format!("Unknown Yamux message type: {}", other));
                    return;
                }
            }
        }
    }

    async fn keepalive_loop(self: Arc<Self>) {
        loop {
            tokio::time::sleep(KEEPALIVE_INTERVAL).await;
            if self.is_closed() {
                return;
            }
            let ping_id = self.next_ping_id.fetch_add(1, Ordering::Relaxed);
            if self
                .high_tx
                .send(OutgoingFrame {
                    msg_type: TYPE_PING,
                    flags: FLAG_SYN,
                    stream_id: 0,
                    length: ping_id,
                    payload: Bytes::new(),
                })
                .is_err()
            {
                self.close_with_reason("Yamux keepalive send failed");
                return;
            }

            let deadline = tokio::time::Instant::now() + WRITE_TIMEOUT;
            loop {
                if self.is_closed() {
                    return;
                }
                if self.last_ping_ack.load(Ordering::Acquire) == ping_id {
                    break;
                }
                let notified = self.ping_notify.notified();
                if self.last_ping_ack.load(Ordering::Acquire) == ping_id {
                    break;
                }
                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    if self.last_ping_ack.load(Ordering::Acquire) != ping_id {
                        self.close_with_reason("Yamux keepalive ping timeout");
                        return;
                    }
                    break;
                }
            }
        }
    }
}

pub struct YamuxStream {
    session: Arc<YamuxSession>,
    stream_id: u32,
    use_control: bool,
    inner: Arc<Mutex<StreamInner>>,
    _permit: OwnedSemaphorePermit,
}

impl YamuxStream {
    fn send_window_update(&self, delta: u32) {
        if delta == 0 || self.session.is_closed() {
            return;
        }
        let _ = self.session.high_tx.send(OutgoingFrame {
            msg_type: TYPE_WINDOW_UPDATE,
            flags: 0,
            stream_id: self.stream_id,
            length: delta,
            payload: Bytes::new(),
        });
    }
}

impl AsyncRead for YamuxStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }

        let mut window_delta = 0u32;
        let result = {
            let mut inner = self.inner.lock().unwrap();
            let mut copied = 0usize;

            while buf.remaining() > 0 {
                let Some(front) = inner.recv_buf.front_mut() else {
                    break;
                };
                if front.is_empty() {
                    inner.recv_buf.pop_front();
                    continue;
                }
                let take = front.len().min(buf.remaining());
                buf.put_slice(&front[..take]);
                front.advance(take);
                if front.is_empty() {
                    inner.recv_buf.pop_front();
                }
                copied += take;
            }

            if copied > 0 {
                inner.recv_consumed = inner.recv_consumed.saturating_add(copied as u32);
                if inner.recv_consumed >= WINDOW_UPDATE_THRESHOLD && !inner.remote_fin && !inner.reset {
                    window_delta = inner.recv_consumed;
                    inner.recv_consumed = 0;
                }
                Poll::Ready(Ok(()))
            } else if inner.remote_fin {
                Poll::Ready(Ok(()))
            } else if inner.reset {
                Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    "Yamux stream reset",
                )))
            } else if self.session.is_closed() {
                Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "Yamux session closed",
                )))
            } else {
                inner.read_waker = Some(cx.waker().clone());
                Poll::Pending
            }
        };

        if window_delta > 0 {
            self.send_window_update(window_delta);
        }
        result
    }
}

impl AsyncWrite for YamuxStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        if self.session.is_closed() {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Yamux session closed",
            )));
        }

        let chunk = {
            let mut inner = self.inner.lock().unwrap();
            if inner.reset {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    "Yamux stream reset",
                )));
            }
            if inner.local_fin {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "Yamux stream write half closed",
                )));
            }
            if inner.send_window == 0 {
                inner.write_waker = Some(cx.waker().clone());
                return Poll::Pending;
            }
            let n = buf
                .len()
                .min(inner.send_window as usize)
                .min(MAX_DATA_CHUNK);
            inner.send_window -= n as u32;
            Bytes::copy_from_slice(&buf[..n])
        };

        let n = chunk.len();
        let tx = if self.use_control {
            &self.session.high_tx
        } else {
            &self.session.low_tx
        };
        if tx
            .send(OutgoingFrame {
                msg_type: TYPE_DATA,
                flags: 0,
                stream_id: self.stream_id,
                length: n as u32,
                payload: chunk,
            })
            .is_err()
        {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Yamux writer closed",
            )));
        }

        Poll::Ready(Ok(n))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.session.is_closed() {
            Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Yamux session closed",
            )))
        } else {
            Poll::Ready(Ok(()))
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let send_fin = {
            let mut inner = self.inner.lock().unwrap();
            if inner.reset || inner.local_fin {
                false
            } else {
                inner.local_fin = true;
                true
            }
        };
        if send_fin && !self.session.is_closed() {
            // Data-lane streams send FIN on low_tx so it never overtakes pending Data chunks.
            let tx = if self.use_control {
                &self.session.high_tx
            } else {
                &self.session.low_tx
            };
            let _ = tx.send(OutgoingFrame {
                msg_type: TYPE_WINDOW_UPDATE,
                flags: FLAG_FIN,
                stream_id: self.stream_id,
                length: 0,
                payload: Bytes::new(),
            });
        }
        Poll::Ready(Ok(()))
    }
}

impl Drop for YamuxStream {
    fn drop(&mut self) {
        let send_rst = {
            let mut inner = self.inner.lock().unwrap();
            let completed = inner.reset || (inner.local_fin && inner.remote_fin);
            if !completed {
                inner.reset = true;
                true
            } else {
                false
            }
        };
        self.session.streams.lock().unwrap().remove(&self.stream_id);
        if send_rst && !self.session.is_closed() {
            let _ = self.session.high_tx.send(OutgoingFrame {
                msg_type: TYPE_WINDOW_UPDATE,
                flags: FLAG_RST,
                stream_id: self.stream_id,
                length: 0,
                payload: Bytes::new(),
            });
        }
    }
}

#[cfg(windows)]
struct WinJobGuard(isize);

#[cfg(windows)]
impl WinJobGuard {
    fn attach_pid(pid: u32) -> Option<Self> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok_set == 0 {
                CloseHandle(job);
                return None;
            }
            let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc_handle.is_null() {
                CloseHandle(job);
                return None;
            }
            let ok_assign = AssignProcessToJobObject(job, proc_handle);
            CloseHandle(proc_handle);
            if ok_assign == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self(job as isize))
        }
    }
}

#[cfg(windows)]
impl Drop for WinJobGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(
                    self.0 as windows_sys::Win32::Foundation::HANDLE,
                );
            }
        }
    }
}

#[cfg(not(windows))]
struct WinJobGuard;

#[cfg(not(windows))]
impl WinJobGuard {
    fn attach_pid(_pid: u32) -> Option<Self> {
        None
    }
}

struct PooledHttpConn {
    sender: hyper::client::conn::http1::SendRequest<BridgeBoxBody>,
    last_used: Instant,
}

#[derive(Default)]
struct DirectHttpPool {
    data_idle: Vec<PooledHttpConn>,
    control_idle: Vec<PooledHttpConn>,
}

pub struct DirectBridge {
    pub session: Arc<YamuxSession>,
    child: Mutex<Option<Child>>,
    job: Mutex<Option<WinJobGuard>>,
    pool: Mutex<DirectHttpPool>,
}

impl DirectBridge {
    pub fn from_session(session: Arc<YamuxSession>) -> Arc<Self> {
        Arc::new(Self {
            session,
            child: Mutex::new(None),
            job: Mutex::new(None),
            pool: Mutex::new(DirectHttpPool::default()),
        })
    }

    pub fn spawn_wsl(
        wsl_distro_name: &str,
        podman_data_dir: &Path,
        helper_wsl: &str,
        engine_wsl: &str,
        socket: &str,
    ) -> Result<Arc<Self>, String> {
        if wsl_distro_name.trim().is_empty()
            || !helper_wsl.starts_with('/')
            || !engine_wsl.starts_with('/')
            || !socket.starts_with("/run/primigenius/")
        {
            return Err("invalid runtime bridge arguments".to_string());
        }

        fs::create_dir_all(podman_data_dir).map_err(|e| e.to_string())?;
        let log_path = podman_data_dir.join("runtime-bridge.log");
        let log_file = fs::File::create(&log_path).map_err(|e| e.to_string())?;

        let mut cmd = Command::new("wsl.exe");
        cmd.args([
            "-d",
            wsl_distro_name,
            "-u",
            "root",
            "--exec",
            helper_wsl,
            "--socket",
            socket,
            "--engine",
            engine_wsl,
        ]);
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::from(log_file));
        cmd.env("LANG", "C.UTF-8");
        cmd.env("LC_ALL", "C.UTF-8");

        let existing_wslenv = std::env::var("WSLENV").unwrap_or_default();
        let mut forwarded: Vec<String> = existing_wslenv
            .split(':')
            .filter(|v| {
                !v.is_empty() && !matches!(v.split('/').next().unwrap_or(""), "LANG" | "LC_ALL")
            })
            .map(ToString::to_string)
            .collect();
        forwarded.push("LANG".to_string());
        forwarded.push("LC_ALL".to_string());
        cmd.env("WSLENV", forwarded.join(":"));

        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn direct WSL bridge: {}", e))?;

        let job = child.id().and_then(WinJobGuard::attach_pid);
        let child_stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to acquire WSL bridge stdin".to_string())?;
        let child_stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to acquire WSL bridge stdout".to_string())?;

        let session = YamuxSession::new(child_stdout, child_stdin);
        Ok(Arc::new(Self {
            session,
            child: Mutex::new(Some(child)),
            job: Mutex::new(job),
            pool: Mutex::new(DirectHttpPool::default()),
        }))
    }

    pub async fn open_stream(&self, use_control: bool) -> Result<YamuxStream, String> {
        self.session.open_stream(use_control).await
    }

    pub fn pop_pooled_conn(
        &self,
        use_control: bool,
    ) -> Option<hyper::client::conn::http1::SendRequest<BridgeBoxBody>> {
        let mut pool = self.pool.lock().unwrap();
        let entries = if use_control {
            &mut pool.control_idle
        } else {
            &mut pool.data_idle
        };
        entries.retain(|entry| entry.last_used.elapsed() < POOL_IDLE_TTL && !entry.sender.is_closed());
        entries.pop().map(|entry| entry.sender)
    }

    pub fn push_pooled_conn(
        &self,
        use_control: bool,
        sender: hyper::client::conn::http1::SendRequest<BridgeBoxBody>,
    ) {
        if self.session.is_closed() || sender.is_closed() {
            return;
        }
        let max_idle = if use_control {
            POOL_MAX_IDLE_CONTROL
        } else {
            POOL_MAX_IDLE_DATA
        };
        let mut pool = self.pool.lock().unwrap();
        let entries = if use_control {
            &mut pool.control_idle
        } else {
            &mut pool.data_idle
        };
        entries.retain(|entry| entry.last_used.elapsed() < POOL_IDLE_TTL && !entry.sender.is_closed());
        while entries.len() >= max_idle {
            entries.remove(0);
        }
        entries.push(PooledHttpConn {
            sender,
            last_used: Instant::now(),
        });
    }

    pub fn clear_pool(&self) {
        let mut pool = self.pool.lock().unwrap();
        pool.data_idle.clear();
        pool.control_idle.clear();
    }

    pub fn has_exited(&self) -> bool {
        if self.session.is_closed() {
            return true;
        }
        let mut child_guard = self.child.lock().unwrap();
        if let Some(child) = child_guard.as_mut() {
            if let Ok(Some(_)) = child.try_wait() {
                drop(child_guard);
                self.session.close_with_reason("WSL bridge process exited");
                return true;
            }
        }
        false
    }

    pub fn shutdown(&self) {
        self.clear_pool();
        self.session.go_away_and_close(0, "Bridge shutdown");
        let child_opt = self.child.lock().unwrap().take();
        if let Some(mut child) = child_opt {
            let _ = child.start_kill();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                });
            }
        }
        let _ = self.job.lock().unwrap().take();
    }
}

impl Drop for DirectBridge {
    fn drop(&mut self) {
        self.session.close_with_reason("DirectBridge dropped");
        if let Some(mut child) = self.child.get_mut().unwrap().take() {
            let _ = child.start_kill();
        }
    }
}

#[derive(Default)]
pub struct DirectBridgeSlot {
    inner: Mutex<Option<Arc<DirectBridge>>>,
}

impl std::fmt::Debug for DirectBridgeSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let active = self.inner.lock().unwrap().is_some();
        f.debug_struct("DirectBridgeSlot")
            .field("active", &active)
            .finish()
    }
}

impl DirectBridgeSlot {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn get(&self) -> Option<Arc<DirectBridge>> {
        self.inner.lock().unwrap().clone()
    }

    pub fn replace(&self, bridge: Arc<DirectBridge>) {
        let old = self.inner.lock().unwrap().replace(bridge);
        if let Some(prev) = old {
            prev.shutdown();
        }
    }

    pub fn clear_and_shutdown(&self) {
        let old = self.inner.lock().unwrap().take();
        if let Some(prev) = old {
            prev.shutdown();
        }
    }

    pub fn is_exited(&self) -> bool {
        let maybe = self.inner.lock().unwrap().clone();
        match maybe {
            Some(bridge) => bridge.has_exited(),
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::npipe_docker::OwnedEngineClient;
    use axum::{
        body::Bytes as AxumBytes,
        routing::{get, post},
        Json, Router,
    };
    use hyper_util::rt::TokioIo;
    use serde_json::json;

    async fn write_frame<W: AsyncWrite + Unpin>(
        w: &mut W,
        msg_type: u8,
        flags: u16,
        stream_id: u32,
        length: u32,
        payload: &[u8],
    ) {
        let mut buf = Vec::with_capacity(12 + payload.len());
        buf.push(YAMUX_VERSION);
        buf.push(msg_type);
        buf.extend_from_slice(&flags.to_be_bytes());
        buf.extend_from_slice(&stream_id.to_be_bytes());
        buf.extend_from_slice(&length.to_be_bytes());
        buf.extend_from_slice(payload);
        w.write_all(&buf).await.unwrap();
        w.flush().await.unwrap();
    }

    /// Minimal HashiCorp-compatible Yamux v0 server over `tokio::io::duplex` for protocol tests.
    fn spawn_mock_yamux_http_server(
        app: Router,
    ) -> (
        Arc<DirectBridgeSlot>,
        Arc<AtomicU32>,
        Arc<AtomicU32>,
        tokio::task::JoinHandle<()>,
    ) {
        let (client_io, server_io) = tokio::io::duplex(512 * 1024);
        let (client_read, client_write) = tokio::io::split(client_io);
        let session = YamuxSession::new(client_read, client_write);
        let bridge = DirectBridge::from_session(session);
        let slot = DirectBridgeSlot::new();
        slot.replace(bridge);

        let accepted_streams = Arc::new(AtomicU32::new(0));
        let ping_acks_seen = Arc::new(AtomicU32::new(0));
        let rst_seen = Arc::new(AtomicU32::new(0));
        let accepted_c = Arc::clone(&accepted_streams);
        let ping_c = Arc::clone(&ping_acks_seen);
        let rst_c = Arc::clone(&rst_seen);

        // Reuse `YamuxSession` semantics on server side with a mock reader/writer driving HTTP/1.1.
        let handle = tokio::spawn(async move {
            let (mut srv_read, srv_write) = tokio::io::split(server_io);
            let srv_write = Arc::new(tokio::sync::Mutex::new(srv_write));
            let srv_streams: Arc<Mutex<HashMap<u32, Arc<Mutex<StreamInner>>>>> =
                Arc::new(Mutex::new(HashMap::new()));

            let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingFrame>();
            let write_arc = Arc::clone(&srv_write);
            tokio::spawn(async move {
                let mut buf = BytesMut::with_capacity(64 * 1024);
                while let Some(frame) = out_rx.recv().await {
                    buf.clear();
                    frame.encode_into(&mut buf);
                    let mut w = write_arc.lock().await;
                    if w.write_all(&buf).await.is_err() {
                        break;
                    }
                    let _ = w.flush().await;
                }
            });

            // Also send an initial server Ping(SYN, 777) to verify client replies Ping(ACK, 777).
            let _ = out_tx.send(OutgoingFrame {
                msg_type: TYPE_PING,
                flags: FLAG_SYN,
                stream_id: 0,
                length: 777,
                payload: Bytes::new(),
            });

            let mut hdr = [0u8; 12];
            while srv_read.read_exact(&mut hdr).await.is_ok() {
                let msg_type = hdr[1];
                let flags = u16::from_be_bytes([hdr[2], hdr[3]]);
                let stream_id = u32::from_be_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
                let length = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);

                match msg_type {
                    TYPE_PING => {
                        if flags & FLAG_ACK != 0 && length == 777 {
                            ping_c.fetch_add(1, Ordering::SeqCst);
                        } else if flags & FLAG_SYN != 0 {
                            let _ = out_tx.send(OutgoingFrame {
                                msg_type: TYPE_PING,
                                flags: FLAG_ACK,
                                stream_id: 0,
                                length,
                                payload: Bytes::new(),
                            });
                        }
                    }
                    TYPE_GO_AWAY => break,
                    TYPE_WINDOW_UPDATE | TYPE_DATA => {
                        let payload = if msg_type == TYPE_DATA && length > 0 {
                            let mut b = BytesMut::zeroed(length as usize);
                            if srv_read.read_exact(&mut b).await.is_err() {
                                break;
                            }
                            b.freeze()
                        } else {
                            Bytes::new()
                        };

                        if flags & FLAG_SYN != 0 && stream_id != 0 {
                            accepted_c.fetch_add(1, Ordering::SeqCst);
                            let inner = Arc::new(Mutex::new(StreamInner::new()));
                            srv_streams.lock().unwrap().insert(stream_id, Arc::clone(&inner));
                            let _ = out_tx.send(OutgoingFrame {
                                msg_type: TYPE_WINDOW_UPDATE,
                                flags: FLAG_ACK,
                                stream_id,
                                length: 0,
                                payload: Bytes::new(),
                            });
                            let stream = MockServerStream {
                                stream_id,
                                inner: Arc::clone(&inner),
                                out_tx: out_tx.clone(),
                                streams: Arc::clone(&srv_streams),
                            };
                            let app_c = app.clone();
                            tokio::spawn(async move {
                                let io = TokioIo::new(stream);
                                let svc = hyper::service::service_fn(move |req| {
                                    let mut a = app_c.clone();
                                    async move { tower::Service::call(&mut a, req).await }
                                });
                                let _ = hyper::server::conn::http1::Builder::new()
                                    .keep_alive(true)
                                    .serve_connection(io, svc)
                                    .await;
                            });
                        }

                        let st_opt = srv_streams.lock().unwrap().get(&stream_id).cloned();
                        if let Some(st) = st_opt {
                            let mut inner = st.lock().unwrap();
                            if !payload.is_empty() {
                                inner.recv_buf.push_back(payload);
                            }
                            if msg_type == TYPE_WINDOW_UPDATE && length > 0 {
                                inner.send_window = inner.send_window.saturating_add(length);
                            }
                            if flags & FLAG_FIN != 0 {
                                inner.remote_fin = true;
                            }
                            if flags & FLAG_RST != 0 {
                                inner.reset = true;
                                rst_c.fetch_add(1, Ordering::SeqCst);
                            }
                            inner.wake_both();
                        }
                    }
                    _ => break,
                }
            }
        });

        (slot, accepted_streams, ping_acks_seen, handle)
    }

    struct MockServerStream {
        stream_id: u32,
        inner: Arc<Mutex<StreamInner>>,
        out_tx: mpsc::UnboundedSender<OutgoingFrame>,
        streams: Arc<Mutex<HashMap<u32, Arc<Mutex<StreamInner>>>>>,
    }

    impl AsyncRead for MockServerStream {
        fn poll_read(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            let mut window_delta = 0u32;
            let res = {
                let mut inner = self.inner.lock().unwrap();
                let mut copied = 0usize;
                while buf.remaining() > 0 {
                    let Some(front) = inner.recv_buf.front_mut() else {
                        break;
                    };
                    if front.is_empty() {
                        inner.recv_buf.pop_front();
                        continue;
                    }
                    let take = front.len().min(buf.remaining());
                    buf.put_slice(&front[..take]);
                    front.advance(take);
                    if front.is_empty() {
                        inner.recv_buf.pop_front();
                    }
                    copied += take;
                }
                if copied > 0 {
                    inner.recv_consumed = inner.recv_consumed.saturating_add(copied as u32);
                    if inner.recv_consumed >= WINDOW_UPDATE_THRESHOLD && !inner.remote_fin && !inner.reset {
                        window_delta = inner.recv_consumed;
                        inner.recv_consumed = 0;
                    }
                    Poll::Ready(Ok(()))
                } else if inner.remote_fin {
                    Poll::Ready(Ok(()))
                } else if inner.reset {
                    Poll::Ready(Err(io::Error::new(io::ErrorKind::ConnectionReset, "reset")))
                } else {
                    inner.read_waker = Some(cx.waker().clone());
                    Poll::Pending
                }
            };
            if window_delta > 0 {
                let _ = self.out_tx.send(OutgoingFrame {
                    msg_type: TYPE_WINDOW_UPDATE,
                    flags: 0,
                    stream_id: self.stream_id,
                    length: window_delta,
                    payload: Bytes::new(),
                });
            }
            res
        }
    }

    impl AsyncWrite for MockServerStream {
        fn poll_write(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            if buf.is_empty() {
                return Poll::Ready(Ok(0));
            }
            let chunk = {
                let mut inner = self.inner.lock().unwrap();
                if inner.reset || inner.local_fin {
                    return Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed")));
                }
                if inner.send_window == 0 {
                    inner.write_waker = Some(cx.waker().clone());
                    return Poll::Pending;
                }
                let n = buf
                    .len()
                    .min(inner.send_window as usize)
                    .min(MAX_DATA_CHUNK);
                inner.send_window -= n as u32;
                Bytes::copy_from_slice(&buf[..n])
            };
            let n = chunk.len();
            let _ = self.out_tx.send(OutgoingFrame {
                msg_type: TYPE_DATA,
                flags: 0,
                stream_id: self.stream_id,
                length: n as u32,
                payload: chunk,
            });
            Poll::Ready(Ok(n))
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            let mut inner = self.inner.lock().unwrap();
            if !inner.local_fin && !inner.reset {
                inner.local_fin = true;
                let _ = self.out_tx.send(OutgoingFrame {
                    msg_type: TYPE_WINDOW_UPDATE,
                    flags: FLAG_FIN,
                    stream_id: self.stream_id,
                    length: 0,
                    payload: Bytes::new(),
                });
            }
            Poll::Ready(Ok(()))
        }
    }

    impl Drop for MockServerStream {
        fn drop(&mut self) {
            self.streams.lock().unwrap().remove(&self.stream_id);
        }
    }

    #[tokio::test]
    async fn test_yamux_http_roundtrip_and_keepalive_reuse() {
        let app = Router::new()
            .route(
                "/primigenius/runtime",
                get(|| async { Json(json!({"engine": "primigenius-libpod", "version": "5.8.2"})) }),
            )
            .route(
                "/primigenius/fs/statfs",
                post(|| async { Json(json!({"avail_kb": 123456})) }),
            );

        let (slot, accepted_streams, ping_acks, srv_handle) = spawn_mock_yamux_http_server(app);
        let client =
            OwnedEngineClient::with_bridge(r"\\.\pipe\unused-in-direct", "owner-yamux", Arc::clone(&slot));

        let ping1 = client.ping_runtime(Duration::from_secs(3)).await.unwrap();
        assert_eq!(ping1["engine"], "primigenius-libpod");

        // Second control request reuses the pooled keep-alive HTTP/1.1 connection -> still 1 Yamux stream!
        let stat = client
            .fs_statfs("/", false, Duration::from_secs(3))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stat["avail_kb"], 123456);

        // Unregistered RPC -> 404 maps to Ok(None).
        let fstrim = client.fs_fstrim("/", Duration::from_secs(3)).await.unwrap();
        assert!(fstrim.is_none());

        assert_eq!(accepted_streams.load(Ordering::SeqCst), 1);
        assert!(ping_acks.load(Ordering::SeqCst) >= 1);

        slot.clear_and_shutdown();
        let _ = tokio::time::timeout(Duration::from_secs(2), srv_handle).await;
    }

    #[tokio::test]
    async fn test_yamux_large_payload_flow_control() {
        // 1 MiB > 4x INITIAL_STREAM_WINDOW (256 KiB): exercises WindowUpdate in BOTH directions.
        let app = Router::new().route(
            "/v1.41/build",
            post(|body: AxumBytes| async move {
                let mut out = String::new();
                let line = json!({ "stream": format!("echo_len={}", body.len()), "pad": "x".repeat(4096) }).to_string();
                for _ in 0..300 {
                    out.push_str(&line);
                    out.push('\n');
                }
                out
            }),
        );

        let (slot, _accepted, _pings, srv_handle) = spawn_mock_yamux_http_server(app);
        let client =
            OwnedEngineClient::with_bridge(r"\\.\pipe\unused-in-direct", "owner-flow", Arc::clone(&slot));

        let big_upload = vec![b'A'; 1024 * 1024];
        let lines = client
            .build_image_tar(big_upload, "Dockerfile", "test:latest", Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(lines.len(), 300);
        assert_eq!(lines[0], "echo_len=1048576");

        slot.clear_and_shutdown();
        let _ = tokio::time::timeout(Duration::from_secs(2), srv_handle).await;
    }

    #[tokio::test]
    async fn test_yamux_server_ping_pong_and_stream_rst() {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_io);
        let session = YamuxSession::new(client_read, client_write);

        let (mut srv_read, mut srv_write) = tokio::io::split(server_io);

        // Server sends Ping(SYN, 4242) -> client must ACK 4242.
        write_frame(&mut srv_write, TYPE_PING, FLAG_SYN, 0, 4242, &[]).await;

        let mut hdr = [0u8; 12];
        srv_read.read_exact(&mut hdr).await.unwrap();
        assert_eq!(hdr[1], TYPE_PING);
        assert_eq!(u16::from_be_bytes([hdr[2], hdr[3]]), FLAG_ACK);
        assert_eq!(u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]), 4242);

        // Open a stream and drop it before FIN -> client must emit SYN then RST.
        {
            let _stream = session.open_stream(false).await.unwrap();
        }
        let mut saw_syn = false;
        let mut saw_rst = false;
        for _ in 0..2 {
            srv_read.read_exact(&mut hdr).await.unwrap();
            let flags = u16::from_be_bytes([hdr[2], hdr[3]]);
            if flags & FLAG_SYN != 0 {
                saw_syn = true;
            }
            if flags & FLAG_RST != 0 {
                saw_rst = true;
            }
        }
        assert!(saw_syn && saw_rst);
    }

    #[tokio::test]
    async fn test_yamux_goaway_and_shutdown_unblocks_streams() {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_io);
        let session = YamuxSession::new(client_read, client_write);
        let bridge = DirectBridge::from_session(Arc::clone(&session));

        let mut stream = bridge.open_stream(false).await.unwrap();
        let (_srv_read, mut srv_write) = tokio::io::split(server_io);

        let reader_task = tokio::spawn(async move {
            let mut buf = [0u8; 64];
            stream.read(&mut buf).await
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        write_frame(&mut srv_write, TYPE_GO_AWAY, 0, 0, 0, &[]).await;

        let read_res = tokio::time::timeout(Duration::from_secs(2), reader_task)
            .await
            .unwrap()
            .unwrap();
        assert!(read_res.is_err());
        assert!(bridge.has_exited());
        assert!(bridge.open_stream(true).await.is_err());
    }
}
