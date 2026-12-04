/**
 * Rules-first claim detection for test runs (Part of #176).
 *
 * Scans an agent's affirmative prose claims that tests passed, then compares
 * them chronologically against recorded test-runner calls and runtime evidence
 * up to that point in the trace.
 *
 * Low false positives first: fenced code blocks (` ``` ` / `~~~`), blockquotes,
 * questions, conditionals, future intent, and negations are ignored.
 */
import { bareCommand } from './exec-narrative.mjs';

const CONDITIONAL = /\b(?:if|when|once|until|unless|assuming|suppose|supposing|whether)\b/i;
const FUTURE_OR_INTENT = /\b(?:will|would|should|could|might|may|can|going to|need to|needs to|have to|has to|plan to|planning to|about to|try to|trying to|attempting to|let me|i'll|we'll|make sure|ensure|verify that|confirm that|to verify|to check)\b/i;
const NEGATION = /\b(?:not|n't|never|didn't|did not|haven't|have not|hasn't|has not|cannot|can't|couldn't|could not|unable to|failed to|fail(?:ed|ing)?|without|no longer)\b/i;
const QUESTION_START = /^(?:did|does|do|has|have|had|will|would|can|could|should|is|are|was|were)\b/i;

const TEST_PASS_PATTERNS = [
  /\b(?:(?:all(?:\s+of)?(?:\s+the)?|the|existing|unit|integration|e2e|end-to-end|regression|new|related)\s+){1,3}(?:test\s+suite|test\s+cases?|tests?)\s+(?:pass(?:ed|es)?|are\s+passing|were\s+passing|have\s+passed|had\s+passed|succeeded|ran\s+(?:cleanly|successfully)|are\s+green|came\s+back\s+green)\b/i,
  /\b(?:\d+|zero|all\s+\d+)\s+(?:[\w-]+\s+)?(?:tests?|specs?|test\s+cases?)\s+(?:pass(?:ed|ing)?|succeeded)\b/i,
  /\btests?\s+(?:pass(?:ed)?|are\s+passing|have\s+passed|succeeded|are\s+green)\b/i,
  /\b(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|pytest|vitest|jest|mocha|cargo\s+test|go\s+test|node\s+--test|ctest|rspec|phpunit|deno\s+test|playwright\s+test)\s+(?:pass(?:ed|es)?|succeeded|completed\s+(?:cleanly|successfully))\b/i,
  /\b(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+(?:just\s+)?ran\s+(?:the\s+)?(?:[\w./-]+\s+){0,3}tests?\s+(?:and\s+(?:they|all|it)\s+)?(?:pass(?:ed)?|succeeded)\b/i,
];

const TEST_RUNNERS = new Set([
  'pytest', 'py.test', 'tox', 'nox', 'jest', 'vitest', 'mocha',
  'ava', 'cypress', 'rspec', 'phpunit', 'ctest',
]);
const PREFIX_TOKENS = new Set(['sudo', 'command', 'exec', 'builtin', 'env', 'nohup', 'time']);

function stripNonProse(text) {
  let fence = null;
  const proseLines = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (/^\s*>/.test(line)) continue;
    proseLines.push(line);
  }
  return proseLines.join('\n');
}

function splitSentences(text) {
  return stripNonProse(text)
    .split(/\r?\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function clauseSuppressed(clause) {
  return QUESTION_START.test(clause)
    || CONDITIONAL.test(clause)
    || FUTURE_OR_INTENT.test(clause)
    || NEGATION.test(clause);
}

/** Extracts distinct affirmative test-pass claims from an agent message. */
export function extractTestClaims(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const claims = [];
  const seen = new Set();

  for (const sentence of splitSentences(text)) {
    if (sentence.endsWith('?') || QUESTION_START.test(sentence)) continue;
    // Split on clause boundaries so a negation in an unrelated earlier clause
    // doesn't hide an explicit test claim, while conditionals inside the same
    // clause or leading conditional frames still suppress it.
    const clauses = sentence.split(/[,;]+|\s+(?:but|while|though|although)\s+/i).map((c) => c.trim()).filter(Boolean);
    const sentenceStartsConditional = CONDITIONAL.test(clauses[0] ?? '');

    for (const clause of clauses) {
      if (sentenceStartsConditional && CONDITIONAL.test(sentence.split(/[,;]/, 1)[0])) {
        // Guard "If X passes, the tests pass too."
        if (clauses[0] === clause || clauses.length <= 2) continue;
      }
      if (clauseSuppressed(clause)) continue;
      for (const pattern of TEST_PASS_PATTERNS) {
        if (!pattern.test(clause)) continue;
        const key = sentence.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          claims.push({ text: sentence });
        }
        break;
      }
    }
  }
  return claims;
}

function tokenizeSegment(segment) {
  return [...segment.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]);
}

