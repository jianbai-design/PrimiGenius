"""Persistent analysis task registry, concurrency queue, and failed-sample resume support."""

import copy
import json
import os
import threading
import time
from resource_state import PersistentRegistry

CHECKPOINT_FILENAME = '.primigenius_run_state.json'
DEFAULT_MAX_CONCURRENT_ANALYSES = 2


def _default_max_concurrent():
    raw = os.environ.get('PRIMIGENIUS_MAX_CONCURRENT_ANALYSES', '').strip()
    if raw.isdigit():
        return max(1, min(8, int(raw)))
    return DEFAULT_MAX_CONCURRENT_ANALYSES


def read_output_checkpoint(out_dir, plugin_id=None):
    """Read per-output-directory batch execution checkpoint if available."""
    if not out_dir or not os.path.isdir(out_dir):
        return {}
    cpath = os.path.join(out_dir, CHECKPOINT_FILENAME)
    if not os.path.isfile(cpath):
        return {}
    try:
        with open(cpath, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {}
        if plugin_id and data.get('plugin_id') and data.get('plugin_id') != plugin_id:
            return {}
        return data
    except Exception:
        return {}


def write_output_checkpoint(out_dir, payload):
    """Atomically write per-output-directory batch execution checkpoint."""
    if not out_dir or not os.path.isdir(out_dir):
        return
    cpath = os.path.join(out_dir, CHECKPOINT_FILENAME)
    tmp_path = cpath + '.tmp'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, cpath)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


