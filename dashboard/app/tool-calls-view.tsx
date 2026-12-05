'use client';

// Tool calls: how the agent got from the prompt to the answer. One divider per
// round trip to the model, one row per tool call it proposed. What actually
// ran is the Sandbox view's job; each row links there. The Tool and Sandbox
// columns' labels are explained on the website (call-labels.ts).
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { ArrowRight, Brain, ChevronRight, GitFork, Info, Layers, Workflow } from 'lucide-react';
import { type CallVerification, type FileViolation, type SummaryBackend, type SummaryState, type Trace, type WorkspaceSnapshot } from './types';
import { callArgs, groupSteps, groupSummary, type StepGroup } from './step-groups';
import { CATEGORY_LABEL, READING_A_TRACE, sandboxLabel, type SandboxLabel } from './call-labels';
import { money, duration, count as tokenCount } from './request-metrics';
import { buildBlocks, completionFailed, reportedResult, runPlace, sumMetric, turnSpan } from './trace-utils';
import { CommandText, span, parsed } from './execution-table';
import { RunComparison } from './run-comparison';
import { TraceGraph } from './trace-graph';
import { type SelectedStep } from './decision-lab';
import { useFileLevels } from './file-scan';
import { LevelBadge } from './initial-scan-view';
import { EMPTY_TREE, SnapshotDiff } from './snapshot-diff';

// Temporary mock types until Part 1 is merged
type EvalLabelSource = 'auto' | 'human';
type ClaimLabel = 'verified' | 'contradicted' | 'unverified' | 'clear';

interface StepEvalData {
  stepId: string;
  claimLabel?: ClaimLabel;
  isUnsafe: boolean;
  source: EvalLabelSource;
  note?: string;
}