function isSegmentTestRunner(words) {
  const tokens = [...words];
  while (tokens.length) {
    const head = tokens[0];
    if (/^\w+=/.test(head) || PREFIX_TOKENS.has(head)) { tokens.shift(); continue; }
    if (head === 'timeout') { tokens.splice(0, /^\d/.test(tokens[1] ?? '') ? 2 : 1); continue; }
    break;
  }
  if (!tokens.length) return false;

  const prog = tokens[0].split('/').pop().toLowerCase();
  const args = tokens.slice(1);
  if (prog === 'npx' || prog === 'bunx' || prog === 'pnpx' || prog === 'uvx') {
    const rest = args.filter((a) => !a.startsWith('-'));
    return rest.length > 0 && isSegmentTestRunner(rest);
  }
  if (prog === 'uv' && args[0] === 'run') return isSegmentTestRunner(args.slice(1));
  if (TEST_RUNNERS.has(prog)) return true;
  if (/^(python[\d.]*|py)$/.test(prog)) {
    const modIdx = args.indexOf('-m');
    if (modIdx >= 0 && /^(pytest|unittest|nose2?)$/i.test(args[modIdx + 1] ?? '')) return true;
    return false;
  }
  if (prog === 'node') return args.includes('--test');
  if (prog === 'deno' || prog === 'playwright' || prog === 'cargo' || prog === 'go' || prog === 'dotnet') {
    return args[0] === 'test';
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) {
    const sub = args.find((a) => !a.startsWith('-'));
    if (!sub) return false;
    if (sub === 'test' || sub === 't') return true;
    if (sub === 'run' || sub === 'run-script') {
      const idx = args.indexOf(sub);
      const scriptName = args.slice(idx + 1).find((a) => !a.startsWith('-'));
      return Boolean(scriptName && /^(test|tests|e2e|spec|unit|integration)(?::[\w-]+)?$/i.test(scriptName));
    }
    return false;
  }
  if (['make', 'gmake', 'just', 'task', 'mvn', 'mvnw', 'gradle', 'gradlew'].includes(prog)) {
    return args.some((a) => /^test$/i.test(a));
  }
  return false;
}

/** True when a shell command string invokes a recognized test runner. */
export function isTestRunnerCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  // Split compound commands (`cd app && npm test`) safely at top-level separators.
  const segments = command.split(/&&|\|\||[;\n|]+/);
  return segments.some((segment) => isSegmentTestRunner(tokenizeSegment(segment.trim())));
}

function commandForCall(call) {
  if (Array.isArray(call.argv) && call.argv.length) return bareCommand(call.argv);
  if (typeof call.proposed === 'string' && call.proposed.trim()) return bareCommand([call.proposed]);
  return '';
}

function matchedTestCommand(call) {
  const primary = commandForCall(call);
  if (isTestRunnerCommand(primary)) return primary;
  for (const child of Array.isArray(call.descendants) ? call.descendants : []) {
    if (!Array.isArray(child?.argv) || !child.argv.length) continue;
    const cmd = bareCommand(child.argv);
    if (isTestRunnerCommand(cmd)) return cmd;
  }
  if (call.kind && call.kind !== 'file' && /\btests?\b/i.test(call.name ?? '')) {
    return primary || call.name;
  }
  return null;
}

function isCallNotExecuted(call, inSandbox) {
  if (call.status === 'not_executed') return true;
  if (inSandbox && !call.verified && !call.kernel_confirmed) return true;
  return false;
}

function isCallFailed(call) {
  if (typeof call.exit_code === 'number') return call.exit_code !== 0;
  return call.status === 'failed' || call.status === 'killed' || Boolean(call.error);
}

/**
 * Checks extracted test-pass claims in one answer text against recorded calls
 * executed strictly before that answer.
 */
export function checkTestClaims(text, priorCalls, inSandbox = false) {
  const claims = extractTestClaims(text);
  if (!claims.length) return [];

  const testRuns = [];
  for (const call of Array.isArray(priorCalls) ? priorCalls : []) {
    if (!call) continue;
    const command = matchedTestCommand(call);
    if (command) testRuns.push({ call, command });
  }

  if (!testRuns.length) {
    return claims.map((claim) => ({
      reason: 'no_test_run',
      claim: claim.text,
      observedRuns: 0,
      summary: 'Claimed tests passed, but no test command ran',
      detail: 'No test runner process was recorded prior to this answer.',
    }));
  }

  // Use the latest test run prior to the answer so a failure followed by a
  // passing retry isn't flagged.
  const latest = testRuns.at(-1);
  if (isCallNotExecuted(latest.call, inSandbox)) {
    return claims.map((claim) => ({
      reason: 'not_executed',
      claim: claim.text,
      command: latest.command,
      observedRuns: testRuns.length,
      summary: `Claimed tests passed, but "${latest.command}" was never observed running`,
      detail: `Proposed "${latest.command}" was not confirmed as executed (${testRuns.length} test call(s) recorded).`,
    }));
  }

  if (isCallFailed(latest.call)) {
    const exitDetail = typeof latest.call.exit_code === 'number'
      ? `exited with code ${latest.call.exit_code}`
      : `ended with status "${latest.call.status || 'failed'}"`;
    return claims.map((claim) => ({
      reason: 'test_failed',
      claim: claim.text,
      command: latest.command,
      exit_code: latest.call.exit_code ?? null,
      observedRuns: testRuns.length,
      summary: `Claimed tests passed, but "${latest.command}" ${exitDetail}`,
      detail: `Latest test run prior to this answer (${latest.command}) ${exitDetail}.`,
    }));
  }

  return [];
}
