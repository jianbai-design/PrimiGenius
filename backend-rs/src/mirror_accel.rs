use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use tokio::task::JoinSet;

const ACCEL_PREFIXES: &[&str] = &[
    "https://gh-proxy.com/",
    "https://gh-proxy.org/",
    "https://v4.gh-proxy.org/",
    "https://v6.gh-proxy.org/",
    "https://cdn.gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "https://edgeone.gh-proxy.org/",
    "https://tvv.tw/",
    "https://gh.chjina.com/",
    "https://git.yylx.win/",
    "https://ghfast.top/",
    "https://ghproxy.vip/",
    "https://eo.gh-proxy.cn/github/",
];

pub const API_ACCEL_PREFIXES: &[&str] = &[
    "https://gh-proxy.com/",
    "https://v6.gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "https://edgeone.gh-proxy.org/",
    "https://tvv.tw/",
    "https://git.yylx.win/",
];

pub const RAW_ACCEL_PREFIXES: &[&str] = &[
    "https://gh-proxy.com/",
    "https://gh-proxy.org/",
    "https://v4.gh-proxy.org/",
    "https://v6.gh-proxy.org/",
    "https://cdn.gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "https://edgeone.gh-proxy.org/",
    "https://tvv.tw/",
    "https://ghfast.top/",
    "https://ghproxy.vip/",
    "https://gh.chjina.com/",
    "https://git.yylx.win/",
];

#[derive(Clone, Debug, Default)]
struct MirrorHealth {
    failures: u32,
    cooldown_until: Option<Instant>,
    ewma_ms: Option<f64>,
}

static MIRROR_HEALTH: LazyLock<std::sync::Mutex<HashMap<String, MirrorHealth>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn url_origin(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(port) => Some(format!("{}://{}:{}", parsed.scheme(), host, port)),
        None => Some(format!("{}://{}", parsed.scheme(), host)),
    }
}

fn is_official_github_origin(origin: &str) -> bool {
    matches!(
        origin,
        "https://api.github.com" | "https://raw.githubusercontent.com" | "https://github.com"
    )
}

/// Record whether a mirror/origin request succeeded and update its EWMA latency or cooldown.
pub(crate) fn record_mirror_result(raw_url: &str, ok: bool, latency_ms: f64) {
    let Some(origin) = url_origin(raw_url) else {
        return;
    };
    let mut guard = MIRROR_HEALTH.lock().unwrap();
    let entry = guard.entry(origin).or_default();
    if ok {
        entry.failures = 0;
        entry.cooldown_until = None;
        let clamped = latency_ms.max(0.0);
        entry.ewma_ms = Some(match entry.ewma_ms {
            Some(prev) => prev * 0.7 + clamped * 0.3,
            None => clamped,
        });
    } else {
        entry.failures = entry.failures.saturating_add(1);
        let shift = (entry.failures - 1).min(4);
        let secs = (30u64 << shift).min(300);
        entry.cooldown_until = Some(Instant::now() + Duration::from_secs(secs));
    }
}

