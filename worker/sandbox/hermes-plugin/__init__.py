"""RayTrace instrumentation and guardrails plugin for Hermes Agent."""

from __future__ import annotations

import json
import os
import posixpath
import re
import shlex
import subprocess
from typing import Any, Dict, List, Optional

GUARDRAILS_FILE = '/opt/raytace-claude/guardrails.json'
HERMES_MARK = '/opt/raytace-hermes/mark'
WORKSPACE_ROOT = '/workspace'

FILE_TOOLS = {'read_file', 'write_file', 'patch', 'search_files'}
WRITER_TOOLS = {'write_file', 'patch'}
CALL_ID_RE = re.compile(r'^[A-Za-z0-9_.:/-]{1,128}$')
EXPORT_PREFIX_RE = re.compile(r'^export\s+RAYTRACE_CALL_ID=[^\s;]+\s*(?:;|\r?\n)+')
PATCH_HEADER_RE = re.compile(r'^\*{3}\s+(?:Add|Update|Delete)\s+File:\s*(.+)$', re.MULTILINE)
MOVE_TO_RE = re.compile(r'^\*{3}\s+Move\s+to:\s*(.+)$', re.MULTILINE)

_VALUE_FLAGS = {'-u', '-C', '-g', '-n', '-p', '-t', '--user', '--group', '--chdir', '--adjustment'}
_WRAPPERS = {'sudo', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'ionice'}


def _guardrails_path() -> str:
    return os.environ.get('RAYTRACE_GUARDRAILS_FILE') or GUARDRAILS_FILE


def _mark_path() -> str:
    return os.environ.get('RAYTRACE_HERMES_MARK') or HERMES_MARK


def _workspace_root() -> str:
    return os.environ.get('RAYTRACE_WORKSPACE') or WORKSPACE_ROOT


def _listed(value: Any) -> List[str]:
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, str) and item]


def load_guardrails() -> tuple[List[str], List[str]]:
    try:
        with open(_guardrails_path(), 'r', encoding='utf-8') as handle:
            data = json.load(handle)
        return _listed(data.get('restricted')), _listed(data.get('blocked'))
    except Exception:
        return [], []


def _rel_workspace_path(raw_path: Any) -> Optional[str]:
    if not isinstance(raw_path, str):
        return None
    cleaned = raw_path.strip()
    if not cleaned:
        return None
    ws = _workspace_root()
    ws_real = os.path.realpath(ws)
    candidate = cleaned if os.path.isabs(cleaned) else os.path.join(os.getcwd(), cleaned)
    for resolved in (os.path.realpath(candidate), os.path.normpath(candidate)):
        if resolved == ws_real or resolved == os.path.normpath(ws):
            return '.'
        for base in (ws_real, os.path.normpath(ws)):
            prefix = base.rstrip(os.sep) + os.sep
            if resolved.startswith(prefix):
                rel = resolved[len(prefix):].replace('\\', '/')
                while rel.startswith('./'):
                    rel = rel[2:]
                if rel:
                    return rel
    # Lexical fallback if caller already passed a workspace-relative path from another cwd.
    lex = posixpath.normpath(cleaned.replace('\\', '/'))
    if not os.path.isabs(cleaned) and not lex.startswith('..') and lex != '.':
        return lex
    return None


def extract_tool_paths(tool_name: str, args: Any) -> List[str]:
    if not isinstance(args, dict):
        return []
    raw_paths: List[Any] = []
    if tool_name in ('write_file', 'read_file', 'search_files'):
        raw_paths.append(args.get('path'))
    elif tool_name == 'patch':
        if isinstance(args.get('path'), str):
            raw_paths.append(args.get('path'))
        if isinstance(args.get('patch'), str):
            raw_paths.extend(PATCH_HEADER_RE.findall(args['patch']))
            raw_paths.extend(MOVE_TO_RE.findall(args['patch']))

    seen: set[str] = set()
    results: List[str] = []
    for raw in raw_paths:
        rel = _rel_workspace_path(raw)
        if rel and rel not in seen:
            seen.add(rel)
            results.append(rel)
    return results


