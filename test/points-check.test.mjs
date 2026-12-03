import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkPullRequest, claimedPoints } from '../.github/scripts/points-check.mjs';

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