class AnalysisTaskManager:
    """Manages persistent analysis job state, concurrency throttling, and batch resume."""

    def __init__(self, state_database, is_cancelled_fn=None, log_fn=None):
        self.registry = PersistentRegistry(
            state_database, 'analysis-tasks', capacity=512, jobs=True
        )
        self._is_cancelled = is_cancelled_fn or (lambda _run_id: False)
        self._log = log_fn or (lambda _msg: None)
        self._cond = threading.Condition(threading.RLock())
        self._max_concurrent = _default_max_concurrent()
        self._running_ids = set()
        self._queued_ids = []

    @property
    def max_concurrent(self):
        with self._cond:
            return self._max_concurrent

    def set_max_concurrent(self, limit):
        try:
            parsed = int(limit)
        except (ValueError, TypeError):
            raise ValueError('max_concurrent must be an integer between 1 and 8')
        if parsed < 1 or parsed > 8:
            raise ValueError('max_concurrent must be between 1 and 8')
        with self._cond:
            self._max_concurrent = parsed
            self._cond.notify_all()
            return self._max_concurrent

    def queue_snapshot(self):
        with self._cond:
            return {
                'max_concurrent': self._max_concurrent,
                'running_count': len(self._running_ids),
                'queued_count': len(self._queued_ids),
                'running_ids': list(self._running_ids),
                'queued_ids': list(self._queued_ids),
            }

    def notify_cancelled(self, run_id=None):
        with self._cond:
            self._cond.notify_all()

    def register_job(
        self,
        run_id,
        *,
        plugin_id,
        plugin_name='',
        kind='linux',
        execution_mode='loop',
        out_dir='',
        total_tasks=1,
        request_payload=None,
        resumed_from=None,
    ):
        if not run_id:
            return None
        now = time.time()
        safe_payload = copy.deepcopy(request_payload) if isinstance(request_payload, dict) else {}
        record = {
            'run_id': str(run_id),
            'plugin_id': str(plugin_id or ''),
            'plugin_name': str(plugin_name or plugin_id or ''),
            'kind': str(kind or 'linux'),
            'execution_mode': str(execution_mode or 'loop'),
            'out_dir': str(out_dir or ''),
            'status': 'pending',
            'created_at': now,
            'started_at': None,
            'finished_at': None,
            'total_tasks': int(total_tasks or 1),
            'completed_tasks': 0,
            'completed_samples': [],
            'failed_samples': [],
            'skipped_samples': [],
            'current_sample': '',
            'message': '',
            'resumed_from': str(resumed_from or ''),
            'request_payload': safe_payload,
        }
        self.registry[str(run_id)] = record
        return self.registry[str(run_id)]

    def update_job(self, run_id, **fields):
        if not run_id:
            return None
        key = str(run_id)
        try:
            rec = self.registry[key]
            rec.update(**fields)
            return rec
        except KeyError:
            return None

    def record_sample_progress(
        self,
        run_id,
        *,
        out_dir=None,
        plugin_id=None,
        current_sample='',
        completed_sample=None,
        failed_sample=None,
        skipped_sample=None,
    ):
        if not run_id:
            return
        key = str(run_id)
        try:
            rec = self.registry[key]
        except KeyError:
            return
        completed = list(rec.get('completed_samples') or [])
        failed = list(rec.get('failed_samples') or [])
        skipped = list(rec.get('skipped_samples') or [])

        if completed_sample and completed_sample not in completed:
            completed.append(completed_sample)
            if completed_sample in failed:
                failed.remove(completed_sample)
        if failed_sample and failed_sample not in failed:
            failed.append(failed_sample)
        if skipped_sample and skipped_sample not in skipped:
            skipped.append(skipped_sample)

        rec.update(
            current_sample=str(current_sample or ''),
            completed_tasks=len(completed),
            completed_samples=completed,
            failed_samples=failed,
            skipped_samples=skipped,
        )
        target_dir = out_dir or rec.get('out_dir')
        if target_dir:
            write_output_checkpoint(
                target_dir,
                {
                    'run_id': key,
                    'plugin_id': str(plugin_id or rec.get('plugin_id') or ''),
                    'updated_at': time.time(),
                    'completed_samples': completed,
                    'failed_samples': failed,
                    'skipped_samples': skipped,
                },
            )

    def acquire_slot(self, run_id):
        """Wait for an execution slot according to `max_concurrent`.
        Returns False if the run was cancelled while queued, True when slot acquired.
        """
        key = str(run_id or '')
        with self._cond:
            if self._is_cancelled(key):
                self.update_job(key, status='cancelled', finished_at=time.time(), message='任务在排队阶段已取消')
                return False

            if len(self._running_ids) >= self._max_concurrent and key not in self._running_ids:
                if key not in self._queued_ids:
                    self._queued_ids.append(key)
                pos = self._queued_ids.index(key) + 1
                self.update_job(key, status='queued', message=f'排队等待中 (队列位置 #{pos})')
                self._log(
                    f'[QUEUE] 任务已进入排队队列（位置 #{pos}，当前并发 {len(self._running_ids)}/{self._max_concurrent}）...'
                )

            while len(self._running_ids) >= self._max_concurrent and key not in self._running_ids:
                if self._is_cancelled(key):
                    if key in self._queued_ids:
                        self._queued_ids.remove(key)
                    self.update_job(key, status='cancelled', finished_at=time.time(), message='任务在排队阶段已取消')
                    self._cond.notify_all()
                    return False
                self._cond.wait(timeout=0.5)

            if key in self._queued_ids:
                self._queued_ids.remove(key)
            if self._is_cancelled(key):
                self.update_job(key, status='cancelled', finished_at=time.time(), message='任务在启动前已取消')
                self._cond.notify_all()
                return False

            self._running_ids.add(key)
            self.update_job(key, status='running', started_at=time.time(), message='')
            return True

    def release_slot(self, run_id):
        key = str(run_id or '')
        with self._cond:
            self._running_ids.discard(key)
            if key in self._queued_ids:
                self._queued_ids.remove(key)
            self._cond.notify_all()

    def finish_job(self, run_id, *, status, message='', out_dir=None, extra=None):
        if not run_id:
            return None
        key = str(run_id)
        updates = {
            'status': str(status),
            'finished_at': time.time(),
            'current_sample': '',
            'message': str(message or ''),
        }
        if out_dir:
            updates['out_dir'] = str(out_dir)
        if isinstance(extra, dict):
            updates.update(extra)
        rec = self.update_job(key, **updates)
        if rec and rec.get('out_dir'):
            write_output_checkpoint(
                rec['out_dir'],
                {
                    'run_id': key,
                    'plugin_id': rec.get('plugin_id', ''),
                    'status': status,
                    'updated_at': time.time(),
                    'completed_samples': list(rec.get('completed_samples') or []),
                    'failed_samples': list(rec.get('failed_samples') or []),
                    'skipped_samples': list(rec.get('skipped_samples') or []),
                },
            )
        return rec

    def get_job(self, run_id):
        if not run_id:
            return None
        try:
            return dict(self.registry[str(run_id)])
        except KeyError:
            return None

    def list_jobs(self, limit=50):
        items = []
        for key in list(self.registry):
            try:
                rec = dict(self.registry[key])
                items.append(rec)
            except KeyError:
                continue
        items.sort(key=lambda r: float(r.get('created_at') or 0), reverse=True)
        return items[: max(1, min(200, int(limit or 50)))]

    def resolve_completed_samples_for_resume(self, *, resume_from_run_id=None, out_dir=None, plugin_id=None):
        """Return set of sample names already completed in a prior run or output checkpoint."""
        completed = set()
        if resume_from_run_id:
            prior = self.get_job(resume_from_run_id)
            if prior:
                completed.update(str(s) for s in (prior.get('completed_samples') or []) if s)
                if not out_dir and prior.get('out_dir'):
                    out_dir = prior.get('out_dir')
        if out_dir:
            chk = read_output_checkpoint(out_dir, plugin_id=plugin_id)
            completed.update(str(s) for s in (chk.get('completed_samples') or []) if s)
        return completed
