/**
 * Masks secrets in recorded text before it is stored or exported (#175).
 *
 * Traces carry whatever the agent saw and said: API keys pasted into prompts,
 * tokens a command printed, Authorization headers, values read from .env
 * files. This module finds them and replaces each one with a typed marker,
 * `[REDACTED:github_token]`, so a trace still reads naturally ("the agent
 * exported a GitHub token") without the token itself.
 *
 * Three kinds of rule, applied in this order:
 *
 * 1. Known formats. Providers give their secrets recognisable prefixes and
 *    shapes (ghp_, AKIA, sk-ant-, xoxb-, JWTs, PEM key blocks). These are
 *    matched wherever they appear.
 * 2. Exact values from the project's .env files (`envValues`). A value the
 *    user stored as a secret is masked even if it has no known shape.
 * 3. Assignments. A long, high-entropy value right after a word like key,
 *    token, secret or password (`API_KEY=...`, `"token": "..."`). Entropy
 *    keeps ordinary settings (`token_limit = 4096`, `password: changeme`)
 *    readable.
 *
 * False positives cost readability, so the rules are deliberately narrow:
 * git SHAs and UUIDs are never treated as secrets on their own, and the
 * assignment rule ignores references (`$VAR`, `${VAR}`, `process.env.X`),
 * placeholders and paths.
 *
 * Redaction is idempotent: running it over already-redacted text changes
 * nothing, so it is safe to apply at every write.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Marker used in place of a secret. */
export const marker = (type) => `[REDACTED:${type}]`;

const MARKER = /\[REDACTED:[a-z0-9_]+\]/i;

/**
 * Known secret formats. Order matters: more specific rules come first so a
 * value is labelled by the most precise type (an Anthropic key is also
 * shaped like an `sk-` key).
 *
 * `group` names the capture group holding the secret when the pattern also
 * matches context around it (a header name, an assignment); otherwise the
 * whole match is the secret.
 */
