use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tokio::sync::Notify;

use crate::state_db::{PersistentRegistry, StateDatabase};

pub const CHECKPOINT_FILENAME: &str = ".primigenius_run_state.json";
pub const DEFAULT_MAX_CONCURRENT_ANALYSES: usize = 2;

fn default_max_concurrent() -> usize {
    std::env::var("PRIMIGENIUS_MAX_CONCURRENT_ANALYSES")
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .map(|n| n.clamp(1, 8))
        .unwrap_or(DEFAULT_MAX_CONCURRENT_ANALYSES)
}

fn unix_now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

pub fn read_output_checkpoint(out_dir: &Path, plugin_id: Option<&str>) -> Value {
    if !out_dir.is_dir() {
        return json!({});
    }
    let cpath = out_dir.join(CHECKPOINT_FILENAME);
    let Ok(raw) = fs::read_to_string(&cpath) else {
        return json!({});
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return json!({});
    };
    if !val.is_object() {
        return json!({});
    }
    if let Some(pid) = plugin_id {
        if let Some(found) = val.get("plugin_id").and_then(Value::as_str) {
            if !found.is_empty() && found != pid {
                return json!({});
            }
        }
    }
    val
}

pub fn write_output_checkpoint(out_dir: &Path, payload: &Value) {
    if !out_dir.is_dir() {
        return;
    }
    let cpath = out_dir.join(CHECKPOINT_FILENAME);
    let tmp_path = out_dir.join(format!("{}.tmp", CHECKPOINT_FILENAME));
    if let Ok(text) = serde_json::to_string_pretty(payload) {
        if fs::write(&tmp_path, text).is_ok() {
            if fs::rename(&tmp_path, &cpath).is_err() {
                let _ = fs::remove_file(&cpath);
                let _ = fs::rename(&tmp_path, &cpath);
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
}

struct QueueCoord {
    max_concurrent: usize,
    running_ids: HashSet<String>,
    queued_ids: VecDeque<String>,
}

pub struct AnalysisTaskManager {
    pub registry: Arc<PersistentRegistry>,
    coord: Mutex<QueueCoord>,
    notify: Notify,
    log_fn: Arc<dyn Fn(&str) + Send + Sync>,
}

impl AnalysisTaskManager {
    pub fn new(db: Arc<StateDatabase>, log_fn: Arc<dyn Fn(&str) + Send + Sync>) -> Arc<Self> {
        let registry = PersistentRegistry::new(db, "analysis-tasks", 512, true);
        Arc::new(Self {
            registry,
            coord: Mutex::new(QueueCoord {
                max_concurrent: default_max_concurrent(),
                running_ids: HashSet::new(),
                queued_ids: VecDeque::new(),
            }),
            notify: Notify::new(),
            log_fn,
        })
    }

    pub fn set_max_concurrent(&self, limit: i64) -> Result<usize, String> {
        if !(1..=8).contains(&limit) {
            return Err("max_concurrent must be between 1 and 8".to_string());
        }
        let parsed = limit as usize;
        {
            let mut g = self.coord.lock().unwrap();
            g.max_concurrent = parsed;
        }
        self.notify.notify_waiters();
        Ok(parsed)
    }

    pub fn queue_snapshot(&self) -> Value {
        let g = self.coord.lock().unwrap();
        let running: Vec<String> = g.running_ids.iter().cloned().collect();
        let queued: Vec<String> = g.queued_ids.iter().cloned().collect();
        json!({
            "max_concurrent": g.max_concurrent,
            "running_count": running.len(),
            "queued_count": queued.len(),
            "running_ids": running,
            "queued_ids": queued,
        })
    }

    pub fn notify_cancelled(&self) {
        self.notify.notify_waiters();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_job(
        &self,
        run_id: &str,
        plugin_id: &str,
        plugin_name: &str,
        kind: &str,
        execution_mode: &str,
        out_dir: &str,
        total_tasks: usize,
        request_payload: Value,
        resumed_from: Option<&str>,
    ) -> Option<Value> {
        if run_id.is_empty() {
            return None;
        }
        let now = unix_now_secs();
        let safe_payload = if request_payload.is_object() {
            request_payload
        } else {
            json!({})
        };
        let record = json!({
            "run_id": run_id,
            "plugin_id": plugin_id,
            "plugin_name": if plugin_name.is_empty() { plugin_id } else { plugin_name },
            "kind": if kind.is_empty() { "linux" } else { kind },
            "execution_mode": if execution_mode.is_empty() { "loop" } else { execution_mode },
            "out_dir": out_dir,
            "status": "pending",
            "created_at": now,
            "started_at": Value::Null,
            "finished_at": Value::Null,
            "total_tasks": total_tasks.max(1),
            "completed_tasks": 0,
            "completed_samples": [],
            "failed_samples": [],
            "skipped_samples": [],
            "current_sample": "",
            "message": "",
            "resumed_from": resumed_from.unwrap_or(""),
            "request_payload": safe_payload,
        });
        let _ = self.registry.set(run_id, record.clone());
        Some(record)
    }

    pub fn update_job(&self, run_id: &str, updates: Map<String, Value>) -> Option<Value> {
        if run_id.is_empty() {
            return None;
        }
        let mut rec = self.registry.get(run_id)?;
        if let Some(obj) = rec.as_object_mut() {
            for (k, v) in updates {
                obj.insert(k, v);
            }
        }
        let _ = self.registry.set(run_id, rec.clone());
        Some(rec)
    }

    pub fn record_sample_progress(
        &self,
        run_id: &str,
        out_dir: Option<&str>,
        plugin_id: Option<&str>,
        current_sample: Option<&str>,
        completed_sample: Option<&str>,
        failed_sample: Option<&str>,
        skipped_sample: Option<&str>,
    ) {
        if run_id.is_empty() {
            return;
        }
        let Some(mut rec) = self.registry.get(run_id) else {
            return;
        };
        let mut completed: Vec<String> = rec
            .get("completed_samples")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();
        let mut failed: Vec<String> = rec
            .get("failed_samples")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();
        let mut skipped: Vec<String> = rec
            .get("skipped_samples")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(ToString::to_string).collect())
            .unwrap_or_default();

        if let Some(cs) = completed_sample.filter(|s| !s.is_empty()) {
            if !completed.iter().any(|x| x == cs) {
                completed.push(cs.to_string());
            }
            failed.retain(|x| x != cs);
        }
        if let Some(fs_s) = failed_sample.filter(|s| !s.is_empty()) {
            if !failed.iter().any(|x| x == fs_s) {
                failed.push(fs_s.to_string());
            }
        }
        if let Some(ss) = skipped_sample.filter(|s| !s.is_empty()) {
            if !skipped.iter().any(|x| x == ss) {
                skipped.push(ss.to_string());
            }
        }

        let target_dir = out_dir
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| rec.get("out_dir").and_then(Value::as_str).map(ToString::to_string))
            .unwrap_or_default();
        let pid = plugin_id
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| rec.get("plugin_id").and_then(Value::as_str).map(ToString::to_string))
            .unwrap_or_default();

        if let Some(obj) = rec.as_object_mut() {
            obj.insert(
                "current_sample".into(),
                Value::String(current_sample.unwrap_or("").to_string()),
            );
            obj.insert("completed_tasks".into(), Value::from(completed.len()));
            obj.insert("completed_samples".into(), json!(completed));
            obj.insert("failed_samples".into(), json!(failed));
            obj.insert("skipped_samples".into(), json!(skipped));
        }
        let _ = self.registry.set(run_id, rec);

        if !target_dir.is_empty() {
            write_output_checkpoint(
                Path::new(&target_dir),
                &json!({
                    "run_id": run_id,
                    "plugin_id": pid,
                    "updated_at": unix_now_secs(),
                    "completed_samples": completed,
                    "failed_samples": failed,
                    "skipped_samples": skipped,
                }),
            );
        }
    }

    pub async fn acquire_slot<F>(&self, run_id: &str, is_cancelled: F) -> bool
    where
        F: Fn(&str) -> bool,
    {
        let mut logged_queue = false;
        loop {
            if is_cancelled(run_id) {
                let mut g = self.coord.lock().unwrap();
                g.queued_ids.retain(|id| id != run_id);
                drop(g);
                let mut upd = Map::new();
                upd.insert("status".into(), Value::String("cancelled".into()));
                upd.insert("finished_at".into(), Value::from(unix_now_secs()));
                upd.insert("message".into(), Value::String("任务在排队阶段已取消".into()));
                let _ = self.update_job(run_id, upd);
                self.notify.notify_waiters();
                return false;
            }

            let wait_pos = {
                let mut g = self.coord.lock().unwrap();
                if g.running_ids.len() < g.max_concurrent || g.running_ids.contains(run_id) {
                    g.queued_ids.retain(|id| id != run_id);
                    g.running_ids.insert(run_id.to_string());
                    None
                } else {
                    if !g.queued_ids.iter().any(|id| id == run_id) {
                        g.queued_ids.push_back(run_id.to_string());
                    }
                    let pos = g
                        .queued_ids
                        .iter()
                        .position(|id| id == run_id)
                        .map(|i| i + 1)
                        .unwrap_or(1);
                    Some((pos, g.running_ids.len(), g.max_concurrent))
                }
            };

            match wait_pos {
                None => {
                    let mut upd = Map::new();
                    upd.insert("status".into(), Value::String("running".into()));
                    upd.insert("started_at".into(), Value::from(unix_now_secs()));
                    upd.insert("message".into(), Value::String(String::new()));
                    let _ = self.update_job(run_id, upd);
                    return true;
                }
                Some((pos, running, max_c)) => {
                    if !logged_queue {
                        logged_queue = true;
                        let mut upd = Map::new();
                        upd.insert("status".into(), Value::String("queued".into()));
                        upd.insert(
                            "message".into(),
                            Value::String(format!("排队等待中 (队列位置 #{})", pos)),
                        );
                        let _ = self.update_job(run_id, upd);
                        (self.log_fn)(&format!(
                            "[QUEUE] 任务已进入排队队列（位置 #{}，当前并发 {}/{}）...",
                            pos, running, max_c
                        ));
                    }
                    let notified = self.notify.notified();
                    let _ = tokio::time::timeout(Duration::from_millis(500), notified).await;
                }
            }
        }
    }

    pub fn release_slot(&self, run_id: &str) {
        {
            let mut g = self.coord.lock().unwrap();
            g.running_ids.remove(run_id);
            g.queued_ids.retain(|id| id != run_id);
        }
        self.notify.notify_waiters();
    }

    pub fn finish_job(
        &self,
        run_id: &str,
        status: &str,
        message: &str,
        out_dir: Option<&str>,
    ) -> Option<Value> {
        if run_id.is_empty() {
            return None;
        }
        let mut upd = Map::new();
        upd.insert("status".into(), Value::String(status.to_string()));
        upd.insert("finished_at".into(), Value::from(unix_now_secs()));
        upd.insert("current_sample".into(), Value::String(String::new()));
        upd.insert("message".into(), Value::String(message.to_string()));
        if let Some(od) = out_dir.filter(|s| !s.is_empty()) {
            upd.insert("out_dir".into(), Value::String(od.to_string()));
        }
        let rec = self.update_job(run_id, upd)?;
        if let Some(od) = rec.get("out_dir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            write_output_checkpoint(
                Path::new(od),
                &json!({
                    "run_id": run_id,
                    "plugin_id": rec.get("plugin_id").and_then(Value::as_str).unwrap_or(""),
                    "status": status,
                    "updated_at": unix_now_secs(),
                    "completed_samples": rec.get("completed_samples").cloned().unwrap_or_else(|| json!([])),
                    "failed_samples": rec.get("failed_samples").cloned().unwrap_or_else(|| json!([])),
                    "skipped_samples": rec.get("skipped_samples").cloned().unwrap_or_else(|| json!([])),
                }),
            );
        }
        Some(rec)
    }

    pub fn get_job(&self, run_id: &str) -> Option<Value> {
        if run_id.is_empty() {
            return None;
        }
        self.registry.get(run_id)
    }

    pub fn list_jobs(&self, limit: usize) -> Vec<Value> {
        let mut items = self.registry.list_all();
        items.sort_by(|a, b| {
            let ta = a.get("created_at").and_then(Value::as_f64).unwrap_or(0.0);
            let tb = b.get("created_at").and_then(Value::as_f64).unwrap_or(0.0);
            tb.partial_cmp(&ta).unwrap_or(std::cmp::Ordering::Equal)
        });
        items.truncate(limit.clamp(1, 200));
        items
    }

    pub fn resolve_completed_samples_for_resume(
        &self,
        resume_from_run_id: Option<&str>,
        out_dir: Option<&Path>,
        plugin_id: Option<&str>,
    ) -> HashSet<String> {
        let mut completed = HashSet::new();
        let mut fallback_dir: Option<std::path::PathBuf> = out_dir.map(Path::to_path_buf);

        if let Some(rid) = resume_from_run_id.filter(|s| !s.is_empty()) {
            if let Some(prior) = self.get_job(rid) {
                if let Some(arr) = prior.get("completed_samples").and_then(Value::as_array) {
                    for s in arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
                        completed.insert(s.to_string());
                    }
                }
                if fallback_dir.is_none() {
                    if let Some(od) = prior.get("out_dir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        fallback_dir = Some(std::path::PathBuf::from(od));
                    }
                }
            }
        }
        if let Some(od) = fallback_dir {
            let chk = read_output_checkpoint(&od, plugin_id);
            if let Some(arr) = chk.get("completed_samples").and_then(Value::as_array) {
                for s in arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
                    completed.insert(s.to_string());
                }
            }
        }
        completed
    }
}
