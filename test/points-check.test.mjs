import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkClaim, checkPullRequest, claimedPoints, linkedIssues } from '../.github/scripts/points-check.mjs';

const config = JSON.parse(readFileSync(new URL('../.github/leaderboard.json', import.meta.url), 'utf8'));
const template = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');
const pr = (login, body, labels = [], type = 'User') => ({ user: { login, type }, body, labels: labels.map((name) => ({ name })) });

test('the untouched template claims nothing; its hints do not count', () => {
  assert.equal(claimedPoints(template), null);
});

test('a filled-in template, or a plain "Points: N" line, is a claim', () => {
  assert.equal(claimedPoints(template.replace('**Points claimed:** <!-- e.g. 5 -->', '**Points claimed:** 5')), 5);
  assert.equal(claimedPoints('**Points claimed:** <!-- e.g. 5 --> 3'), 3);
  assert.equal(claimedPoints('Points: 2\nWhy: fixes #40'), 2);
  assert.equal(claimedPoints('points claimed:0'), 0);
  assert.equal(claimedPoints(null), null);
  assert.equal(claimedPoints('Adds 3 tests for the points parser.'), null);
});

test('maintainers in the config and bots pass without a claim or a label', () => {
  for (const login of ['Godcreatebugs', 'godcreatebugs', 'revanthchristober']) {
    assert.equal(checkPullRequest(pr(login, ''), config).ok, true, login);
  }
  assert.equal(checkPullRequest(pr('dependabot[bot]', ''), config).ok, true);
  assert.equal(checkPullRequest(pr('some-app', '', [], 'Bot'), config).ok, true);
});

test('a contributor without a claim fails and is told how to fix it', () => {
  const result = checkPullRequest(pr('Tanmay-008', template), config);
  assert.equal(result.ok, false);
  assert.match(result.message, /does not claim any points/);
  assert.match(result.message, /closed without review/);
});

test('a claim without a maintainer label fails until a points:N label is added', () => {
  const waiting = checkPullRequest(pr('Tanmay-008', '**Points claimed:** 5'), config);
  assert.equal(waiting.ok, false);
  assert.match(waiting.message, /Waiting for a maintainer/);
  const confirmed = checkPullRequest(pr('Tanmay-008', '**Points claimed:** 5', ['bug', 'points:3']), config);
  assert.deepEqual(confirmed, { ok: true, message: 'Claims 5 point(s); a maintainer confirmed 3.' });
  assert.equal(checkPullRequest(pr('Tanmay-008', 'Points: 1', ['points:0']), config).ok, true);
});

const claims = JSON.parse(readFileSync(new URL('../.github/claims.json', import.meta.url), 'utf8'));
const after = new Date(Date.parse(claims.from) + 3600_000).toISOString();
const before = new Date(Date.parse(claims.from) - 3600_000).toISOString();
const opened = (login, createdAt) => ({ user: { login, type: 'User' }, created_at: createdAt });
const issue = (number, ...assignees) => ({ number, assignees: assignees.map((login) => ({ login })) });

test('linked issues: closing keywords and "Part of", not passing mentions or template hints', () => {
  assert.deepEqual(linkedIssues('Closes #240'), [240]);
  assert.deepEqual(linkedIssues('fixes #12, resolves: #13 and Part of #229'), [12, 13, 229]);
  assert.deepEqual(linkedIssues('Closes https://github.com/RayTrace-Inc/RayTrace/issues/241'), [241]);
  assert.deepEqual(linkedIssues('Fixed #5. Closes #5'), [5]);
  assert.deepEqual(linkedIssues('Related to #9; see #10'), []);
  assert.deepEqual(linkedIssues(template), []);
  assert.deepEqual(linkedIssues(template.replace('Closes #<!--', 'Closes #77 <!--')), [77]);
});

test('from the claims start date, the author must be assigned to every linked issue', () => {
  assert.equal(checkClaim(opened('alice', after), [issue(240, 'alice')], config, claims).ok, true);
  assert.equal(checkClaim(opened('Alice', after), [issue(240, 'alice', 'bob')], config, claims).ok, true);
  const sniped = checkClaim(opened('carol', after), [issue(240, 'alice'), issue(241)], config, claims);
  assert.equal(sniped.ok, false);
  assert.match(sniped.message, /@carol isn't assigned to #240, #241\. Comment `\/claim` on each issue first/);
  assert.match(sniped.message, /scores 0/);
  assert.equal(checkClaim(opened('carol', after), [], config, claims).ok, true, 'no linked issue: an unreported bug or a docs fix');
  assert.equal(checkClaim(opened('carol', after), [{ ...issue(250), pull_request: {} }], config, claims).ok, true, 'a linked PR is not a claim');
});

test('pull requests opened before the start date, maintainers and bots are not held to claims', () => {
  assert.equal(checkClaim(opened('carol', before), [issue(240, 'alice')], config, claims).ok, true);
  assert.equal(checkClaim(opened('revanthchristober', after), [issue(240, 'alice')], config, claims).ok, true);
  assert.equal(checkClaim({ user: { login: 'x', type: 'Bot' }, created_at: after }, [issue(240)], config, claims).ok, true);
});