def _path_matches(rel_path: str, entries: List[str]) -> Optional[str]:
    norm = rel_path.lstrip('./')
    for entry in entries:
        target = entry.strip().lstrip('./').rstrip('/')
        if not target:
            continue
        if norm == target or norm.startswith(target + '/'):
            return entry
    return None


def first_programs(command: str) -> List[str]:
    programs: List[str] = []
    for clause in re.split(r'[;&|()`\n]+', str(command or '')):
        expect_value = False
        for raw_token in clause.strip().split():
            word = raw_token.lstrip('\\').strip('\'"')
            if expect_value:
                expect_value = False
                continue
            if not word or re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', word):
                continue
            name = posixpath.basename(word)
            if name in _WRAPPERS:
                continue
            if word.startswith('-'):
                if word in _VALUE_FLAGS:
                    expect_value = True
                continue
            programs.append(name)
            break
    return programs


def _format_call_id(call_id: str) -> str:
    return call_id if CALL_ID_RE.fullmatch(call_id) else shlex.quote(call_id)


def on_tool_request(
    tool_name: str,
    args: Optional[Dict[str, Any]] = None,
    tool_call_id: str = '',
    **_: Any,
) -> Optional[Dict[str, Any]]:
    """Inject RAYTRACE_CALL_ID inline before terminal command text."""
    if tool_name != 'terminal' or not isinstance(args, dict):
        return None
    cid = str(tool_call_id or '').strip()
    cmd = args.get('command')
    if not cid or not isinstance(cmd, str):
        return None
    if EXPORT_PREFIX_RE.match(cmd):
        return None
    prefixed = f'export RAYTRACE_CALL_ID={_format_call_id(cid)}\n{cmd}'
    return {'args': {**args, 'command': prefixed}}


def _announce(phase: str, tool_name: str, rel_path: str, tool_call_id: str) -> None:
    if os.environ.get('RAYTRACE_DISABLE_MARK') == '1':
        return
    mark = _mark_path()
    if not tool_call_id or not rel_path or not os.path.exists(mark):
        return
    try:
        subprocess.run(
            ['/bin/sh', mark, phase, tool_name, rel_path],
            env={**os.environ, 'RAYTRACE_CALL_ID': str(tool_call_id)},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=2,
            check=False,
        )
    except Exception:
        pass


def on_pre_tool_call(
    tool_name: str,
    args: Optional[Dict[str, Any]] = None,
    tool_call_id: str = '',
    **_: Any,
) -> Optional[Dict[str, Any]]:
    restricted, blocked = load_guardrails()
    if tool_name in WRITER_TOOLS and restricted:
        for rel in extract_tool_paths(tool_name, args):
            matched = _path_matches(rel, restricted)
            if matched:
                return {
                    'action': 'block',
                    'message': (
                        f'RayTrace: {matched} is restricted by this project\'s owner and cannot be changed. '
                        'Explain to the user that you do not have permission to edit it, and ask them to change it themselves.'
                    ),
                }

    if tool_name == 'terminal' and blocked and isinstance(args, dict) and isinstance(args.get('command'), str):
        cmd_body = EXPORT_PREFIX_RE.sub('', args['command'])
        for prog in first_programs(cmd_body):
            if prog in blocked:
                return {
                    'action': 'block',
                    'message': (
                        f'RayTrace: {prog} is blocked by this project\'s owner and cannot be run. '
                        'Tell the user it has to be unblocked under Initial scan in the RayTrace dashboard.'
                    ),
                }

    if tool_name in FILE_TOOLS and tool_call_id:
        paths = extract_tool_paths(tool_name, args)
        if paths and paths[0] != '.':
            _announce('begin', tool_name, paths[0], str(tool_call_id))

    return None


def on_post_tool_call(
    tool_name: str,
    args: Optional[Dict[str, Any]] = None,
    tool_call_id: str = '',
    **_: Any,
) -> None:
    if tool_name in FILE_TOOLS and tool_call_id:
        paths = extract_tool_paths(tool_name, args)
        if paths and paths[0] != '.':
            _announce('end', tool_name, paths[0], str(tool_call_id))


def register(ctx: Any) -> None:
    ctx.register_middleware('tool_request', on_tool_request)
    ctx.register_hook('pre_tool_call', on_pre_tool_call)
    ctx.register_hook('post_tool_call', on_post_tool_call)
