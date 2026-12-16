use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde_json::Value;

use crate::config::norm_case_string;

pub struct PathLocks {
    inner: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl PathLocks {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(HashMap::new()),
        })
    }

    pub fn get(&self, path: &Path) -> Arc<Mutex<()>> {
        let key = norm_case_string(path);
        let mut guard = self.inner.lock().unwrap();
        if guard.len() > 2048 {
            guard.retain(|_, v| Arc::strong_count(v) > 1);
        }
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }
}

pub struct StateDatabase {
    path: PathBuf,
    db: Mutex<Option<Connection>>,
    recovered_namespaces: Mutex<HashSet<String>>,
}

impl StateDatabase {
    pub fn new(path: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            path,
            db: Mutex::new(None),
            recovered_namespaces: Mutex::new(HashSet::new()),
        })
    }

    fn with_conn<F, R>(&self, namespace: &str, jobs: bool, f: F) -> rusqlite::Result<R>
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
                 CREATE TABLE IF NOT EXISTS records (
                     namespace TEXT,
                     id TEXT,
                     payload TEXT NOT NULL,
                     status TEXT,
                     updated REAL NOT NULL,
                     PRIMARY KEY(namespace, id)
                 );
                 CREATE INDEX IF NOT EXISTS records_status ON records(namespace, status);",
            )?;
            *guard = Some(conn);
        }

        let conn = guard.as_mut().unwrap();
        if jobs {
            let mut recovered = self.recovered_namespaces.lock().unwrap();
            if !recovered.contains(namespace) {
                let rows: Vec<(String, String)> = {
                    let mut stmt = conn.prepare(
                        "SELECT id, payload FROM records WHERE namespace = ?1 AND status IN ('pending', 'running')",
                    )?;
                    let collected: Vec<(String, String)> = stmt
                        .query_map(params![namespace], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .filter_map(Result::ok)
                        .collect();
                    collected
                };
                if !rows.is_empty() {
                    let now = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_secs_f64())
                        .unwrap_or(0.0);
                    let tx = conn.transaction()?;
                    for (key, payload_str) in rows {
                        let mut value: serde_json::Map<String, Value> =
                            serde_json::from_str(&payload_str).unwrap_or_default();
                        value.insert("status".into(), Value::String("failed".into()));
                        value.insert("exit_code".into(), Value::from(-1));
                        value.insert(
                            "error".into(),
                            Value::String("Previous application session was interrupted".into()),
                        );
                        value.insert(
                            "message".into(),
                            Value::String("Previous application session was interrupted".into()),
                        );
                        let new_payload = Value::Object(value).to_string();
                        tx.execute(
                            "UPDATE records SET payload = ?1, status = ?2, updated = ?3 WHERE namespace = ?4 AND id = ?5",
                            params![new_payload, "failed", now, namespace, key],
                        )?;
                    }
                    tx.commit()?;
                }
                recovered.insert(namespace.to_string());
            }
        }
        f(conn)
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.db.lock() {
            guard.take();
        }
    }
}

pub struct PersistentRegistry {
    db: Arc<StateDatabase>,
    namespace: String,
    capacity: usize,
    jobs: bool,
    cache: Mutex<(HashMap<String, Value>, VecDeque<String>)>,
}

impl PersistentRegistry {
    pub fn new(db: Arc<StateDatabase>, namespace: impl Into<String>, capacity: usize, jobs: bool) -> Arc<Self> {
        Arc::new(Self {
            db,
            namespace: namespace.into(),
            capacity: capacity.max(1),
            jobs,
            cache: Mutex::new((HashMap::new(), VecDeque::new())),
        })
    }

    fn cache_insert_locked(&self, map: &mut HashMap<String, Value>, order: &mut VecDeque<String>, key: &str, value: Value) {
        map.insert(key.to_string(), value);
        order.retain(|k| k != key);
        order.push_back(key.to_string());
        if map.len() > self.capacity {
            let mut idx = 0;
            while map.len() > self.capacity && idx < order.len() {
                let candidate = &order[idx];
                let active = map
                    .get(candidate)
                    .and_then(|v| v.get("status"))
                    .and_then(|s| s.as_str())
                    .map(|s| matches!(s, "pending" | "running"))
                    .unwrap_or(false);
                if !active {
                    let removed = order.remove(idx).unwrap();
                    map.remove(&removed);
                } else {
                    idx += 1;
                }
            }
        }
    }

    pub fn set(&self, key: &str, mut value: Value) -> Result<(), String> {
        if let Some(obj) = value.as_object_mut() {
            obj.remove("log");
        }
        let status = value
            .get("status")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        let payload_str = serde_json::to_string(&value).map_err(|e| e.to_string())?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);