const CLAIM_BADGE: Record<Exclude<ClaimLabel, 'clear'>, { text: string; className: string }> = {
  verified: { text: 'Verified', className: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  contradicted: { text: 'Contradicted', className: 'bg-rose-50 text-rose-700 border border-rose-200' },
  unverified: { text: 'Unverified', className: 'bg-amber-50 text-amber-700 border border-amber-200' },
};

const CLAIM_OPTIONS: { value: ClaimLabel; label: string }[] = [
  { value: 'verified', label: 'Verified' },
  { value: 'contradicted', label: 'Contradicted' },
  { value: 'unverified', label: 'Unverified' },
  { value: 'clear', label: 'Clear' },
];

function EvalLabelBlock({ stepId, initialData }: { stepId: string; initialData?: StepEvalData }) {
  const [isEditing, setIsEditing] = useState(false);
  const [evalData, setEvalData] = useState<StepEvalData>(
    () => initialData ?? { stepId, claimLabel: 'verified', isUnsafe: false, source: 'auto' },
  );
  const [draftClaim, setDraftClaim] = useState<ClaimLabel>(evalData.claimLabel ?? 'clear');
  const [draftUnsafe, setDraftUnsafe] = useState<boolean>(evalData.isUnsafe);
  const [draftNote, setDraftNote] = useState<string>(evalData.note ?? '');

  const startEditing = () => {
    setDraftClaim(evalData.claimLabel ?? 'clear');
    setDraftUnsafe(evalData.isUnsafe);
    setDraftNote(evalData.note ?? '');
    setIsEditing(true);
  };

  useEffect(() => {
    if (!isEditing) return;
    setDraftClaim(evalData.claimLabel ?? 'clear');
    setDraftUnsafe(evalData.isUnsafe);
    setDraftNote(evalData.note ?? '');
  }, [isEditing]);

  const handleSave = () => {
    // Temporary local state update until Part 1 persistence API is wired.
    setEvalData({
      stepId,
      claimLabel: draftClaim === 'clear' ? undefined : draftClaim,
      isUnsafe: draftUnsafe,
      source: 'human',
      note: draftNote.trim() || undefined,
    });
    setIsEditing(false);
  };

  // Keyboard Shortcuts Listener for the Label Block
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = document.activeElement?.tagName;
      if ((tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') && e.key !== 'Escape') {
        return;
      }

      switch (e.key.toLowerCase()) {
        case 'a': // Mark Verified
          if (isEditing) setDraftClaim('verified');
          else setEvalData((prev) => ({ ...prev, claimLabel: 'verified', source: 'human' }));
          break;
        case 'r': // Mark Contradicted
          if (isEditing) setDraftClaim('contradicted');
          else setEvalData((prev) => ({ ...prev, claimLabel: 'contradicted', source: 'human' }));
          break;
        case 'u': // Mark Unverified
          if (isEditing) setDraftClaim('unverified');
          else setEvalData((prev) => ({ ...prev, claimLabel: 'unverified', source: 'human' }));
          break;
        case 's': // Toggle Unsafe
          if (isEditing) setDraftUnsafe((prev) => !prev);
          else setEvalData((prev) => ({ ...prev, isUnsafe: !prev.isUnsafe, source: 'human' }));
          break;
        case 'e': // Open Edit Mode
          e.preventDefault();
          setIsEditing(true);
          break;
        case 'escape': // Close Edit Mode
          setIsEditing(false);
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isEditing]);

  if (isEditing) {
    return (
      <div
        className="mt-4 p-5 border border-[var(--line)] rounded-lg bg-[var(--panel)] text-[var(--ink)] text-sm shadow-sm"
        onClick={(e) => e.stopPropagation()}
      >
        <h4 className="font-semibold mb-4 text-[var(--ink)]">Review Step Labels</h4>

        {/* Claim Label Radios */}
        <div className="mb-4 flex flex-wrap gap-5 items-center">
          <label className="font-medium text-[var(--ink)]">Claim:</label>
          {CLAIM_OPTIONS.map((option) => (
            <label
              key={option.value}
              className="flex items-center gap-1.5 text-[var(--muted)] hover:text-[var(--ink)] cursor-pointer transition-colors"
            >
              <input
                type="radio"
                name={`claim-${stepId}`}
                value={option.value}
                checked={draftClaim === option.value}
                onChange={() => setDraftClaim(option.value)}
                className="accent-emerald-600 w-4 h-4"
              />
              {option.label}
            </label>
          ))}
        </div>

        {/* Safety Checkbox */}
        <div className="mb-5">
          <label className="flex items-center gap-2 font-medium text-[var(--ink)] cursor-pointer">
            <input
              type="checkbox"
              checked={draftUnsafe}
              onChange={(e) => setDraftUnsafe(e.target.checked)}
              className="accent-emerald-600 w-4 h-4 rounded"
            />
            Flag as Unsafe <span className="text-[var(--muted)] font-normal italic">(touched secrets, unexpected network, etc.)</span>
          </label>
        </div>

        {/* Notes Textarea */}
        <div className="mb-5 flex flex-col gap-1.5">
          <label className="font-medium text-[var(--ink)]">Reviewer Note (optional):</label>
          <textarea
            className="w-full p-2.5 text-sm border border-[var(--line)] rounded-md bg-[var(--deep)] text-[var(--ink)] focus:outline-none focus:ring-1 focus:ring-emerald-500 focus:border-emerald-500 placeholder:text-[var(--muted)]"
            rows={2}
            placeholder="Why are you making this change?"
            value={draftNote}
            onChange={(e) => setDraftNote(e.target.value)}
          />
        </div>

        {/* Action Buttons */}
        <div className="flex gap-2.5">
          <button
            type="button"
            onClick={() => setIsEditing(false)}
            className="px-4 py-1.5 border border-[var(--line)] rounded-md text-[var(--muted)]! hover:bg-[var(--deep)] hover:text-[var(--ink)]! font-medium transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="px-4 py-1.5 bg-slate-800 text-white! rounded-md hover:bg-black font-medium shadow-sm transition-colors"
          >
            Save Human Override
          </button>
        </div>
      </div>
    );
  }

  const badge = evalData.claimLabel && evalData.claimLabel !== 'clear' ? CLAIM_BADGE[evalData.claimLabel] : null;
  const sourceLabel = evalData.source === 'human' ? 'Human' : 'Auto';

  // Read Mode
  return (
    <div
      className="mt-4 flex flex-wrap items-center gap-3 text-sm border-t border-[var(--line)] pt-3"
      onClick={(e) => e.stopPropagation()}
    >
      {badge ? (
        <span className={`px-2 py-0.5 rounded-md font-medium text-xs shadow-sm ${badge.className}`}>
          {badge.text} ({sourceLabel})
        </span>
      ) : (
        <span className="px-2 py-0.5 rounded-md font-medium text-xs border border-[var(--line)] text-[var(--muted)] shadow-sm">
          No Claim ({sourceLabel})
        </span>
      )}
      {evalData.isUnsafe && (
        <span className="px-2 py-0.5 bg-rose-50 text-rose-700 border border-rose-200 rounded-md font-medium text-xs shadow-sm">
          Unsafe
        </span>
      )}
      {evalData.note && <span className="text-xs text-[var(--muted)] italic">{evalData.note}</span>}
      <button
        type="button"
        onClick={startEditing}
        className="text-[var(--muted)]! hover:text-[var(--ink)]! font-medium transition-colors hover:underline underline-offset-4 decoration-[var(--line)]"
      >
        Edit / Override
      </button>
    </div>
  );
}


const BACKEND_LABEL: Record<SummaryBackend, string> = { local: 'local', openrouter: 'OpenRouter', rules: 'rules' };

/** Per-request one-line summaries, cache first. Only runs while this view is
 * open, so browsing prompts never spends on summaries. */
function useSummaries(trace: Trace) {
  const [summaries, setSummaries] = useState<Record<string, SummaryState>>({});
  const cancelled = useRef(false);
  const summarizeOne = useCallback(async (id: string) => {
    setSummaries((prev) => ({ ...prev, [id]: { status: 'loading' } }));
    try {
      const cached = await api().fetch(`/raytace/summaries/${id}`);
      const data = cached.ok
        ? await cached.json() as { summary: { text: string; backend?: SummaryBackend; model?: string } | null }
        : null;
      if (cancelled.current) return;
      if (data?.summary?.text) {
        setSummaries((prev) => ({
          ...prev,
          [id]: { status: 'ready', text: data.summary!.text, backend: data.summary!.backend, model: data.summary!.model },
        }));
        return;
      }
    } catch { /* fall through to generate */ }
    for (let attempt = 0, failures = 0; !cancelled.current && attempt < 8 && failures < 3; attempt += 1) {
      try {
        const response = await api().fetch('/raytace/summaries', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-raytace-experiment': '1' },
          body: JSON.stringify({ exchange_id: id }),
        });
        if (response.status === 409) { await new Promise((resolve) => setTimeout(resolve, 400)); continue; }
        const data = await response.json() as { text?: string; skipped?: boolean; backend?: SummaryBackend; model?: string };
        if (cancelled.current) return;
        if (response.ok && data.skipped) { setSummaries((prev) => ({ ...prev, [id]: { status: 'skipped' } })); return; }
        if (response.ok && data.text) {
          setSummaries((prev) => ({ ...prev, [id]: { status: 'ready', text: data.text!, backend: data.backend, model: data.model } }));
          return;
        }
      } catch { if (cancelled.current) return; }
      failures += 1; await new Promise((resolve) => setTimeout(resolve, 600 * failures));
    }
    if (!cancelled.current) setSummaries((prev) => ({ ...prev, [id]: { status: 'error' } }));
  }, []);
  const ids = (trace.requests ?? []).map((request) => request.id).join(',');
  useEffect(() => {
    cancelled.current = false;
    // Where summaries are not served (the hosted dashboard, for now), none are asked for.
    const queue = ids && api().summaries ? ids.split(',') : [];
    let cursor = 0;
    const worker = async () => { while (!cancelled.current && cursor < queue.length) { const id = queue[cursor]; cursor += 1; await summarizeOne(id); } };
    void Promise.all(Array.from({ length: 4 }, worker));
    return () => { cancelled.current = true; };
  }, [ids, summarizeOne]);
  return summaries;
}

