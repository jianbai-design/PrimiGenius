use serde_json::{json, Value};

pub fn container_metrics(stats: &Value) -> Value {
    let cpu = stats.get("cpu_stats").and_then(Value::as_object);
    let previous = stats.get("precpu_stats").and_then(Value::as_object);

    let cpu_total = cpu
        .and_then(|c| c.get("cpu_usage"))
        .and_then(|u| u.get("total_usage"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let prev_total = previous
        .and_then(|c| c.get("cpu_usage"))
        .and_then(|u| u.get("total_usage"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cpu_delta = cpu_total.saturating_sub(prev_total) as f64;

    let sys_total = cpu
        .and_then(|c| c.get("system_cpu_usage"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let prev_sys = previous
        .and_then(|c| c.get("system_cpu_usage"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let system_delta = sys_total.saturating_sub(prev_sys) as f64;

    let cpus = cpu
        .and_then(|c| c.get("online_cpus"))
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
        .unwrap_or(1);

    let percent = if system_delta > 0.0 && cpu_delta > 0.0 {
        ((cpu_delta / system_delta * (cpus as f64) * 100.0) * 10.0).round() / 10.0
    } else {
        0.0
    };

    let memory = stats.get("memory_stats").and_then(Value::as_object);
    let usage = memory
        .and_then(|m| m.get("usage"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let limit = memory
        .and_then(|m| m.get("limit"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let mut rx: u64 = 0;
    let mut tx: u64 = 0;
    if let Some(networks) = stats.get("networks").and_then(Value::as_object) {
        for iface in networks.values() {
            rx += iface.get("rx_bytes").and_then(Value::as_u64).unwrap_or(0);
            tx += iface.get("tx_bytes").and_then(Value::as_u64).unwrap_or(0);
        }
    }

    let mut read_bytes: u64 = 0;
    let mut write_bytes: u64 = 0;
    if let Some(entries) = stats
        .get("blkio_stats")
        .and_then(|b| b.get("io_service_bytes_recursive"))
        .and_then(Value::as_array)
    {
        for entry in entries {
            let op = entry.get("op").and_then(Value::as_str).unwrap_or("");
            let val = entry.get("value").and_then(Value::as_u64).unwrap_or(0);
            if op == "read" {
                read_bytes += val;
            } else if op == "write" {
                write_bytes += val;
            }
        }
    }

    let mib = (1024 * 1024) as f64;
    let mem_usage_mb = if usage > 0 {
        Value::from(((usage as f64 / mib) * 10.0).round() / 10.0)
    } else {
        Value::from(0)
    };
    let mem_limit_mb = if limit > 0 {
        Value::from(((limit as f64 / mib) * 10.0).round() / 10.0)
    } else {
        Value::from(0)
    };
    let mem_percent = if limit > 0 {
        (((usage as f64 / limit as f64 * 100.0) * 10.0).round()) / 10.0
    } else {
        0.0
    };

    let pids = stats
        .get("pids_stats")
        .and_then(|p| p.get("current"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    json!({
        "cpu_percent": percent,
        "mem_usage_mb": mem_usage_mb,
        "mem_limit_mb": mem_limit_mb,
        "mem_percent": mem_percent,
        "net_rx_bytes": rx,
        "net_tx_bytes": tx,
        "blk_read_bytes": read_bytes,
        "blk_write_bytes": write_bytes,
        "pids": pids,
        "num_cpus": cpus,
    })
}
