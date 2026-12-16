"""Context-aware shell parameter escaping and declarative CLI flag binding."""

import re
import shlex


def _is_empty_value(val):
    if val is None:
        return True
    if isinstance(val, str) and val.strip() == '':
        return True
    if isinstance(val, (list, tuple, set)) and len(val) == 0:
        return True
    return False


def escape_for_quote_context(value, quote_char, *, force_unquoted_quote=False):
    """Escape a scalar string value according to its surrounding shell quote context."""
    text = '' if value is None else str(value)
    if quote_char == "'":
        # Inside single quotes: close single quote, insert \', reopen single quote
        return text.replace("'", "'\\''")
    if quote_char == '"':
        # Inside double quotes: escape \, ", $, and ` so user text cannot break out
        # or trigger unintended command/variable expansion.
        return re.sub(r'([\\"$`])', r'\\\1', text)
    if force_unquoted_quote:
        return shlex.quote(text) if text != '' else ''
    return text


def format_declarative_cli_arg(param_def, raw_value, is_checked_fn=None):
    """Format a parameter that declares `cli_flag` into a safe shell fragment."""
    flag = str(param_def.get('cli_flag') or '').strip()
    if not flag:
        return None

    ptype = str(param_def.get('type') or 'text').strip().lower()
    sep = param_def.get('cli_separator')
    if sep is None:
        sep = ' '
    else:
        sep = str(sep)
    should_quote = param_def.get('cli_quote', True)
    omit_empty = param_def.get('cli_omit_empty', True)

    if ptype == 'checkbox':
        checked = is_checked_fn(raw_value, param_def) if callable(is_checked_fn) else bool(raw_value)
        if checked:
            true_val = param_def.get('true_value')
            if true_val is not None and str(true_val).strip() != '':
                tv = str(true_val).strip()
                if tv == flag or tv.startswith('-'):
                    return tv
                val_part = shlex.quote(tv) if should_quote else tv
                return f'{flag}{sep}{val_part}' if sep else f'{flag}{val_part}'
            return flag
        false_val = str(param_def.get('false_value') or '').strip()
        return false_val

    if ptype == 'tag_select' and isinstance(raw_value, list):
        cleaned = [str(item).strip() for item in raw_value if str(item).strip()]
        text_val = ','.join(cleaned)
    elif raw_value is None:
        text_val = ''
    else:
        text_val = str(raw_value)

    if omit_empty and _is_empty_value(text_val):
        return ''

    val_part = shlex.quote(text_val) if (should_quote and text_val != '') else text_val
    if not val_part and omit_empty:
        return ''
    return f'{flag}{sep}{val_part}' if sep else f'{flag}{val_part}'


def render_command_parameters(
    command,
    param_defs,
    task_params,
    hidden_param_ids,
    skip_param_ids,
    is_checked_fn,
):
    """Substitute non-file parameters into `command` with quote-context-aware escaping
    and optional declarative `cli_flag` / `{cli_args}` support.

    - Preserves 100% backward compatibility with existing unquoted flag-passthrough
      placeholders (e.g. `exclude_expr_opt = "-e 'QUAL<30'"` or `redo_baq = "--redo-BAQ"`).
    - Automatically prevents quote breakout when a placeholder is wrapped in `'...'`
      or `"..."` in `command_template`.
    - Supports declarative `cli_flag` on any parameter (both via `{param_id}` and `{cli_args}`).
    """
    value_map = {}
    declarative_map = {}
    unquoted_quote_ids = set()
    flag_by_id = {}
    ordered_param_ids = []

    for p in (param_defs or []):
        if not isinstance(p, dict):
            continue
        pid = p.get('id')
        if not pid or pid in skip_param_ids:
            continue
        ptype = str(p.get('type') or '').strip().lower()
        if ptype in ('file', 'directory', 'group_header', 'button'):
            continue

        ordered_param_ids.append(pid)
        cli_flag = str(p.get('cli_flag') or '').strip()
        if cli_flag:
            flag_by_id[pid] = cli_flag

        if pid in hidden_param_ids:
            value_map[pid] = ''
            if cli_flag:
                declarative_map[pid] = ''
            continue

        val = task_params.get(pid)
        if cli_flag:
            declarative_map[pid] = format_declarative_cli_arg(p, val, is_checked_fn=is_checked_fn) or ''

        if p.get('shell_quote') is True and not p.get('raw_shell'):
            unquoted_quote_ids.add(pid)

        if val is None:
            value_map[pid] = ''
        elif ptype == 'checkbox':
            is_checked = is_checked_fn(val, p) if callable(is_checked_fn) else bool(val)
            if is_checked:
                replacement = str(
                    p.get('true_value') if p.get('true_value') is not None else p.get('value', val)
                )
            else:
                replacement = str(p.get('false_value', ''))
            value_map[pid] = replacement
        elif ptype == 'tag_select':
            if isinstance(val, list):
                value_map[pid] = ','.join(str(item).strip() for item in val if str(item).strip())
            else:
                value_map[pid] = str(val)
        else:
            value_map[pid] = str(val)

    raw_shell_ids = {
        p.get('id')
        for p in (param_defs or [])
        if isinstance(p, dict) and p.get('id') and p.get('raw_shell')
    }

    referenced_ids = set()
    parts = []
    quote = None
    substitutions = []
    start = i = 0
    cmd_len = len(command)

    while i < cmd_len:
        char = command[i]
        if char == '\\' and quote != "'":
            i += 2
            continue
        if char == '{':
            end = command.find('}', i + 1)
            if end != -1:
                token_name = command[i + 1:end]
                if token_name in value_map:
                    referenced_ids.add(token_name)
                    prefix_segment = command[start:i]
                    raw_val = value_map[token_name]
                    cli_flag = flag_by_id.get(token_name)

                    if quote is None and cli_flag:
                        # Check if template already wrote `--flag {param}` directly before `{param}`
                        flag_pattern = re.compile(rf'(?:^|(?<=\s)){re.escape(cli_flag)}(?:=|\s+)$')
                        m = flag_pattern.search(prefix_segment)
                        decl_rendered = declarative_map.get(token_name, '')
                        if m:
                            prefix_segment = prefix_segment[:m.start()]
                        replacement = decl_rendered
                    elif token_name in raw_shell_ids:
                        replacement = raw_val
                    else:
                        replacement = escape_for_quote_context(
                            raw_val,
                            quote,
                            force_unquoted_quote=(token_name in unquoted_quote_ids),
                        )
                    parts.extend((prefix_segment, replacement))
                    start = i = end + 1
                    continue
        if char == quote:
            quote = None
        elif quote is None and char in ("'", '"'):
            quote = char
        elif quote != "'" and command.startswith('$(', i):
            substitutions.append(quote)
            quote = None
            i += 2
            continue
        elif quote is None and substitutions:
            if char == '(':
                substitutions.append(None)
            elif char == ')':
                quote = substitutions.pop()
        i += 1

    parts.append(command[start:])
    rendered = ''.join(parts)

    if '{cli_args}' in rendered:
        auto_fragments = []
        for pid in ordered_param_ids:
            if pid in referenced_ids or pid not in declarative_map:
                continue
            frag = declarative_map.get(pid, '').strip()
            if frag:
                auto_fragments.append(frag)
        rendered = rendered.replace('{cli_args}', ' '.join(auto_fragments))

    return rendered