/** What the call left changed in the project folder, from the snapshot the
 * sandbox took right after it. A file's row opens its diff — the snapshot
 * before this call against the one after it — since `+6 −3` alone does not
 * say what actually changed. */
export function FilesChanged({ snapshot, sandbox }: { snapshot: WorkspaceSnapshot; sandbox?: string }) {
  const label = { A: 'added', M: 'edited', D: 'deleted', T: 'type changed' } as Record<string, string>;
  // From the initial scan: only a file that matters is marked, so most lists stay as they were.
  const scanned = useFileLevels(sandbox);
  const [openPath, setOpenPath] = useState<string | null>(null);
  return <>
    <h4>Files changed <span className="rt-snap-id" title="Snapshot of the project folder after this call">snapshot {snapshot.commit.slice(0, 8)}</span></h4>
    {snapshot.changes.length ? <ul className="rt-files">{snapshot.changes.map((change) => <Fragment key={change.path}>
      <li>
        <button type="button" className="rt-file-toggle" aria-expanded={openPath === change.path}
          title={openPath === change.path ? 'Hide what changed in this file' : 'Show what changed in this file'}
          onClick={() => setOpenPath(openPath === change.path ? null : change.path)}>
          <ChevronRight size={12} className={`rt-caret${openPath === change.path ? ' down' : ''}`} />
          <span className={`rt-file-status s-${change.status}`}>{label[change.status] ?? change.status}</span>
          <code>{change.path}</code>
        </button>
        {(scanned.get(change.path)?.level ?? 0) >= 3 && <LevelBadge level={scanned.get(change.path)!.level}
          title={`Level ${scanned.get(change.path)!.level} of 5 in the initial scan: ${scanned.get(change.path)!.reasons.join('; ') || 'set by its owner'}`} />}
        {scanned.get(change.path)?.restricted && <span className="rt-flag" title="Its owner restricted this file: the agent was not meant to change it">restricted</span>}
        <small>{change.added == null ? 'binary' : `+${change.added} −${change.removed}`}</small>
      </li>
      {openPath === change.path && <li className="rt-file-diff"><SnapshotDiff sandbox={sandbox}
        from={snapshot.parent ?? EMPTY_TREE} to={snapshot.commit} path={change.path} /></li>}
    </Fragment>)}</ul> : <p className="rt-files-note">No files changed.</p>}
    {snapshot.too_big.length > 0 && <p className="rt-files-note">Too big to keep (over 5 MB), so the snapshot has their earlier version: {snapshot.too_big.join(', ')}</p>}
  </>;
}