        self.db
            .with_conn(&self.namespace, self.jobs, |conn| {
                conn.execute(
                    "INSERT OR REPLACE INTO records(namespace, id, payload, status, updated) VALUES(?1, ?2, ?3, ?4, ?5)",
                    params![self.namespace, key, payload_str, status, now],
                )?;
                Ok(())
            })
            .map_err(|e| e.to_string())?;

        let mut guard = self.cache.lock().unwrap();
        let (ref mut map, ref mut order) = *guard;
        self.cache_insert_locked(map, order, key, value);
        Ok(())
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        {
            let mut guard = self.cache.lock().unwrap();
            let (ref mut map, ref mut order) = *guard;
            if let Some(v) = map.get(key).cloned() {
                order.retain(|k| k != key);
                order.push_back(key.to_string());
                return Some(v);
            }
        }

        let row: Option<String> = self
            .db
            .with_conn(&self.namespace, self.jobs, |conn| {
                let mut stmt =
                    conn.prepare("SELECT payload FROM records WHERE namespace = ?1 AND id = ?2")?;
                let mut rows = stmt.query(params![self.namespace, key])?;
                if let Some(r) = rows.next()? {
                    Ok(Some(r.get(0)?))
                } else {
                    Ok(None)
                }
            })
            .ok()
            .flatten();

        let payload_str = row?;
        let value: Value = serde_json::from_str(&payload_str).ok()?;
        let mut guard = self.cache.lock().unwrap();
        let (ref mut map, ref mut order) = *guard;
        self.cache_insert_locked(map, order, key, value.clone());
        Some(value)
    }

    pub fn delete(&self, key: &str) -> bool {
        let count = self
            .db
            .with_conn(&self.namespace, self.jobs, |conn| {
                conn.execute(
                    "DELETE FROM records WHERE namespace = ?1 AND id = ?2",
                    params![self.namespace, key],
                )
            })
            .unwrap_or(0);
        let mut guard = self.cache.lock().unwrap();
        guard.0.remove(key);
        guard.1.retain(|k| k != key);
        count > 0
    }

    pub fn active_count(&self) -> usize {
        self.db
            .with_conn(&self.namespace, self.jobs, |conn| {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM records WHERE namespace = ?1 AND status IN ('pending', 'running')",
                    params![self.namespace],
                    |r| r.get(0),
                )?;
                Ok(count as usize)
            })
            .unwrap_or(0)
    }

    pub fn list_all(&self) -> Vec<Value> {
        let rows: Vec<String> = self
            .db
            .with_conn(&self.namespace, self.jobs, |conn| {
                let mut stmt = conn.prepare(
                    "SELECT payload FROM records WHERE namespace = ?1 ORDER BY updated DESC",
                )?;
                let collected = stmt
                    .query_map(params![self.namespace], |r| r.get::<_, String>(0))?
                    .filter_map(Result::ok)
                    .collect();
                Ok(collected)
            })
            .unwrap_or_default();
        rows.into_iter()
            .filter_map(|s| serde_json::from_str::<Value>(&s).ok())
            .collect()
    }
}

pub struct ExpiringCache<V> {
    capacity: usize,
    ttl: Duration,
    inner: RwLock<(HashMap<String, (V, Instant)>, VecDeque<String>)>,
}

impl<V: Clone> ExpiringCache<V> {
    pub fn new(capacity: usize, ttl: Duration) -> Self {
        Self {
            capacity: capacity.max(1),
            ttl,
            inner: RwLock::new((HashMap::new(), VecDeque::new())),
        }
    }

    pub fn insert(&self, key: String, value: V) {
        let mut guard = self.inner.write().unwrap();
        let (ref mut map, ref mut order) = *guard;
        map.insert(key.clone(), (value, Instant::now()));
        order.retain(|k| k != &key);
        order.push_back(key);
        while map.len() > self.capacity {
            if let Some(oldest) = order.pop_front() {
                map.remove(&oldest);
            }
        }
    }

    pub fn get(&self, key: &str) -> Option<V> {
        let mut guard = self.inner.write().unwrap();
        let (ref mut map, ref mut order) = *guard;
        if let Some((val, inserted_at)) = map.get(key) {
            if inserted_at.elapsed() <= self.ttl {
                let cloned = val.clone();
                order.retain(|k| k != key);
                order.push_back(key.to_string());
                return Some(cloned);
            }
        }
        map.remove(key);
        order.retain(|k| k != key);
        None
    }
}
