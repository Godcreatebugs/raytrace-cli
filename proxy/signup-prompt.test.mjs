import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCOUNT_LINKED_FILE,
  CREDENTIALS_FILE,
  SIGNUP_ACTIONS,
  SIGNUP_PROMPT_FILE,
  SIGNUP_PROMPT_THRESHOLD,
  SIGNUP_URL,
  STAR_COOLDOWN_MS,
  hasLinkedAccount,
  readSignupPromptState,
  recordSignupPromptState,
  signupPromptStatus,
  validEmail,
} from './signup-prompt.mjs';
import { recordStarPromptState } from './star-prompt.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raytrace-signup-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('exports expected constants and signup actions', () => {
  assert.equal(SIGNUP_URL, 'https://raytracer.si/sign-in.html?src=local-dashboard');
  assert.equal(SIGNUP_PROMPT_THRESHOLD, 10);
  assert.equal(STAR_COOLDOWN_MS, 24 * 60 * 60 * 1000);
  assert.equal(SIGNUP_PROMPT_FILE, 'signup-prompt.json');
  assert.equal(ACCOUNT_LINKED_FILE, 'account-linked');
  assert.equal(CREDENTIALS_FILE, 'credentials.json');
  assert.deepEqual([...SIGNUP_ACTIONS], ['clicked_signup', 'subscribed', 'dismissed']);
});

test('validEmail normalizes valid addresses and rejects invalid or overlong inputs', () => {
  assert.equal(validEmail('  Dev.User+Tag@Example.COM  '), 'dev.user+tag@example.com');
  assert.equal(validEmail(''), null);
  assert.equal(validEmail(null), null);
  assert.equal(validEmail(undefined), null);
  assert.equal(validEmail('not-an-email'), null);
  assert.equal(validEmail('missing@domain'), null);
  assert.equal(validEmail('has space@example.com'), null);

  const tooLong = `${'a'.repeat(249)}@b.com`; // 249 + 6 = 255 chars (> 254 limit)
  assert.equal(tooLong.length, 255);
  assert.equal(validEmail(tooLong), null);

  const maxAllowed = `${'a'.repeat(248)}@b.com`; // 248 + 6 = 254 chars (== 254 limit)
  assert.equal(maxAllowed.length, 254);
  assert.equal(validEmail(maxAllowed), maxAllowed);
});

test('hasLinkedAccount detects account-linked or credentials.json in temp dataDir', (t) => {
  assert.equal(hasLinkedAccount(''), false);
  assert.equal(hasLinkedAccount(null), false);

  const dir = makeTempDir(t);
  assert.equal(hasLinkedAccount(dir), false);

  writeFileSync(join(dir, ACCOUNT_LINKED_FILE), '');
  assert.equal(hasLinkedAccount(dir), true);

  rmSync(join(dir, ACCOUNT_LINKED_FILE));
  assert.equal(hasLinkedAccount(dir), false);

  writeFileSync(join(dir, CREDENTIALS_FILE), '{"token":"x"}');
  assert.equal(hasLinkedAccount(dir), true);
});

test('readSignupPromptState and recordSignupPromptState persist and handle invalid or missing files', (t) => {
  assert.equal(readSignupPromptState(''), null);
  assert.equal(readSignupPromptState(null), null);

  const dir = makeTempDir(t);
  assert.equal(readSignupPromptState(dir), null);

  assert.throws(
    () => recordSignupPromptState(dir, 'invalid_action'),
    /Invalid signup prompt action: invalid_action/,
  );

  const fixedNow = Date.parse('2026-12-04T06:00:00.000Z');
  const saved = recordSignupPromptState(dir, 'subscribed', 'newsletter-box', fixedNow);
  assert.deepEqual(saved, {
    status: 'subscribed',
    source: 'newsletter-box',
    at: '2026-12-04T06:00:00.000Z',
  });
  assert.equal(existsSync(join(dir, SIGNUP_PROMPT_FILE)), true);
  assert.deepEqual(readSignupPromptState(dir), saved);

  // Default source fallback when non-string source is stored.
  writeFileSync(
    join(dir, SIGNUP_PROMPT_FILE),
    JSON.stringify({ status: 'dismissed', source: 123, at: null }),
  );
  assert.deepEqual(readSignupPromptState(dir), {
    status: 'dismissed',
    source: 'local-dashboard',
    at: null,
  });

  // Malformed JSON or unknown status returns null.
  writeFileSync(join(dir, SIGNUP_PROMPT_FILE), '{broken json');
  assert.equal(readSignupPromptState(dir), null);

  writeFileSync(join(dir, SIGNUP_PROMPT_FILE), JSON.stringify({ status: 'unknown_status' }));
  assert.equal(readSignupPromptState(dir), null);

  const rawContent = readFileSync(join(dir, SIGNUP_PROMPT_FILE), 'utf8');
  assert.equal(typeof rawContent, 'string');
});

