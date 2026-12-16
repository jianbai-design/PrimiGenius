use std::collections::{HashMap, HashSet};

use regex::Regex;
use serde_json::Value;

pub fn posix_shlex_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".to_string();
    }
    let safe = s.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'_' | b'@' | b'%' | b'+' | b'=' | b':' | b',' | b'.' | b'/' | b'-'
            )
    });
    if safe {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\"'\"'"))
    }
}

fn value_to_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => {
            if *b {
                "True".to_string()
            } else {
                "False".to_string()
            }
        }
        Value::Number(n) => n.to_string(),
        Value::Array(_) | Value::Object(_) => val.to_string(),
    }
}

fn is_empty_value(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        Some(Value::Array(arr)) => arr.is_empty(),
        Some(Value::Object(map)) => map.is_empty(),
        _ => false,
    }
}

pub fn default_is_checked(val: Option<&Value>, param_def: &Value) -> bool {
    match val {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0) != 0.0,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return false;
            }
            if let Some(fv) = param_def.get("false_value").and_then(|v| v.as_str()) {
                if !fv.is_empty() && trimmed == fv.trim() {
                    return false;
                }
            }
            !matches!(
                trimmed.to_ascii_lowercase().as_str(),
                "false" | "0" | "no" | "off"
            )
        }
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(m)) => !m.is_empty(),
    }
}

pub fn escape_for_quote_context(
    value: &str,
    quote_char: Option<char>,
    force_unquoted_quote: bool,
) -> String {
    match quote_char {
        Some('\'') => value.replace('\'', "'\\''"),
        Some('"') => {
            let mut out = String::with_capacity(value.len());
            for ch in value.chars() {
                if matches!(ch, '\\' | '"' | '$' | '`') {
                    out.push('\\');
                }
                out.push(ch);
            }
            out
        }
        _ => {
            if force_unquoted_quote {
                if value.is_empty() {
                    String::new()
                } else {
                    posix_shlex_quote(value)
                }
            } else {
                value.to_string()
            }
        }
    }
}

pub fn format_declarative_cli_arg(
    param_def: &Value,
    raw_value: Option<&Value>,
    is_checked_fn: &dyn Fn(Option<&Value>, &Value) -> bool,
) -> Option<String> {
    let flag = param_def
        .get("cli_flag")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if flag.is_empty() {
        return None;
    }

    let ptype = param_def
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("text")
        .trim()
        .to_ascii_lowercase();

    let sep = match param_def.get("cli_separator") {
        None | Some(Value::Null) => " ".to_string(),
        Some(v) => value_to_string(v),
    };
    let should_quote = param_def
        .get("cli_quote")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let omit_empty = param_def
        .get("cli_omit_empty")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    if ptype == "checkbox" {
        let checked = is_checked_fn(raw_value, param_def);
        if checked {
            if let Some(tv_val) = param_def.get("true_value") {
                if !tv_val.is_null() {
                    let tv = value_to_string(tv_val);
                    let tv = tv.trim();
                    if !tv.is_empty() {
                        if tv == flag || tv.starts_with('-') {
                            return Some(tv.to_string());
                        }
                        let val_part = if should_quote {
                            posix_shlex_quote(tv)
                        } else {
                            tv.to_string()
                        };
                        return Some(if !sep.is_empty() {
                            format!("{}{}{}", flag, sep, val_part)
                        } else {
                            format!("{}{}", flag, val_part)
                        });
                    }
                }
            }
            return Some(flag.to_string());
        }
        let false_val = param_def
            .get("false_value")
            .map(value_to_string)
            .unwrap_or_default()
            .trim()
            .to_string();
        return Some(false_val);
    }

    let text_val = if ptype == "tag_select" {
        if let Some(Value::Array(items)) = raw_value {
            items
                .iter()
                .map(value_to_string)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(",")
        } else {
            raw_value.map(value_to_string).unwrap_or_default()
        }
    } else {
        raw_value.map(value_to_string).unwrap_or_default()
    };

    if omit_empty && text_val.trim().is_empty() {
        return Some(String::new());
    }

    let val_part = if should_quote && !text_val.is_empty() {
        posix_shlex_quote(&text_val)
    } else {
        text_val
    };
    if val_part.is_empty() && omit_empty {
        return Some(String::new());
    }
    Some(if !sep.is_empty() {
        format!("{}{}{}", flag, sep, val_part)
    } else {
        format!("{}{}", flag, val_part)
    })
}

