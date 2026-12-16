"""Disk-backed, ordered log history; memory and SSE are views, not the archive."""
import os
import sqlite3
import threading
import time

# Capture monotonic at import time so tests monkeypatching time.monotonic
# globally do not distort background batch-window timing.
_monotonic = time.monotonic


class LogJournal:
    def __init__(self, path, *, fresh_session=False, flush_interval=0.05,
                 batch_size=200, max_pending_bytes=256 * 1024,
                 max_buffer_items=20000, max_buffer_bytes=16 * 1024 * 1024,
                 on_commit=None):
        self.path = path
        self.lock = threading.RLock()
        self.db = None
        self._session_start_seq = None
        self._fresh_session = fresh_session
        self.flush_interval = max(0.0, float(flush_interval))
        self.batch_size = max(1, int(batch_size))
        self.max_pending_bytes = max(1024, int(max_pending_bytes))
        self.max_buffer_items = max(self.batch_size, int(max_buffer_items))
        self.max_buffer_bytes = max(self.max_pending_bytes, int(max_buffer_bytes))
        self._on_commit = on_commit
        # Lock ordering invariant: always acquire self.lock OUTER and
        # self._pending_cond INNER; invoke _notify_commit() outside both locks.
        self._pending_cond = threading.Condition(threading.Lock())
        self._pending = []
        self._pending_bytes = 0
        self._pending_runs = set()
        self._first_pending_at = 0.0
        self._closed = False
        self._flusher_thread = None

    def _notify_commit(self):
        if self._on_commit is not None:
            try:
                self._on_commit()
            except Exception:
                pass

    def _ensure_flusher_locked(self):
        if self._flusher_thread is None or not self._flusher_thread.is_alive():
            self._flusher_thread = threading.Thread(
                target=self._flusher_loop,
                name='log-journal-flusher',
                daemon=True,
            )
            self._flusher_thread.start()

    def _has_pending_for_locked(self, run_id):
        with self._pending_cond:
            if not self._pending:
                return False
            if run_id == '*' or run_id in self._pending_runs:
                return True
            prefix = run_id + '/'
            return any(r.startswith(prefix) for r in self._pending_runs)

    def _drain_pending_locked(self):
        with self._pending_cond:
            if not self._pending:
                return 0
            batch = self._pending
            batch_bytes = self._pending_bytes
            batch_runs = self._pending_runs
            self._pending = []
            self._pending_bytes = 0
            self._pending_runs = set()
            self._first_pending_at = 0.0
        try:
            db = self._connect()
            with db:
                db.executemany(
                    'INSERT INTO events(runId,channel,line,ts) VALUES(?,?,?,?)',
                    batch,
                )
            return len(batch)
        except Exception:
            with self._pending_cond:
                self._pending = batch + self._pending
                self._pending_bytes += batch_bytes
                self._pending_runs.update(batch_runs)
                if self._first_pending_at == 0.0:
                    self._first_pending_at = _monotonic()
            raise

    def drain(self):
        with self.lock:
            committed = self._drain_pending_locked()
        if committed:
            self._notify_commit()
        return committed

    def _flusher_loop(self):
        while True:
            with self._pending_cond:
                while not self._pending and not self._closed:
                    self._pending_cond.wait()
                if self._closed and not self._pending:
                    return
                while (not self._closed
                       and self._pending
                       and len(self._pending) < self.batch_size
                       and self._pending_bytes < self.max_pending_bytes):
                    remaining = (self._first_pending_at + self.flush_interval) - _monotonic()
                    if remaining <= 0:
                        break
                    self._pending_cond.wait(timeout=remaining)
            try:
                self.drain()
            except Exception:
                with self._pending_cond:
                    if self._closed:
                        return
                time.sleep(max(0.01, self.flush_interval))

    def _connect(self):
        if self.db is None:
            os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
            db = sqlite3.connect(self.path, timeout=10, check_same_thread=False)
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA journal_mode=WAL')
            # WAL commits survive process restarts. Checkpoints sync to disk;
            # do not fsync every individual log line (measured to throttle streams).
            # Sudden OS/power failure durability is not claimed between checkpoints.
            db.execute('PRAGMA synchronous=NORMAL')
            db.execute('CREATE TABLE IF NOT EXISTS events ('
                       'seq INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL, '
                       'channel TEXT NOT NULL, line TEXT NOT NULL, ts REAL NOT NULL)')
            db.execute('CREATE INDEX IF NOT EXISTS events_run_seq ON events(runId, seq)')
            db.commit()
            if self._session_start_seq is None:
                if self._fresh_session:
                    # Clear only log records, once per application launch. Keep
                    # sequence IDs monotonic and reuse freed SQLite pages rather
                    # than deleting a database/WAL that may still be open.
                    with db:
                        db.execute('DELETE FROM events')
                self._session_start_seq = db.execute('SELECT COALESCE(MAX(seq),0) FROM events').fetchone()[0]
            self.db = db
        return self.db

    @property
    def session_start_seq(self):
        with self.lock:
            self._connect()
            return self._session_start_seq

    def enqueue(self, run_id, channel, lines, *, immediate=False):
        rows = []
        added_bytes = 0
        for line in lines:
            stamp = time.time()
            text = f'[{channel}] {line}'
            rows.append((run_id, channel, text, stamp))
            added_bytes += len(text)
        if not rows:
            return
        with self._pending_cond:
            was_empty = not self._pending
            if was_empty:
                self._first_pending_at = _monotonic()
            self._pending.extend(rows)
            self._pending_bytes += added_bytes
            self._pending_runs.add(run_id)
            need_sync_drain = bool(
                immediate
                or self._closed
                or self.flush_interval <= 0
                or len(self._pending) >= self.max_buffer_items
                or self._pending_bytes >= self.max_buffer_bytes
            )
            if not need_sync_drain:
                self._ensure_flusher_locked()
                if (was_empty
                        or len(self._pending) >= self.batch_size
                        or self._pending_bytes >= self.max_pending_bytes):
                    self._pending_cond.notify()
        if need_sync_drain:
            self.drain()

    def append(self, run_id, channel, lines):
        events = []
        with self.lock:
            committed_prior = self._drain_pending_locked()
            db = self._connect()
            with db:
                for line in lines:
                    stamp = time.time()
                    text = f'[{channel}] {line}'
                    cursor = db.execute('INSERT INTO events(runId,channel,line,ts) VALUES(?,?,?,?)',
                                        (run_id, channel, text, stamp))
                    events.append(dict(seq=cursor.lastrowid, runId=run_id,
                                       channel=channel, line=text, ts=stamp))
            # Publish only after commit. Disk errors propagate; never silently evict data.
        if committed_prior or events:
            self._notify_commit()
        return events

    def read(self, run_id, after=0, limit=500, until=None, *, drain=True):
        committed = 0
        with self.lock:
            if drain and self._has_pending_for_locked(run_id):
                committed = self._drain_pending_locked()
            db = self._connect()
            sql = 'SELECT * FROM events WHERE seq>?'
            args = [max(0, int(after))]
            if run_id != '*':
                # Slash-delimited child runs share an archive without copying
                # events; the range is literal and uses the runId index.
                sql += ' AND (runId=? OR (runId>=? AND runId<?))'
                args.extend((run_id, run_id + '/', run_id + '0'))
            if until is not None:
                sql += ' AND seq<=?'
                args.append(int(until))
            args.append(max(1, min(1000, int(limit))))
            # Bound page content as well as row count. One unusually long record
            # stays whole; pagination/export must never truncate a user's log.
            page, characters = [], 0
            for row in db.execute(sql + ' ORDER BY seq LIMIT ?', args):
                page.append(dict(row))
                characters += len(row['line'])
                if characters >= 256 * 1024:
                    break
        if committed:
            self._notify_commit()
        return page

    def latest(self, run_id):
        committed = 0
        with self.lock:
            if self._has_pending_for_locked(run_id):
                committed = self._drain_pending_locked()
            db = self._connect()
            if run_id == '*':
                result = db.execute('SELECT COALESCE(MAX(seq),0) FROM events').fetchone()[0]
            else:
                result = db.execute('SELECT COALESCE(MAX(seq),0) FROM events '
                                    'WHERE runId=? OR (runId>=? AND runId<?)',
                                    (run_id, run_id + '/', run_id + '0')).fetchone()[0]
        if committed:
            self._notify_commit()
        return result

    def flush(self):
        committed = 0
        with self.lock:
            committed = self._drain_pending_locked()
            if self.db is not None:
                result = self.db.execute('PRAGMA wal_checkpoint(FULL)').fetchone()
                if result[0]:
                    raise OSError('Log checkpoint is busy; archive was preserved')
        if committed:
            self._notify_commit()

    def close(self):
        flusher = None
        with self._pending_cond:
            self._closed = True
            self._pending_cond.notify_all()
            flusher = self._flusher_thread
            self._flusher_thread = None
        if flusher is not None and flusher is not threading.current_thread():
            flusher.join(timeout=2.0)
        committed = 0
        with self.lock:
            committed = self._drain_pending_locked()
            if self.db is not None:
                result = self.db.execute('PRAGMA wal_checkpoint(FULL)').fetchone()
                if result[0]:
                    raise OSError('Log checkpoint is busy; archive was preserved')
                self.db.close()
                self.db = None
        if committed:
            self._notify_commit()