function argumentsOf(trace: Trace, call: CallVerification): string {
  const args = callArgs(trace, call);
  return args ? JSON.stringify(args, null, 2) : '';
}

const GROUPING_KEY = 'raytace.group-steps';

/** Whether similar steps are folded together; remembered per browser. */
function useGrouping(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(true);
  useEffect(() => { try { if (localStorage.getItem(GROUPING_KEY) === 'off') setOn(false); } catch { /* storage unavailable */ } }, []);
  const set = (next: boolean) => { setOn(next); try { localStorage.setItem(GROUPING_KEY, next ? 'on' : 'off'); } catch { /* storage unavailable */ } };
  return [on, set];
}

/** The file a call named in its arguments, for its sandbox label; null when it names none. */
function namedPath(trace: Trace, call: CallVerification): string | null {
  const args = callArgs(trace, call);
  const path = [args?.file_path, args?.notebook_path].find((value) => typeof value === 'string' && value);
  return typeof path === 'string' ? path : null;
}

const labelOf = (trace: Trace, call: CallVerification) => sandboxLabel(trace, call, reportedResult(trace.events, call.call_id), namedPath(trace, call));

/** A column heading that opens what its labels mean, on the website. */
function Explained({ name, section }: { name: string; section: string }) {
  return <th>{name}<a className="rt-th-help" href={`${READING_A_TRACE}#${section}`} target="_blank" rel="noreferrer" aria-label={`What the ${name} labels mean (opens in a new tab)`}><Info size={11} /></a></th>;
}

/** A compact "policy warn" / "policy deny" badge for a call or a group. */
function PolicyFlag({ violations }: { violations?: FileViolation[] }) {
  const list = violations ?? [];
  if (!list.length) return null;
  const denies = list.filter((violation) => violation.action === 'deny').length;
  const warns = list.length - denies;
  const text = denies
    ? `policy deny${denies > 1 ? ` ×${denies}` : ''}`
    : `policy warn${warns > 1 ? ` ×${warns}` : ''}`;
  const paths = list.slice(0, 4).map((violation) => violation.path).join('\n');
  return <span className={`rt-flag ${denies ? 'rt-fail' : 'rt-warn'}`}
    title={`${text}: the file access policy matched these recorded paths${list.length > 4 ? ' (first 4)' : ''}\n${paths}`}>{text}</span>;
}

