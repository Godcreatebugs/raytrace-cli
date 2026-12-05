import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BOT_MARKER, buildEvidenceBotComment, checkPullRequestEvidence, extractBeforeAfter,
  hasChangeExplanation, isAcceptedPngUrl, syncEvidenceComment,
} from '../.github/scripts/pr-evidence.mjs';

const people = JSON.parse(readFileSync(new URL('../.github/leaderboard.json', import.meta.url), 'utf8'));
const config = {
  from: '2026-12-05T19:00:00Z',
  hours: 24,
  discordUrl: 'https://discord.gg/k7VWV5Gac9',
};

const VALID_BODY = `
## What changed and why

Fixed the macOS sandbox home path canonicalization bug in file-policy-enforce.mjs.
How I solved it: resolved sandbox-only paths lexically instead of running realpathSync on the host /home firmlink.

Closes #177

## Points (required)

**Points claimed:** 3

## Testing

### Local sandbox verification (before & after screenshots)

**Before:**
![before](https://github.com/user-attachments/assets/11111111-1111-1111-1111-111111111111)

**After:**
<img width="900" alt="after" src="https://example.com/screenshots/after-fix.png" />
`;

test('isAcceptedPngUrl accepts .png URLs and GitHub drag-and-drop image attachments, rejecting jpg/gif/svg', () => {
  assert.equal(isAcceptedPngUrl('https://example.com/before.png'), true);
  assert.equal(isAcceptedPngUrl('https://example.com/after.PNG?raw=true'), true);
  assert.equal(isAcceptedPngUrl('https://github.com/user-attachments/assets/c3ee186c-422c-4800-8841-566ae1ba02ee'), true);
  assert.equal(isAcceptedPngUrl('https://user-images.githubusercontent.com/12345/67890.png'), true);
  assert.equal(isAcceptedPngUrl('https://example.com/photo.jpg'), false);
  assert.equal(isAcceptedPngUrl('https://example.com/demo.gif'), false);
  assert.equal(isAcceptedPngUrl('https://example.com/icon.svg'), false);
  assert.equal(isAcceptedPngUrl('not-a-url'), false);
});

test('hasChangeExplanation ignores untouched template hints and points boilerplate', () => {
  const untouched = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');
  assert.equal(hasChangeExplanation(untouched), false);
  assert.equal(hasChangeExplanation('Closes #42\n\n## Points\n**Points claimed:** 2\n**Why:** Fixed bug'), false);
  assert.equal(hasChangeExplanation(VALID_BODY), true);
});

test('extractBeforeAfter parses markdown and HTML images under Before and After sections', () => {
  const parsed = extractBeforeAfter(VALID_BODY);
  assert.equal(parsed.beforeImages.length, 1);
  assert.equal(parsed.afterImages.length, 1);
  assert.deepEqual(parsed.rejectedImages, []);
});

test('future contributor PR with explanation and distinct before/after PNGs passes', () => {
  const pr = {
    number: 500,
    created_at: '2026-12-05T20:00:00Z',
    user: { login: 'contributor-a', type: 'User' },
    labels: [],
    body: VALID_BODY,
  };
  const result = checkPullRequestEvidence(pr, { people, config });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, false);
});

test('future contributor PR missing screenshots or explanation fails with actionable reasons', () => {
  const pr = {
    number: 501,
    created_at: '2026-12-05T20:00:00Z',
    user: { login: 'contributor-b', type: 'User' },
    labels: [],
    body: 'Closes #10\n\n**Before:**\n<!-- none -->\n**After:**\n',
  };
  const result = checkPullRequestEvidence(pr, { people, config });
  assert.equal(result.ok, false);
  assert.equal(result.missing.length, 3);
  const comment = buildEvidenceBotComment({ login: 'contributor-b', ok: false, missing: result.missing, discordUrl: config.discordUrl });
  assert.ok(comment.includes(BOT_MARKER));
  assert.match(comment, /what was changed and \*\*how you solved it\*\*/i);
  assert.match(comment, /\*\*Before\*\* and \*\*After\*\* `\.png` screenshots/);
  assert.match(comment, /https:\/\/discord\.gg\/k7VWV5Gac9/);
});