test('signupPromptStatus checks defaults, threshold, star cooldown, opt-out env, linked account, and saved state', (t) => {
  // Missing/default options stay ineligible safely.
  const emptyStatus = signupPromptStatus();
  assert.equal(emptyStatus.eligible, false);
  assert.equal(emptyStatus.prompts, 0);
  assert.equal(emptyStatus.threshold, SIGNUP_PROMPT_THRESHOLD);
  assert.equal(emptyStatus.status, 'pending');
  assert.equal(emptyStatus.signup_url, SIGNUP_URL);

  const dir = makeTempDir(t);
  const starTime = Date.parse('2026-12-03T00:00:00.000Z');

  // Without a resolved star prompt -> ineligible even when prompts >= threshold.
  const noStar = signupPromptStatus({
    dataDir: dir,
    prompts: 15,
    env: {},
    now: starTime + STAR_COOLDOWN_MS,
  });
  assert.equal(noStar.eligible, false);

  recordStarPromptState(dir, 'already_starred', 'dashboard', starTime);

  // Below threshold (9.9 floors to 9 < 10) -> ineligible.
  const belowThreshold = signupPromptStatus({
    dataDir: dir,
    prompts: 9.9,
    env: {},
    now: starTime + STAR_COOLDOWN_MS + 1000,
  });
  assert.equal(belowThreshold.eligible, false);
  assert.equal(belowThreshold.prompts, 9);
  assert.equal(belowThreshold.status, 'pending');

  // Before cooldown completes (24h - 1ms) -> ineligible.
  const beforeCooldown = signupPromptStatus({
    dataDir: dir,
    prompts: 10,
    env: {},
    now: starTime + STAR_COOLDOWN_MS - 1,
  });
  assert.equal(beforeCooldown.eligible, false);

  // Exact cooldown boundary (24h elapsed) and threshold met -> eligible.
  const exactBoundary = signupPromptStatus({
    dataDir: dir,
    prompts: 10,
    env: {},
    now: starTime + STAR_COOLDOWN_MS,
  });
  assert.equal(exactBoundary.eligible, true);
  assert.equal(exactBoundary.prompts, 10);
  assert.equal(exactBoundary.status, 'pending');

  // Opt-out env vars block eligibility.
  assert.equal(
    signupPromptStatus({
      dataDir: dir,
      prompts: 12,
      env: { RAYTRACE_NO_STAR_PROMPT: '1' },
      now: starTime + STAR_COOLDOWN_MS,
    }).eligible,
    false,
  );
  assert.equal(
    signupPromptStatus({
      dataDir: dir,
      prompts: 12,
      env: { RAYTRACE_NO_PROMPTS: 'true' },
      now: starTime + STAR_COOLDOWN_MS,
    }).eligible,
    false,
  );

  // Negative/NaN prompts clamp to 0.
  const negativePrompts = signupPromptStatus({
    dataDir: dir,
    prompts: -5,
    env: {},
    now: starTime + STAR_COOLDOWN_MS,
  });
  assert.equal(negativePrompts.prompts, 0);
  assert.equal(negativePrompts.eligible, false);

  // Already recorded signup state makes it ineligible and exposes recorded status.
  recordSignupPromptState(dir, 'clicked_signup', 'local-dashboard', starTime + STAR_COOLDOWN_MS);
  const afterRecord = signupPromptStatus({
    dataDir: dir,
    prompts: 20,
    env: {},
    now: starTime + STAR_COOLDOWN_MS + 5000,
  });
  assert.equal(afterRecord.eligible, false);
  assert.equal(afterRecord.status, 'clicked_signup');

  // Linked account blocks eligibility even if state file is removed.
  rmSync(join(dir, SIGNUP_PROMPT_FILE));
  writeFileSync(join(dir, ACCOUNT_LINKED_FILE), 'linked');
  const linkedStatus = signupPromptStatus({
    dataDir: dir,
    prompts: 25,
    env: {},
    now: starTime + STAR_COOLDOWN_MS + 5000,
  });
  assert.equal(linkedStatus.eligible, false);
  assert.equal(linkedStatus.status, 'pending');
});