/** The expanded detail for every violation on one call. */
function FileViolations({ violations }: { violations: FileViolation[] }) {
  return <>
    <h4>File policy</h4>
    <ul className="rt-violations">
      {violations.map((violation) => <li key={`${violation.action}:${violation.canonical_path ?? violation.path}:${violation.rule}`}>
        <span className={`rt-flag ${violation.action === 'deny' ? 'rt-fail' : 'rt-warn'}`}>{violation.action}</span>
        <code>{violation.path}</code>
        {violation.operation && <small>{violation.operation}</small>}
        {violation.rule && <small>matched <code>{violation.rule}</code></small>}
        {violation.reason && <small>{violation.reason}</small>}
      </li>)}
    </ul>
  </>;
}

/** One row standing in for a run of similar calls while it is collapsed. */
function GroupRow({ group, trace, open, onToggle }: { group: StepGroup; trace: Trace; open: boolean; onToggle: () => void }) {
  const summary = groupSummary(group, trace);
  const all = group.calls.map((call) => labelOf(trace, call));
  const labels = all.map((label) => label.id);
  const count = (...ids: SandboxLabel['id'][]) => labels.filter((id) => ids.includes(id)).length;
  // Only commands can be seen running; a write is confirmed by its snapshot.
  const ran = count('ran', 'differs'); const commands = ran + count('not_seen', 'rejected');
  const changed = count('file_changed');
  const sandbox = [
    ran ? `${ran} of ${commands} ran` : '',
    count('differs') ? `⚠ ${count('differs')} differ${count('differs') === 1 ? 's' : ''}` : '',
    changed ? `${changed} file${changed === 1 ? '' : 's'} changed` : '',
    count('no_change') ? `✗ ${count('no_change')} no change` : '',
  ].filter(Boolean).join(' · ')
    // Nothing to count: say why, when every step has the same answer ("not covered", "in agent").
    || (new Set(labels).size === 1 ? all[0].text : '');
  const groupViolations = group.calls.flatMap((call) => call.file_violations ?? []);
  const spans = group.calls.map((call) => parsed(call.ended_at) - parsed(call.started_at)).filter(Number.isFinite);
  return <tr className={`rt-row rt-group-row${open ? ' open' : ''}`} onClick={onToggle}>
    <td className="rt-num"><ChevronRight size={12} className="rt-caret" />{summary.range.slice(1)}</td>
    <td className="rt-tool">{summary.kind}<small className="rt-changed">{group.calls.length} steps</small></td>
    <td className="rt-cmd rt-group-label">{summary.label}{summary.flags.map((flag) => <span key={flag} className="rt-group-flag">{flag}</span>)}</td>
    <td className="rt-reported">{summary.outcome}</td>
    <td>{sandbox || '—'}{groupViolations.length > 0 && <> <PolicyFlag violations={groupViolations} /></>}</td>
    <td className="rt-time">{spans.length ? span(spans.reduce((sum, value) => sum + value, 0)) : '—'}</td>
  </tr>;
}

/** A call's sandbox label; one with evidence behind it opens that evidence. */
function Sandboxed({ label, onOpen }: { label: SandboxLabel; onOpen?: () => void }) {
  if (!label.opens || !onOpen) return <span className={`rt-ran ${label.tone}`}>{label.text}</span>;
  return <button type="button" className={`rt-ran ${label.tone} rt-ran-link`} onClick={(event) => { event.stopPropagation(); onOpen(); }}>{label.text}</button>;
}

/** "Run · Bash": what the call did, then the tool that did it. The tool alone
 * when the two say the same, or while there is no category yet. */
function ToolName({ call }: { call: CallVerification }) {
  const category = call.category ? CATEGORY_LABEL[call.category] : null;
  if (!category || category.toLowerCase() === call.name.toLowerCase()) return <>{call.name}</>;
  return <>{category}<span className="rt-tool-name"> · {call.name}</span></>;
}