test('duplicate image URL for both Before and After is rejected', () => {
  const body = `
## What changed and why
Fixed the sandbox crash by avoiding host realpathSync on sandbox home directories.

**Before:**
![same](https://example.com/same.png)

**After:**
![same](https://example.com/same.png)
`;
  const pr = {
    number: 502,
    created_at: '2026-12-05T20:00:00Z',
    user: { login: 'contributor-c', type: 'User' },
    labels: [],
    body,
  };
  const result = checkPullRequestEvidence(pr, { people, config });
  assert.equal(result.ok, false);
  assert.ok(result.missing.some((m) => m.includes('distinct')));
});

test('non-PNG attachments (jpg/gif) are rejected with PNG guidance', () => {
  const body = `
## What changed and why
Fixed the dashboard chart scaling when buckets are small by clamping the bucket width.

**Before:**
![before](https://example.com/before.jpg)

**After:**
![after](https://example.com/after.png)
`;
  const pr = {
    number: 503,
    created_at: '2026-12-05T20:00:00Z',
    user: { login: 'contributor-d', type: 'User' },
    labels: [],
    body,
  };
  const result = checkPullRequestEvidence(pr, { people, config });
  assert.equal(result.ok, false);
  assert.ok(result.missing.some((m) => m.includes('PNG image attachments')));
});

test('maintainers, bots, pre-cutoff PRs, and evidence:skip PRs pass without bot comments', () => {
  const base = { number: 504, body: '', labels: [] };
  assert.equal(checkPullRequestEvidence({ ...base, created_at: '2026-12-05T20:00:00Z', user: { login: 'Godcreatebugs', type: 'User' } }, { people, config }).skipped, true);
  assert.equal(checkPullRequestEvidence({ ...base, created_at: '2026-12-05T20:00:00Z', user: { login: 'dependabot[bot]', type: 'Bot' } }, { people, config }).skipped, true);
  assert.equal(checkPullRequestEvidence({ ...base, created_at: '2026-12-05T18:00:00Z', user: { login: 'alice', type: 'User' } }, { people, config }).skipped, true);
  assert.equal(checkPullRequestEvidence({ ...base, created_at: '2026-12-05T20:00:00Z', user: { login: 'alice', type: 'User' }, labels: [{ name: 'evidence:skip' }] }, { people, config }).skipped, true);
});

test('syncEvidenceComment creates once, updates in place, and marks passed when fixed', async () => {
  const stored = [];
  const gh = {
    issueComments: async () => structuredClone(stored),
    createComment: async (_num, body) => { stored.push({ id: stored.length + 1, body }); },
    updateComment: async (id, body) => {
      const target = stored.find((c) => c.id === id);
      target.body = body;
    },
  };
  const pr = { number: 510, user: { login: 'alice', type: 'User' } };

  // Passing PR with no prior bot comment: stays silent.
  assert.equal((await syncEvidenceComment({ gh, pr, result: { ok: true, skipped: false, missing: [] }, config })).action, 'none');
  assert.equal(stored.length, 0);

  // Failing PR: creates one sticky comment.
  assert.equal((await syncEvidenceComment({ gh, pr, result: { ok: false, skipped: false, missing: ['A Before PNG'] }, config })).action, 'created');
  assert.equal(stored.length, 1);

  // Re-run with same failure: unchanged, no duplicate.
  assert.equal((await syncEvidenceComment({ gh, pr, result: { ok: false, skipped: false, missing: ['A Before PNG'] }, config })).action, 'unchanged');
  assert.equal(stored.length, 1);

  // Once author fixes PR description: updates existing comment to passed.
  assert.equal((await syncEvidenceComment({ gh, pr, result: { ok: true, skipped: false, missing: [] }, config })).action, 'updated');
  assert.equal(stored.length, 1);
  assert.match(stored[0].body, /check has passed/);
});