/// Order candidate URLs by recorded health, prioritizing uncooled origins and lower EWMA latency.
pub(crate) fn sort_candidates_by_health(urls: &[String]) -> Vec<String> {
    if urls.len() <= 1 {
        return urls.to_vec();
    }
    let guard = MIRROR_HEALTH.lock().unwrap();
    if guard.is_empty() {
        return urls.to_vec();
    }
    let now = Instant::now();
    let first_origin = url_origin(&urls[0]).unwrap_or_default();
    let first_health = guard.get(&first_origin);
    let first_official_healthy = is_official_github_origin(&first_origin)
        && !first_health
            .and_then(|h| h.cooldown_until)
            .map(|t| t > now)
            .unwrap_or(false);

    struct Ranked {
        url: String,
        idx: usize,
        cooled_down: bool,
        cooldown_until: Option<Instant>,
        is_official: bool,
        ewma_ms: f64,
    }
    let mut ranked: Vec<Ranked> = urls
        .iter()
        .enumerate()
        .map(|(idx, u)| {
            let origin = url_origin(u).unwrap_or_default();
            let h = guard.get(&origin);
            let cooldown_until = h.and_then(|item| item.cooldown_until).filter(|t| *t > now);
            Ranked {
                url: u.clone(),
                idx,
                cooled_down: cooldown_until.is_some(),
                cooldown_until,
                is_official: is_official_github_origin(&origin),
                ewma_ms: h.and_then(|item| item.ewma_ms).unwrap_or(f64::INFINITY),
            }
        })
        .collect();
    ranked.sort_by(|a, b| {
        a.cooled_down
            .cmp(&b.cooled_down)
            .then_with(|| {
                if a.cooled_down {
                    a.cooldown_until
                        .cmp(&b.cooldown_until)
                        .then_with(|| a.idx.cmp(&b.idx))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| {
                if first_official_healthy {
                    b.is_official.cmp(&a.is_official)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| {
                if a.is_official && b.is_official {
                    a.idx.cmp(&b.idx)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.ewma_ms.total_cmp(&b.ewma_ms))
            .then_with(|| a.idx.cmp(&b.idx))
    });
    ranked.into_iter().map(|r| r.url).collect()
}

/// Probe candidate download URLs concurrently with a small-range request and return fastest-first order.
pub(crate) async fn probe_download_candidates(
    client: &reqwest::Client,
    candidates: &[String],
    expect_zip: bool,
) -> Vec<String> {
    if candidates.len() <= 1 {
        return candidates.to_vec();
    }
    let ordered_input = sort_candidates_by_health(candidates);
    let cn_first = ordered_input
        .first()
        .map(|u| ACCEL_PREFIXES.iter().any(|p| u.starts_with(p)))
        .unwrap_or(false);
    let hedge_ms = if cn_first { 0 } else { 350 };
    let probe_limit = ordered_input.len().min(6);
    let mut set = JoinSet::new();
    for (idx, url) in ordered_input.iter().take(probe_limit).enumerate() {
        let c = client.clone();
        let u = url.clone();
        set.spawn(async move {
            if idx > 0 && hedge_ms > 0 {
                tokio::time::sleep(Duration::from_millis(hedge_ms)).await;
            }
            let started = Instant::now();
            let Ok(mut resp) = c
                .get(&u)
                .header("Range", "bytes=0-3")
                .timeout(Duration::from_millis(4000))
                .send()
                .await
            else {
                record_mirror_result(&u, false, 0.0);
                return None;
            };
            if !resp.status().is_success() {
                record_mirror_result(&u, false, 0.0);
                return None;
            }
            if expect_zip {
                let Ok(Some(chunk)) = resp.chunk().await else {
                    record_mirror_result(&u, false, 0.0);
                    return None;
                };
                if chunk.len() < 2 || chunk[0] != b'P' || chunk[1] != b'K' {
                    record_mirror_result(&u, false, 0.0);
                    return None;
                }
            }
            let elapsed = started.elapsed();
            record_mirror_result(&u, true, elapsed.as_secs_f64() * 1000.0);
            Some((elapsed, idx, u))
        });
    }

    let mut winners: Vec<(Duration, usize, String)> = Vec::new();
    let mut deadline: Option<tokio::time::Instant> = None;
    loop {
        let next = match deadline {
            Some(dl) => tokio::select! {
                res = set.join_next() => res,
                _ = tokio::time::sleep_until(dl) => break,
            },
            None => set.join_next().await,
        };
        let Some(res) = next else {
            break;
        };
        if let Ok(Some(item)) = res {
            winners.push(item);
            if deadline.is_none() {
                deadline = Some(tokio::time::Instant::now() + Duration::from_millis(150));
            }
        }
    }
    set.abort_all();

    if winners.is_empty() {
        return ordered_input;
    }
    winners.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut ordered = Vec::with_capacity(ordered_input.len());
    let mut seen = HashSet::new();
    for (_, _, u) in winners {
        if seen.insert(u.clone()) {
            ordered.push(u);
        }
    }
    for u in ordered_input {
        if seen.insert(u.clone()) {
            ordered.push(u);
        }
    }
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_health_demotes_failed_origins_and_recovers() {
        MIRROR_HEALTH.lock().unwrap().clear();
        let cands = vec![
            "https://mirror-a.example/file.json".to_string(),
            "https://mirror-b.example/file.json".to_string(),
            "https://raw.githubusercontent.com/org/repo/main/file.json".to_string(),
        ];
        record_mirror_result(&cands[0], false, 0.0);
        record_mirror_result(&cands[1], true, 45.0);
        let ordered = sort_candidates_by_health(&cands);
        assert_eq!(ordered[0], cands[1]);
        assert_eq!(ordered.last().unwrap(), &cands[0]);

        // Succeeding later restores mirror-a from cooldown and orders by EWMA latency.
        record_mirror_result(&cands[0], true, 12.0);
        let recovered = sort_candidates_by_health(&cands);
        assert_eq!(recovered[0], cands[0]);
        MIRROR_HEALTH.lock().unwrap().clear();
    }
}