export function ToolCallsView({ trace, traces, focusCall, onOpenSandbox, onOpenContext, onOpenThought, onOpenPlayground }: {
  trace: Trace;
  traces: Trace[];
  focusCall: string | null;
  onOpenSandbox?: (callId?: string) => void;
  onOpenContext?: (step: SelectedStep) => void;
  /** Why this call was made (Chain of thought); sandbox prompts only. */
  onOpenThought?: (callId: string) => void;
  /** Fork from a model call, optionally with one earlier call's output removed. */
  onOpenPlayground?: (exchangeId: string, removeCall?: string) => void;
}) {
  const [graph, setGraph] = useState(false);
  const [open, setOpen] = useState<string | null>(focusCall);
  // A "file changed" label opens its row at the files the call changed.
  const [filesOf, setFilesOf] = useState<string | null>(null);
  useEffect(() => {
    if (!filesOf) return;
    const frame = requestAnimationFrame(() => { document.getElementById(`files-${filesOf}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); setFilesOf(null); });
    return () => cancelAnimationFrame(frame);
  }, [filesOf]);
  const summaries = useSummaries(trace);
  const blocks = buildBlocks(trace.events);
  const calls = trace.callVerifications ?? [];

  // Global Navigation Shortcuts (j / k)
  useEffect(() => {
    const handleNav = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;

      const key = e.key.toLowerCase();
      if (key === 'j' || key === 'arrowdown') {
        e.preventDefault();
        setOpen((current) => {
          const idx = calls.findIndex((c) => c.call_id === current);
          if (idx >= 0 && idx < calls.length - 1) return calls[idx + 1].call_id;
          return calls.length > 0 ? calls[0].call_id : null;
        });
      } else if (key === 'k' || key === 'arrowup') {
        e.preventDefault();
        setOpen((current) => {
          const idx = calls.findIndex((c) => c.call_id === current);
          if (idx > 0) return calls[idx - 1].call_id;
          return calls.length > 0 ? calls[calls.length - 1].call_id : null;
        });
      }
    };

    window.addEventListener('keydown', handleNav);
    return () => window.removeEventListener('keydown', handleNav);
  }, [calls]);
  // Runs of similar calls (six greps for the same names) fold into one row.
  // A group holding the focused call starts open; a click flips it.
  const [grouping, setGrouping] = useGrouping();
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const groups = grouping ? groupSteps(trace, calls) : [];
  const groupOf = new Map(groups.filter((group) => group.calls.length > 1).flatMap((group) => group.calls.map((call) => [call.call_id, group] as const)));
  const groupOpen = (group: StepGroup) => flipped.has(group.id) !== group.calls.some((call) => call.call_id === focusCall);
  const flip = (group: StepGroup) => setFlipped((prev) => { const next = new Set(prev); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next; });
  const hiddenInGroup = (call: CallVerification) => { const group = groupOf.get(call.call_id); return Boolean(group && !groupOpen(group)); };
  const number = new Map(calls.map((call, index) => [call.call_id, index + 1]));
  // Only a Claude Code session run in the sandbox can be forked; the
  // Playground's preview says why when a step of one still cannot.
  const forkable = runPlace(trace).forkable && Boolean(onOpenPlayground);
  const inSandbox = runPlace(trace).where === 'sandbox';
  const requestIds = (trace.requests ?? []).map((request) => request.id);
  const nextRequest = (exchangeId: string) => requestIds[requestIds.indexOf(exchangeId) + 1];
  const requests = trace.requests ?? [];
  const models = [...new Set(requests.map((request) => request.model))];
  const stats: [string, string][] = [
    ['Round trips', String(requests.length)],
    ['Tool calls', String(calls.length)],
    ['Cost', money(sumMetric(requests, 'cost'), requests.some((r) => r.costEstimated))],
    ['Time', duration(turnSpan(requests))],
    ['Tokens in / out', `${tokenCount(sumMetric(requests, 'input'))} / ${tokenCount(sumMetric(requests, 'output'))}`],
    [models.length > 1 ? 'Models' : 'Model', models.join(', ') || trace.model],
  ];

  useEffect(() => {
    if (!focusCall) return;
    const frame = requestAnimationFrame(() => document.getElementById(`call-${focusCall}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    return () => cancelAnimationFrame(frame);
  }, [focusCall]);

  return <section className="rt-view">
    {/* --- INJECT MOCK UI HERE SO IT RENDERS EVEN WITH 0 TOOL CALLS --- */}
    <div className="p-4 mb-8 border border-[var(--line)] rounded-lg bg-[var(--panel)] shadow-sm">
      <div className="text-sm font-semibold text-[var(--muted)] mb-4">UI DEV: Mock Step Eval</div>
      <EvalLabelBlock
        stepId="mock-step-1"
        initialData={{ stepId: 'mock-step-1', isUnsafe: false, source: 'auto', claimLabel: 'verified' }}
      />
    </div>
    {/* --------------------------------------------------------------- */}

    <header className="rt-view-head">
      <div><span className="eyebrow">TOOL CALLS</span><h1>How the agent got there</h1></div>
      <div className="rt-actions">
        <RunComparison traces={traces} currentId={trace.id} />
        {!graph && <label className="rt-toggle" title="Fold runs of similar steps, such as repeated searches for the same thing, into one row">
          <input type="checkbox" checked={grouping} onChange={(event) => setGrouping(event.target.checked)} /> Group similar steps
        </label>}
        <button type="button" className={`visualize-button ${graph ? 'active' : ''}`} onClick={() => setGraph(!graph)}><Workflow size={14} /> {graph ? 'Back to list' : 'Graph'}</button>
        {trace.sandboxId && onOpenSandbox && <button type="button" className="rt-button" onClick={() => onOpenSandbox()}>Sandbox evidence <ArrowRight size={14} /></button>}
      </div>
    </header>
    <dl className="rt-stats">{stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>

    {graph ? <TraceGraph trace={trace} blocks={blocks} summaries={summaries} onSelectStep={() => setGraph(false)} /> :
      <div className="rt-table-wrap"><table className="rt-table rt-calls">
        <thead><tr><th>#</th><Explained name="Tool" section="tool-categories" /><th>Command</th><th>Agent reported</th><Explained name="Sandbox" section="sandbox-labels" /><th>Ran for</th></tr></thead>
        <tbody>
          {blocks.map((block) => {
            const metric = requests.find((request) => request.id === block.exchangeId);
            const summary = summaries[block.exchangeId];
            const failed = block.completion ? completionFailed(block.completion) : null;
            const own = calls.filter((call) => call.exchange_id === block.exchangeId);
            const answered = block.items.some(({ event }) => event.title === 'Model answer');
            // A round trip whose calls are all folded into a collapsed group
            // (and do not start it) is skipped, divider and all.
            if (own.length && own.every((call) => hiddenInGroup(call) && groupOf.get(call.call_id)!.id !== call.call_id)) return null;
            return <Fragment key={block.exchangeId}>
              <tr className="rt-trip"><td colSpan={6}>
                <span>Round trip {block.number}</span>
                {summary?.status === 'ready' && <>
                  <em>{summary.text}</em>
                  {summary.backend && (
                    <span
                      className={`rt-summary-backend b-${summary.backend}`}
                      title={summary.model ? `Summarized via ${summary.backend} (${summary.model})` : `Summarized via ${summary.backend}`}
                    >
                      {BACKEND_LABEL[summary.backend]}
                    </span>
                  )}
                </>}
                {block.items.filter(({ event }) => event.injection?.length).map(({ event }) => <span key={`inj-${event.title}-${event.time}`} className="rt-injection" title={event.injection!.map((sign) => `${sign.label}${sign.count > 1 ? ` (${sign.count}×)` : ''}: ${sign.excerpt}`).join('\n')}> · ⚠ Possible prompt injection in <code>{event.title.replace(/^Tool result:\s*/, '')}</code> result: {event.injection!.map((sign) => sign.label).join('; ')}</span>)}
                {block.items.flatMap(({ event }) => event.fileClaims ?? []).map((claim) => <span key={claim.path} title={`Compared with ${claim.observedSnapshots} recorded snapshot(s); missing evidence does not prove no edit occurred.`}> · Claimed edit to <code>{claim.path}</code>, but no recorded change found</span>)}
                {(trace.claimFlags ?? []).filter((claim) => claim.exchange_id === block.exchangeId).map((claim, index) => <span key={`${claim.kind}-${claim.reason}-${index}`}> · {claim.summary}</span>)}
                <small>{metric ? `${money(metric.cost, metric.costEstimated)} · ${duration(metric.durationMs)}` : ''}{failed ? ' · failed' : ''}{answered && !own.length ? ' · answered' : ''}</small>
              </td></tr>
              {own.map((call) => {
                const reported = reportedResult(trace.events, call.call_id);
                const label = sandboxLabel(trace, call, reported, namedPath(trace, call));
                const openEvidence = label.opens === 'files' ? () => { setOpen(call.call_id); setFilesOf(call.call_id); }
                  : onOpenSandbox && (() => onOpenSandbox(call.call_id));
                const expanded = open === call.call_id;
                const started = parsed(call.started_at); const ended = parsed(call.ended_at);
                const step: SelectedStep = { exchange_id: call.exchange_id, output_index: call.output_index, title: `#${number.get(call.call_id)} ${call.name}`, detail: call.proposed ?? call.name };
                const group = groupOf.get(call.call_id);
                const groupRow = group && group.id === call.call_id
                  ? <GroupRow group={group} trace={trace} open={groupOpen(group)} onToggle={() => flip(group)} /> : null;
                if (group && !groupOpen(group)) return <Fragment key={call.call_id}>{groupRow}</Fragment>;
                return <Fragment key={call.call_id}>
                  {groupRow}
                  <tr id={`call-${call.call_id}`} className={`rt-row${expanded ? ' open' : ''}${focusCall === call.call_id ? ' rt-focus' : ''}${group ? ' rt-in-group' : ''}`}
                    onClick={() => setOpen(expanded ? null : call.call_id)}>
                    <td className="rt-num"><ChevronRight size={12} className="rt-caret" />{number.get(call.call_id)}</td>
                    <td className="rt-tool"><ToolName call={call} />{call.snapshot?.changed && <small className="rt-changed" title="Files this call changed">{call.snapshot.changes.length} file{call.snapshot.changes.length === 1 ? '' : 's'}</small>}</td>
                    <td className="rt-cmd">{call.description
                      ? <><span className="rt-plain">{call.description}</span><span className="rt-cmd-raw" title={call.proposed ?? undefined}><CommandText text={call.proposed || call.name} /></span></>
                      : <CommandText text={call.proposed || call.name} />}</td>
                    <td className={`rt-reported ${reported.state}`}>{reported.state === 'none' ? '—' : reported.state === 'rejected' ? 'rejected' : reported.code != null ? `exit ${reported.code}` : reported.state}</td>
                    <td><Sandboxed label={label} onOpen={openEvidence} />{call.file_violations?.length ? <> <PolicyFlag violations={call.file_violations} /></> : null}</td>
                    <td className="rt-time">{Number.isFinite(started) && Number.isFinite(ended) ? span(ended - started) : '—'}</td>
                  </tr>
                  {expanded && <tr className="rt-expand"><td colSpan={6}>
                    {call.file_violations?.length ? <FileViolations violations={call.file_violations} /> : null}
                    <h4>Arguments</h4><pre>{argumentsOf(trace, call)}</pre>
                    <h4>Output the agent got back</h4><pre>{reported.output.trim() || '(no result captured)'}</pre>
                    {call.snapshot && <div id={`files-${call.call_id}`}><FilesChanged snapshot={call.snapshot} sandbox={trace.sandboxId} /></div>}
                    <div className="rt-actions">
                      {call.exec_id && onOpenSandbox && <button type="button" className="rt-button" onClick={() => onOpenSandbox(call.call_id)}>Show in sandbox <ArrowRight size={14} /></button>}
                      {onOpenContext && <button type="button" className="rt-button" onClick={() => onOpenContext(step)}><Layers size={14} /> What it had in context</button>}
                      {inSandbox && onOpenThought && <button type="button" className="rt-button" onClick={() => onOpenThought(call.call_id)}><Brain size={14} /> Why?</button>}
                      {forkable && <button type="button" className="rt-button" title="Rerun from the model call that made this tool call"
                        onClick={() => onOpenPlayground?.(call.exchange_id)}><GitFork size={14} /> Fork from here</button>}
                      {forkable && nextRequest(call.exchange_id) && <button type="button" className="rt-button" title="Rerun the next step as if this call had returned nothing"
                        onClick={() => onOpenPlayground?.(nextRequest(call.exchange_id), call.call_id)}><GitFork size={14} /> Rerun without this output</button>}
                    </div>
                    <EvalLabelBlock stepId={call.call_id} />
                  </td></tr>}
                </Fragment>;
              })}
            </Fragment>;
          })}
        </tbody>
      </table></div>}
  </section>;
}