pub fn render_command_parameters(
    command: &str,
    param_defs: &[Value],
    task_params: &serde_json::Map<String, Value>,
    hidden_param_ids: &HashSet<String>,
    skip_param_ids: &HashSet<String>,
    is_checked_fn: Option<&dyn Fn(Option<&Value>, &Value) -> bool>,
) -> String {
    let checker: &dyn Fn(Option<&Value>, &Value) -> bool =
        is_checked_fn.unwrap_or(&default_is_checked);

    let mut value_map: HashMap<String, String> = HashMap::new();
    let mut declarative_map: HashMap<String, String> = HashMap::new();
    let mut unquoted_quote_ids: HashSet<String> = HashSet::new();
    let mut raw_shell_ids: HashSet<String> = HashSet::new();
    let mut flag_by_id: HashMap<String, String> = HashMap::new();
    let mut ordered_param_ids: Vec<String> = Vec::new();

    for p in param_defs {
        let Some(obj) = p.as_object() else {
            continue;
        };
        let Some(pid) = obj.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if pid.is_empty() || skip_param_ids.contains(pid) {
            continue;
        }
        let ptype = obj
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(
            ptype.as_str(),
            "file" | "directory" | "group_header" | "button"
        ) {
            continue;
        }

        if obj
            .get("raw_shell")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            raw_shell_ids.insert(pid.to_string());
        }

        ordered_param_ids.push(pid.to_string());
        let cli_flag = obj
            .get("cli_flag")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if !cli_flag.is_empty() {
            flag_by_id.insert(pid.to_string(), cli_flag.clone());
        }

        if hidden_param_ids.contains(pid) {
            value_map.insert(pid.to_string(), String::new());
            if !cli_flag.is_empty() {
                declarative_map.insert(pid.to_string(), String::new());
            }
            continue;
        }

        let val = task_params.get(pid);
        if !cli_flag.is_empty() {
            declarative_map.insert(
                pid.to_string(),
                format_declarative_cli_arg(p, val, checker).unwrap_or_default(),
            );
        }

        if obj.get("shell_quote").and_then(|v| v.as_bool()) == Some(true)
            && !obj
                .get("raw_shell")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        {
            unquoted_quote_ids.insert(pid.to_string());
        }

        if is_empty_value(val) && matches!(val, None | Some(Value::Null)) {
            value_map.insert(pid.to_string(), String::new());
        } else if ptype == "checkbox" {
            let checked = checker(val, p);
            let replacement = if checked {
                if let Some(tv) = obj.get("true_value").filter(|v| !v.is_null()) {
                    value_to_string(tv)
                } else if let Some(dv) = obj.get("value").filter(|v| !v.is_null()) {
                    value_to_string(dv)
                } else {
                    val.map(value_to_string).unwrap_or_default()
                }
            } else {
                obj.get("false_value")
                    .filter(|v| !v.is_null())
                    .map(value_to_string)
                    .unwrap_or_default()
            };
            value_map.insert(pid.to_string(), replacement);
        } else if ptype == "tag_select" {
            if let Some(Value::Array(items)) = val {
                let joined = items
                    .iter()
                    .map(value_to_string)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(",");
                value_map.insert(pid.to_string(), joined);
            } else {
                value_map.insert(pid.to_string(), val.map(value_to_string).unwrap_or_default());
            }
        } else {
            value_map.insert(pid.to_string(), val.map(value_to_string).unwrap_or_default());
        }
    }

    let mut referenced_ids: HashSet<String> = HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    let mut quote: Option<char> = None;
    let mut substitutions: Vec<Option<char>> = Vec::new();

    let bytes = command.as_bytes();
    let cmd_len = bytes.len();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < cmd_len {
        let b = bytes[i];
        if b == b'\\' && quote != Some('\'') {
            i = (i + 2).min(cmd_len);
            continue;
        }
        if b == b'{' {
            if let Some(rel_end) = command[i + 1..].find('}') {
                let end = i + 1 + rel_end;
                let token_name = &command[i + 1..end];
                if let Some(raw_val) = value_map.get(token_name) {
                    referenced_ids.insert(token_name.to_string());
                    let mut prefix_segment = &command[start..i];
                    let replacement = if quote.is_none() && flag_by_id.contains_key(token_name) {
                        let cli_flag = &flag_by_id[token_name];
                        let pat = format!(
                            r"(?:^|\s){}(?:=|\s+)$",
                            regex::escape(cli_flag)
                        );
                        if let Ok(re) = Regex::new(&pat) {
                            if let Some(m) = re.find(prefix_segment) {
                                // Only trim starting after leading whitespace if match included \s
                                let matched_str = m.as_str();
                                let ws_offset = matched_str
                                    .find(|c: char| !c.is_whitespace())
                                    .unwrap_or(0);
                                prefix_segment = &prefix_segment[..m.start() + ws_offset];
                            }
                        }
                        declarative_map.get(token_name).cloned().unwrap_or_default()
                    } else if raw_shell_ids.contains(token_name) {
                        raw_val.clone()
                    } else {
                        escape_for_quote_context(
                            raw_val,
                            quote,
                            unquoted_quote_ids.contains(token_name),
                        )
                    };
                    parts.push(prefix_segment.to_string());
                    parts.push(replacement);
                    start = end + 1;
                    i = end + 1;
                    continue;
                }
            }
        }

        let ch = b as char;
        if Some(ch) == quote {
            quote = None;
        } else if quote.is_none() && (b == b'\'' || b == b'"') {
            quote = Some(ch);
        } else if quote != Some('\'') && command[i..].starts_with("$(") {
            substitutions.push(quote);
            quote = None;
            i += 2;
            continue;
        } else if quote.is_none() && !substitutions.is_empty() {
            if b == b'(' {
                substitutions.push(None);
            } else if b == b')' {
                quote = substitutions.pop().unwrap_or(None);
            }
        }

        // Advance by full UTF-8 character width
        let ch_len = command[i..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        i += ch_len;
    }

    parts.push(command[start..].to_string());
    let mut rendered = parts.concat();

    if rendered.contains("{cli_args}") {
        let mut auto_fragments = Vec::new();
        for pid in &ordered_param_ids {
            if referenced_ids.contains(pid) {
                continue;
            }
            if let Some(frag) = declarative_map.get(pid) {
                let trimmed = frag.trim();
                if !trimmed.is_empty() {
                    auto_fragments.push(trimmed.to_string());
                }
            }
        }
        rendered = rendered.replace("{cli_args}", &auto_fragments.join(" "));
    }

    rendered
}