export const DEFAULT_RULES = [
  {
    type: 'private_key',
    pattern: /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
  },
  { type: 'github_token', pattern: /\bgithub_pat_[A-Za-z0-9_]{60,255}\b/g },
  { type: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g },
  { type: 'anthropic_key', pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/g },
  { type: 'anthropic_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // Real keys always mix in digits; requiring one keeps kebab-case slugs
  // that happen to start with `sk-` readable.
  { type: 'openai_key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?(?!ant-)(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}/g },
  { type: 'stripe_key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'stripe_key', pattern: /\bwhsec_[A-Za-z0-9]{24,}\b/g },
  { type: 'slack_token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { type: 'slack_webhook', pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { type: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  {
    type: 'aws_secret_access_key',
    pattern: /(aws_?secret_?access_?key(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    group: 2,
  },
  { type: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    type: 'authorization',
    pattern: /(\bAuthorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:Bearer|Basic|Token|Bot)\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    group: 2,
  },
  { type: 'authorization', pattern: /(\b(?:x-api-key|api-key)(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([A-Za-z0-9._~+/=-]{16,})/gi, group: 2 },
];

// Words that mark the value after them as a secret, and the assignment shape
// around them: `NAME=value`, `name: value`, `"name": "value"`, including
// JSON-escaped quotes when values live inside serialized payloads.
const SECRET_WORDS = '(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|secret|token|passwd|password|pwd|credentials?|auth[_-]?key)';
const ASSIGNMENT = new RegExp(
  `((?:[A-Za-z0-9]+[_.-])*${SECRET_WORDS}(?:[_.-][A-Za-z0-9]+)*(?:\\\\*["'])?\\s*(?::|=|:=|=>)\\s*(?:\\\\*["'])?)(?!\\[REDACTED)([^\\s"'\`,;)}\\]\\\\]{8,})`,
  'gi',
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_SHA = /^[0-9a-f]{7,40}$/i;
const REFERENCE = /^(?:\$|%|<|\{\{|process\.env|os\.environ|env\.|ENV\[)/;
const PATHLIKE = /^(?:\.{0,2}\/|~\/|[A-Za-z]:\\|https?:\/\/)/;
const PLACEHOLDER = /^(?:x+|\*+|\.+|-+|your[_-]|my[_-]|example|placeholder|changeme|redacted|dummy|test|null|none|undefined|true|false)/i;

/** Shannon entropy in bits per character. */
export function shannonEntropy(value) {
  const text = String(value ?? '');
  if (!text) return 0;
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Does a value found after a secret word look like a real secret? Long and
 * mixed enough that it is not a setting, a word or a reference.
 */
export function looksLikeSecretValue(value, { minLength = 16, minEntropy = 3.5 } = {}) {
  const text = String(value ?? '');
  if (text.length < minLength) return false;
  if (MARKER.test(text) || UUID.test(text) || REFERENCE.test(text) || PATHLIKE.test(text) || PLACEHOLDER.test(text)) return false;
  // A SHA after "token" is still a git SHA most of the time (`--token-sha`,
  // `cache_key: <sha>`); hex secrets of the same length are rare enough to
  // accept the miss in exchange for never eating commit ids.
  if (GIT_SHA.test(text)) return false;
  if (/^\d+$/.test(text)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(text)).length;
  if (classes < 2) return false;
  return shannonEntropy(text) >= minEntropy;
}

/**
 * Values worth masking from a .env file's text. Short values, booleans,
 * numbers and references are left out: matching them exactly everywhere
 * would redact ordinary words ("true", "3000", "production").
 */
export function envSecretValues(content, { minLength = 8 } = {}) {
  const values = new Set();
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (value.length < minLength) continue;
    if (/^(?:true|false|yes|no|on|off|null|none)$/i.test(value) || /^-?\d+(?:\.\d+)?$/.test(value)) continue;
    if (REFERENCE.test(value) || PATHLIKE.test(value)) continue;
    values.add(value);
  }
  return [...values];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Normalises user-defined patterns: `{ type?, pattern }` where pattern is a
 * RegExp or a string. Strings are compiled as regular expressions; every
 * pattern is made global. Invalid patterns throw with the offending source,
 * so a bad setting fails loudly instead of silently masking nothing.
 */
export function compileExtraPatterns(patterns = []) {
  return patterns.map((entry, index) => {
    const spec = typeof entry === 'string' || entry instanceof RegExp ? { pattern: entry } : entry ?? {};
    const type = String(spec.type ?? 'custom').toLowerCase().replace(/[^a-z0-9_]+/g, '_') || 'custom';
    let pattern = spec.pattern;
    try {
      if (typeof pattern === 'string') pattern = new RegExp(pattern, 'g');
      else if (pattern instanceof RegExp) pattern = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
      else throw new Error('pattern must be a string or RegExp');
    } catch (error) {
      throw new Error(`invalid redaction pattern #${index + 1} (${spec.pattern}): ${error.message}`);
    }
    if (pattern.test('')) throw new Error(`invalid redaction pattern #${index + 1} (${spec.pattern}): matches empty text`);
    pattern.lastIndex = 0;
    return { type, pattern, group: spec.group };
  });
}

/**
 * Builds a reusable redactor. Options:
 *   - enabled (default true): false returns text untouched, for local debugging.
 *   - envValues: exact values to mask (see envSecretValues).
 *   - extraPatterns: user-defined patterns (see compileExtraPatterns).
 *   - assignments (default true): the high-entropy key/token/secret rule.
 */
export function createRedactor({ enabled = true, envValues = [], extraPatterns = [], assignments = true } = {}) {
  const rules = [...DEFAULT_RULES, ...compileExtraPatterns(extraPatterns)];
  const exactValues = [...new Set(envValues.map(String).filter((value) => value.length >= 6))]
    // Longest first, so a value that contains another is masked whole.
    .sort((a, b) => b.length - a.length);
  const envPattern = exactValues.length
    ? new RegExp(exactValues.map(escapeRegExp).join('|'), 'g')
    : null;

  function redactText(input) {
    const counts = {};
    if (!enabled || typeof input !== 'string' || !input) return { text: input, count: 0, counts };
    const bump = (type) => { counts[type] = (counts[type] ?? 0) + 1; };
    let text = input;
    const apply = ({ type, pattern, group }) => {
      pattern.lastIndex = 0;
      if (!group) {
        text = text.replace(pattern, (match) => {
          if (MARKER.test(match)) return match;
          bump(type);
          return marker(type);
        });
        return;
      }
      const re = pattern.hasIndices ? pattern : new RegExp(pattern.source, `${pattern.flags}d`);
      let out = '';
      let cursor = 0;
      for (let m; (m = re.exec(text)) !== null;) {
        if (m[0].length === 0) { re.lastIndex += 1; continue; }
        const span = m.indices?.[group];
        const secret = m[group];
        if (!secret || !span || MARKER.test(secret)) continue;
        bump(type);
        out += text.slice(cursor, span[0]) + marker(type);
        cursor = span[1];
      }
      if (cursor > 0) text = out + text.slice(cursor);
    };
    for (const rule of rules) apply(rule);
    if (envPattern) {
      envPattern.lastIndex = 0;
      text = text.replace(envPattern, () => { bump('env_value'); return marker('env_value'); });
    }
    if (assignments) {
      ASSIGNMENT.lastIndex = 0;
      text = text.replace(ASSIGNMENT, (match, prefix, value) => {
        const word = prefix.toLowerCase();
        const passwordish = /pass|pwd/.test(word);
        // Passwords are chosen by people, not generated: shorter and lower
        // entropy than keys, but still worth masking when they are not a
        // placeholder.
        const secret = passwordish
          ? looksLikeSecretValue(value, { minLength: 8, minEntropy: 2.5 })
          : looksLikeSecretValue(value);
        if (!secret) return match;
        bump('secret');
        return `${prefix}${marker('secret')}`;
      });
    }
    const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { text, count, counts };
  }

  /** Redacts every string inside a JSON-like value (tool arguments, tool
   * results), leaving keys, numbers and structure alone. */
  function redactValue(value) {
    const counts = {};
    const merge = (more) => { for (const [type, n] of Object.entries(more)) counts[type] = (counts[type] ?? 0) + n; };
    const seen = new WeakMap();
    const walk = (node) => {
      if (typeof node === 'string') { const result = redactText(node); merge(result.counts); return result.text; }
      if (!node || typeof node !== 'object') return node;
      if (seen.has(node)) return seen.get(node);
      const copy = Array.isArray(node) ? [] : {};
      seen.set(node, copy);
      for (const [key, child] of Object.entries(node)) copy[key] = walk(child);
      return copy;
    };
    const result = walk(value);
    const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { value: result, count, counts };
  }

  return { enabled, redact: redactText, redactValue };
}

const defaultRedactor = createRedactor();

/**
 * Redacts secrets in one string with the default rules.
 * Returns `{ text, count, counts }`, counts keyed by secret type.
 */
export function redact(text, options) {
  return (options ? createRedactor(options) : defaultRedactor).redact(text);
}

/** Like redact(), for any JSON-like value. Returns `{ value, count, counts }`. */
export function redactValue(value, options) {
  return (options ? createRedactor(options) : defaultRedactor).redactValue(value);
}

const OFF = /^(?:0|false|off|no|disabled?)$/i;

/**
 * Redaction options from RayTrace's settings (`~/.raytrace/config.env` or
 * the environment):
 *
 *   RAYTACE_REDACT=off               turn masking off, for local debugging
 *   RAYTACE_REDACT_PATTERNS=<file>   extra patterns: a JSON array of regular
 *                                    expressions, or of { "type", "pattern" }
 *   RAYTACE_REDACT_ENV_FILES=<a,b>   .env files whose values are masked
 *                                    exactly (default: ./.env)
 *
 * Never throws: a setting that cannot be read is reported in `warnings` and
 * left out, so a typo costs that one rule, not the recording.
 */
export function redactionSettings(env = process.env, { cwd = process.cwd(), readFile = readFileSync } = {}) {
  const warnings = [];
  if (OFF.test(String(env.RAYTACE_REDACT ?? '').trim())) return { options: { enabled: false }, warnings };

  let extraPatterns = [];
  const patternsSetting = String(env.RAYTACE_REDACT_PATTERNS ?? '').trim();
  if (patternsSetting) {
    try {
      const text = patternsSetting.startsWith('[') ? patternsSetting : readFile(resolve(cwd, patternsSetting), 'utf8');
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('expected a JSON array');
      compileExtraPatterns(parsed);
      extraPatterns = parsed;
    } catch (error) {
      warnings.push(`RAYTACE_REDACT_PATTERNS ignored: ${error.message}`);
    }
  }

  const envValues = [];
  const files = String(env.RAYTACE_REDACT_ENV_FILES ?? '.env').split(',').map((file) => file.trim()).filter(Boolean);
  for (const file of files) {
    try {
      envValues.push(...envSecretValues(readFile(resolve(cwd, file), 'utf8')));
    } catch (error) {
      // The default ./.env is optional; a file the user named is not.
      if (error.code !== 'ENOENT' || env.RAYTACE_REDACT_ENV_FILES) warnings.push(`RAYTACE_REDACT_ENV_FILES: cannot read ${file}: ${error.code ?? error.message}`);
    }
  }
  return { options: { enabled: true, extraPatterns, envValues }, warnings };
}
