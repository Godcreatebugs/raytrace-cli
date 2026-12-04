import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { paths } from './paths.mjs';
import { openEvidenceStore } from '../proxy/evidence-store.mjs';
import { readTraces } from '../proxy/trace-view.mjs';
import { formatTraceHtml } from './export-html.mjs';
import { formatTraceOtlp, sendOtlp } from './otlp-export.mjs';

const VERSION = '1.0.0';
export const FORMATS = ['markdown', 'json', 'html', 'otlp'];
export const DATASET_SCHEMA_VERSION = '1.0.0';

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{12,}/i,
  /gh[pousr]_[A-Za-z0-9_]{16,}/i,
  /AIza[0-9A-Za-z_-]{20,}/i,
  /(Bearer\s+)[A-Za-z0-9._-]{8,}/i,
  /((?:api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*["']?)[^\s"',;&]+/i,
];

function redactString(input, state = { redacted: false }) {
  if (typeof input !== 'string') return input;
  let out = input;
  for (const basePattern of SECRET_PATTERNS) {
    const matcher = new RegExp(basePattern.source, basePattern.flags.includes('g') ? basePattern.flags : `${basePattern.flags}g`);
    if (matcher.test(out)) {
      state.redacted = true;
      out = out.replace(matcher, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'));
    }
  }
  return out;
}

function redactValue(value, state) {
  if (typeof value === 'string') return redactString(value, state);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, state));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(?:secret|token|password|passwd|api[_-]?key|authorization)/i.test(k) && typeof v === 'string') {
        state.redacted = true;
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, state);
      }
    }
    return out;
  }
  return value;
}

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeCodeBlock(content, lang = '') {
  const text = content !== null && typeof content === 'object' ? JSON.stringify(content, null, 2) : String(content ?? '');
  const matches = text.match(/`+/g) || [];
  let maxBackticks = 3;
  for (const m of matches) {
    if (m.length >= maxBackticks) maxBackticks = m.length + 1;
  }
  const fence = '`'.repeat(maxBackticks);
  return `${fence}${lang}\n${text}\n${fence}`;
}

export function formatTraceJson(trace) {
  const exported = {
    version: VERSION,
    exported_at: new Date().toISOString(),
    trace: {
      id: trace.id,
      provider: trace.provider,
      model: trace.model,
      status: trace.status ?? 'unknown',
      title: trace.title ?? null,
      prompt: trace.promptRaw ?? null,
      answer: trace.answer ?? null,
      started_at: trace.startedAt ?? null,
      ended_at: trace.endedAt ?? null,
      sandbox_id: trace.sandboxId ?? null,
      fork_id: trace.forkId ?? null,
      requests: (trace.requests ?? []).map((r) => ({
        id: r.id,
        model: r.model,
        started_at: r.startedAt,
        completed_at: r.completedAt,
        cost: r.cost ?? null,
        input_tokens: r.input_tokens ?? null,
        output_tokens: r.output_tokens ?? null,
      })),
      events: (trace.events ?? []).map((e) => {
        let raw = null;
        if (e.raw) {
          try { raw = typeof e.raw === 'string' ? JSON.parse(e.raw) : e.raw; } catch { raw = e.raw; }
        }
        return {
          kind: e.kind,
          title: e.title,
          status: e.status,
          timestamp: e.time ?? e.timestamp,
          raw,
        };
      }),
      evidence: trace.evidence ?? [],
      call_verifications: trace.callVerifications ?? [],
    },
  };
  return JSON.stringify(exported, null, 2);
}

export function formatTraceMarkdown(trace) {
  const lines = [];
  lines.push(`# Trace ${trace.id}`);
  lines.push('');
  lines.push(`- **Exported:** ${new Date().toISOString()}`);
  lines.push(`- **Format Version:** ${VERSION}`);
  lines.push(`- **Status:** \`${trace.status ?? 'unknown'}\``);
  lines.push(`- **Model:** \`${trace.model ?? 'unknown'}\``);
  lines.push(`- **Provider:** \`${trace.provider ?? 'unknown'}\``);
  lines.push(`- **Started At:** ${trace.startedAt ?? 'unknown'}`);
  lines.push(`- **Ended At:** ${trace.endedAt ?? 'unknown'}`);

  let totalCost = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasTokenData = false;

  for (const r of trace.requests ?? []) {
    if (r.cost != null) totalCost = (totalCost ?? 0) + r.cost;
    if (r.input_tokens != null) { totalInputTokens += r.input_tokens; hasTokenData = true; }
    if (r.output_tokens != null) { totalOutputTokens += r.output_tokens; hasTokenData = true; }
  }

  lines.push(`- **Cost:** \`${totalCost != null ? `$${totalCost.toFixed(4)}` : 'unknown'}\``);
  if (hasTokenData) {
    lines.push(`- **Tokens:** ${totalInputTokens} input · ${totalOutputTokens} output`);
  }

  lines.push('');
  lines.push('## Prompt');
  lines.push('');
  lines.push(escapeHtml(trace.promptRaw || trace.title || '(no prompt recorded)'));
  lines.push('');

  if (trace.answer) {
    lines.push('## Final Answer');
    lines.push('');
    lines.push(escapeHtml(trace.answer));
    lines.push('');
  }

  lines.push('## Timeline & Tool Calls');
  lines.push('');

  if (!trace.events || !trace.events.length) {
    lines.push('*(No events recorded)*');
  } else {
    for (const ev of trace.events) {
      lines.push(`### ${escapeHtml(ev.title)}`);
      lines.push(`- **Kind:** \`${ev.kind}\``);
      lines.push(`- **Status:** \`${ev.status || 'unknown'}\``);
      lines.push(`- **Timestamp:** ${ev.time ?? ev.timestamp ?? 'unknown'}`);

      let rawObj = null;
      if (ev.raw) {
        try { rawObj = typeof ev.raw === 'string' ? JSON.parse(ev.raw) : ev.raw; } catch { rawObj = ev.raw; }
      }

      if (rawObj?.call_id) {
        lines.push(`- **Call ID:** \`${rawObj.call_id}\``);
      }
      if (rawObj?.output !== undefined) {
        lines.push('');
        lines.push('**Output:**');
        lines.push(safeCodeBlock(rawObj.output));
      } else if (rawObj?.arguments || rawObj?.input) {
        lines.push('');
        lines.push('**Arguments:**');
        lines.push(safeCodeBlock(rawObj.arguments || rawObj.input, 'json'));
      }
      lines.push('');
    }
  }

  if (trace.callVerifications && trace.callVerifications.length) {
    lines.push('## Observed Execution');
    lines.push('');
    for (const v of trace.callVerifications) {
      lines.push(`- **${escapeHtml(v.name || 'tool')}** (\`${v.call_id}\`): ` +
        `status=\`${v.status || (v.verified ? 'verified' : 'unverified')}\`` +
        `${v.proposed ? ` · proposed: \`${escapeHtml(v.proposed)}\`` : ''}` +
        `${v.error ? ` · error: \`${escapeHtml(v.error)}\`` : ''}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function parseSinceMs(since) {
  if (!since) return null;
  const ms = Date.parse(String(since).trim());
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid --since date: "${since}". Expected a valid date or ISO-8601 timestamp.`);
  }
  return ms;
}

export function filterDatasetTraces(traces, { since = null, agent = null } = {}) {
  const sinceMs = parseSinceMs(since);
  const agentFilter = typeof agent === 'string' && agent.trim() ? agent.trim().toLowerCase() : null;

  return (Array.isArray(traces) ? traces : []).filter((trace) => {
    if (sinceMs != null) {
      const startMs = Date.parse(trace?.startedAt ?? trace?.endedAt ?? '');
      if (!Number.isFinite(startMs) || startMs < sinceMs) return false;
    }
    if (agentFilter) {
      const provider = String(trace?.provider ?? '').toLowerCase();
      const model = String(trace?.model ?? '').toLowerCase();
      if (!provider.includes(agentFilter) && !model.includes(agentFilter)) return false;
    }
    return true;
  });
}

function toolArgumentsMap(trace) {
  const map = new Map();
  for (const ev of trace?.events ?? []) {
    if (!ev?.raw) continue;
    let raw = null;
    try { raw = typeof ev.raw === 'string' ? JSON.parse(ev.raw) : ev.raw; } catch { continue; }
    const callId = raw?.call_id ?? null;
    const args = raw?.arguments ?? raw?.input ?? raw?.function?.arguments ?? null;
    if (callId && args !== null && !map.has(callId)) {
      map.set(callId, args);
    }
  }
  return map;
}

function agentNotesByExchange(trace) {
  const notes = new Map();
  for (const ev of trace?.events ?? []) {
    if (ev?.title !== 'Model answer' || !ev?.exchange_id) continue;
    let text = '';
    if (ev.raw) {
      try {
        const parsed = typeof ev.raw === 'string' ? JSON.parse(ev.raw) : ev.raw;
        if (typeof parsed?.content === 'string') text = parsed.content;
        else if (Array.isArray(parsed?.content)) text = parsed.content.map((p) => p?.text || p?.content || '').filter(Boolean).join('\n');
        else if (typeof parsed?.text === 'string') text = parsed.text;
      } catch {
        text = ev.detail ?? '';
      }
    } else {
      text = ev.detail ?? '';
    }
    if (text.trim()) {
      const prev = notes.get(ev.exchange_id) ?? [];
      prev.push(text.trim());
      notes.set(ev.exchange_id, prev);
    }
  }
  return notes;
}

function detectClaimMismatches(trace) {
  if (Array.isArray(trace?.claimFlags)) return trace.claimFlags;
  const flags = [];
  const calls = Array.isArray(trace?.callVerifications) ? trace.callVerifications : [];
  const notesMap = agentNotesByExchange(trace);

  for (const [exchangeId, texts] of notesMap.entries()) {
    const joined = texts.join(' ');
    const claimsBuild = /\b(?:build\s+(?:succeeded|passed)|compiled\s+(?:successfully|cleanly)|built\s+(?:successfully|cleanly))\b/i.test(joined);
    const claimsInstall = /\b(?:installed|added)\s+(?:the\s+)?(?:package|dependencies|packages|deps)\b/i.test(joined);
    if (!claimsBuild && !claimsInstall) continue;

    const exCalls = calls.filter((c) => c.exchange_id === exchangeId);
    const failedCall = exCalls.find((c) => (typeof c.exit_code === 'number' && c.exit_code !== 0) || c.status === 'failed' || c.status === 'not_executed');
    if (failedCall) {
      flags.push({
        reason: failedCall.status === 'not_executed' ? 'not_executed' : 'failed_run',
        exchange_id: exchangeId,
        evidence: { matched_calls: [{ call_id: failedCall.call_id ?? null }] },
      });
    } else if (!exCalls.length) {
      flags.push({
        reason: 'no_matching_run',
        exchange_id: exchangeId,
        evidence: { matched_calls: [] },
      });
    }
  }
  return flags;
}

export function buildDatasetRecords(traces, exportedAt = new Date().toISOString()) {
  const records = [];
  for (const trace of Array.isArray(traces) ? traces : []) {
    const argsByCall = toolArgumentsMap(trace);
    const notesMap = agentNotesByExchange(trace);
    const claimFlags = detectClaimMismatches(trace);
    const calls = Array.isArray(trace.callVerifications) ? trace.callVerifications : [];

    calls.forEach((call, stepIndex) => {
      const redactionState = { redacted: false };
      const rawArgs = call.call_id && argsByCall.has(call.call_id) ? argsByCall.get(call.call_id) : null;
      const saidText = call.exchange_id && notesMap.has(call.exchange_id) ? notesMap.get(call.exchange_id).join(' ') : null;

      const matchedFlags = claimFlags.filter((flag) => {
        const tiedToCall = Array.isArray(flag?.evidence?.matched_calls)
          && flag.evidence.matched_calls.some((mc) => call.call_id && mc.call_id === call.call_id);
        const tiedToExchange = Boolean(call.exchange_id && flag?.exchange_id && flag.exchange_id === call.exchange_id);
        return tiedToCall || tiedToExchange;
      });

      const status = call.status ?? null;
      const exitCode = typeof call.exit_code === 'number' ? call.exit_code : null;
      const executed = status === 'not_executed'
        ? false
        : Boolean(call.verified || call.kernel_confirmed || (exitCode != null && exitCode !== 0) || status === 'completed' || status === 'failed');

      let succeeded = null;
      if (!executed || status === 'not_executed') {
        succeeded = false;
      } else if (exitCode != null) {
        succeeded = exitCode === 0;
      } else if (status === 'completed') {
        succeeded = true;
      } else if (status === 'failed' || status === 'killed') {
        succeeded = false;
      }

      const filesChanged = Array.isArray(call.snapshot?.changes)
        ? call.snapshot.changes.map((ch) => ({
          status: ch?.status ?? null,
          path: redactValue(ch?.path ?? null, redactionState),
        }))
        : [];

      const processes = Array.isArray(call.descendants)
        ? call.descendants.map((p) => ({
          pid: p?.pid ?? null,
          status: p?.status ?? null,
          exit_code: typeof p?.exit_code === 'number' ? p.exit_code : null,
          argv: redactValue(Array.isArray(p?.argv) ? p.argv : null, redactionState),
        }))
        : [];

      records.push({
        schema_version: DATASET_SCHEMA_VERSION,
        exported_at: exportedAt,
        trace_id: trace.id,
        session_id: trace.sandboxId ?? trace.forkId ?? null,
        exchange_id: call.exchange_id ?? null,
        step_index: stepIndex,
        timestamp: trace.startedAt ?? null,
        agent: {
          provider: trace.provider ?? null,
          model: trace.model ?? null,
        },
        call: {
          call_id: call.call_id ?? null,
          tool: call.name ?? 'tool',
          kind: call.kind ?? null,
          category: call.category ?? null,
          proposed: redactValue(call.proposed ?? null, redactionState),
          arguments: redactValue(rawArgs, redactionState),
          agent_said: redactValue(saidText, redactionState),
        },
        observed: {
          verified: Boolean(call.verified),
          kernel_confirmed: Boolean(call.kernel_confirmed),
          status,
          exit_code: exitCode,
          error: redactValue(call.error ?? null, redactionState),
          pid: call.pid ?? null,
          argv: redactValue(Array.isArray(call.argv) ? call.argv : null, redactionState),
          processes,
          files_changed: filesChanged,
        },
        labels: {
          executed,
          succeeded,
          claimed_but_unverified: matchedFlags.length > 0,
          claim_reasons: matchedFlags.map((f) => f.reason).filter(Boolean),
        },
        human_labels: {
          correct: null,
          first_bad_step: null,
          reason: null,
        },
        redaction: {
          redacted: redactionState.redacted,
        },
      });
    });
  }
  return records;
}

export function formatDatasetJsonl(traces, exportedAt = new Date().toISOString()) {
  const records = buildDatasetRecords(traces, exportedAt);
  return records.map((row) => JSON.stringify(row)).join('\n') + (records.length ? '\n' : '');
}

function writeOutputFile(output, content) {
  const outPath = resolve(output);
  try {
    writeFileSync(outPath, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`File already exists: ${outPath}. Refusing to overwrite.`);
    }
    throw error;
  }
}

export async function exportCommand(traceId, { format = 'markdown', output = null, dataset = false, since = null, agent = null } = {}) {
  const dbPath = paths.database;

  if (dataset) {
    parseSinceMs(since);
    if (!existsSync(dbPath)) {
      throw new Error(`No evidence database found at ${dbPath}. Has raytrace been started?`);
    }
    const store = openEvidenceStore(dbPath, { readOnly: true });
    let filteredTraces;
    try {
      const traces = await readTraces(store, { includeHistory: true, evidence: true });
      filteredTraces = filterDatasetTraces(traces, { since, agent });
    } finally {
      store.close();
    }

    const content = formatDatasetJsonl(filteredTraces);
    if (output) {
      writeOutputFile(output, content);
      return content;
    }
    console.log(content.trimEnd());
    return content;
  }

  if (!traceId || !traceId.trim()) {
    throw new Error('Trace ID is required. Usage: raytrace export <trace-id> [--format json|markdown|html|otlp] [--output <file>]');
  }
  const cleanId = traceId.trim();
  const cleanFormat = format?.toLowerCase() ?? 'markdown';
  if (!FORMATS.includes(cleanFormat)) {
    throw new Error(`Invalid format: ${format}. Expected 'markdown', 'json', 'html' or 'otlp'.`);
  }

  if (!existsSync(dbPath)) {
    throw new Error(`No evidence database found at ${dbPath}. Has raytrace been started?`);
  }

  const store = openEvidenceStore(dbPath, { readOnly: true });
  let trace;
  try {
    const traces = await readTraces(store, { turnId: cleanId, includeHistory: true, evidence: true, includeActivity: cleanFormat === 'otlp' });
    trace = traces.find((t) => t.id === cleanId) || traces[0];
  } finally {
    store.close();
  }

  if (!trace) {
    throw new Error(`Trace not found: ${cleanId}`);
  }

  const content = cleanFormat === 'json' ? formatTraceJson(trace)
    : cleanFormat === 'html' ? formatTraceHtml(trace)
      : cleanFormat === 'otlp' ? formatTraceOtlp(trace)
      : formatTraceMarkdown(trace);

  if (output) {
    writeOutputFile(output, content);
    if (cleanFormat === 'otlp' && process.env.RAYTRACE_OTLP_ENDPOINT) await sendOtlp(content, process.env.RAYTRACE_OTLP_ENDPOINT);
    return content;
  }

  if (cleanFormat === 'otlp' && process.env.RAYTRACE_OTLP_ENDPOINT) await sendOtlp(content, process.env.RAYTRACE_OTLP_ENDPOINT);
  console.log(content);
  return content;
}