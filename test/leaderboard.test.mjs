import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BOARD_TITLE, buildLeaderboard, cell, pickDiscussion, eligible, inWindow, pointsFromLabels, renderLeaderboard, sameBoard, scorePullRequest,
} from '../.github/scripts/leaderboard.mjs';

const config = {
  start: '2026-12-03', end: null, leaderboardDiscussion: 185, rulesDiscussion: 186,
  excluded: ['Godcreatebugs', 'revanthchristober'], points: { default: 1, bugFix: 2, bugReport: 1 },
};
const labels = (...names) => ({ nodes: names.map((name) => ({ name })) });
const user = (login) => ({ login, __typename: 'User' });
const pr = (number, login, { mergedAt = '2026-12-05T10:00:00Z', prLabels = [], closes = [], title = `PR ${number}` } = {}) => ({
  number, title, mergedAt, author: login ? user(login) : null, labels: labels(...prLabels),
  closingIssuesReferences: { nodes: closes.map((issueLabels, index) => ({ number: 900 + index, labels: labels(...issueLabels) })) },
});

test('the checked-in config parses and excludes both maintainers', () => {
  const real = JSON.parse(readFileSync(new URL('../.github/leaderboard.json', import.meta.url), 'utf8'));
  assert.deepEqual(real.excluded, ['Godcreatebugs', 'revanthchristober']);
  assert.equal(real.points.bugFix, 2);
  assert.ok(!Number.isNaN(Date.parse(real.start)));
});

test('points labels: the highest wins, other labels are ignored', () => {
  assert.equal(pointsFromLabels(['bug', 'points:3', 'points:10']), 10);
  assert.equal(pointsFromLabels(['points:0']), 0);
  assert.equal(pointsFromLabels(['points:x', 'release:skip']), null);
});

test('a PR closing a wanted issue earns that issue\'s points', () => {
  assert.deepEqual(scorePullRequest(pr(1, 'alice', { closes: [['wanted', 'points:5', 'enhancement']] }), config), { points: 5, reason: 'wanted' });
});

test('a points label on the PR overrides the issue, for partial credit or zero', () => {
  assert.equal(scorePullRequest(pr(1, 'alice', { prLabels: ['points:2'], closes: [['wanted', 'points:5']] }), config).points, 2);
  assert.equal(scorePullRequest(pr(1, 'alice', { prLabels: ['points:0'] }), config).points, 0);
});

test('a bug fix earns 2, anything else 1, and an unlabelled wanted issue does not count as wanted', () => {
  assert.deepEqual(scorePullRequest(pr(1, 'a', { closes: [['bug']] }), config), { points: 2, reason: 'bug fix' });
  assert.deepEqual(scorePullRequest(pr(1, 'a'), config), { points: 1, reason: 'merged PR' });
  assert.deepEqual(scorePullRequest(pr(1, 'a', { closes: [['wanted']] }), config), { points: 1, reason: 'merged PR' });
});

test('maintainers (any case), bots and deleted accounts never score', () => {
  assert.equal(eligible(user('godcreatebugs'), config), false);
  assert.equal(eligible(user('RevanthChristober'), config), false);
  assert.equal(eligible({ login: 'dependabot', __typename: 'Bot' }, config), false);
  assert.equal(eligible(user('renovate[bot]'), config), false);
  assert.equal(eligible(null, config), false);
  assert.equal(eligible(user('Tanmay-008'), config), true);
});

test('only the challenge window counts, including the whole end day', () => {
  assert.equal(inWindow('2026-12-02T23:59:59Z', config), false);
  assert.equal(inWindow('2026-12-03T00:00:00Z', config), true);
  const ended = { ...config, end: '2027-01-31' };
  assert.equal(inWindow('2027-01-31T23:00:00Z', ended), true);
  assert.equal(inWindow('2027-02-01T00:00:00Z', ended), false);
  assert.equal(inWindow(null, config), false);
});

test('the board adds PRs and confirmed bug reports, and ranks ties by who got there first', () => {
  const rows = buildLeaderboard({
    pullRequests: [
      pr(1, 'alice', { closes: [['wanted', 'points:5']], mergedAt: '2026-12-10T00:00:00Z' }),
      pr(2, 'bob', { closes: [['wanted', 'points:3']], mergedAt: '2026-12-04T00:00:00Z' }),
      pr(3, 'bob', { closes: [['bug']], mergedAt: '2026-12-06T00:00:00Z' }),
      pr(4, 'carol', { prLabels: ['points:0'] }),
      pr(5, 'Godcreatebugs', { closes: [['wanted', 'points:10']] }),
      pr(6, 'dave', { mergedAt: '2026-11-30T00:00:00Z' }),
      { ...pr(7, 'erin'), mergedAt: null },
    ],
    bugReports: [
      { number: 50, title: 'crash', createdAt: '2026-12-04T00:00:00Z', author: user('frank'), labels: labels('bug', 'bug:confirmed') },
      { number: 51, title: 'unconfirmed', createdAt: '2026-12-04T00:00:00Z', author: user('frank'), labels: labels('bug') },
    ],
  }, config);
  assert.deepEqual(rows.map((row) => [row.login, row.points, row.prs, row.bugReports]), [
    ['bob', 5, 2, 0], ['alice', 5, 1, 0], ['frank', 1, 0, 1],
  ]);
});

test('the rendered board has medals, profile links, the latest points and no live mentions', () => {
  const rows = buildLeaderboard({ pullRequests: [
    pr(10, 'alice', { closes: [['wanted', 'points:5']], title: 'Egress | policy @someone\nparser' }),
    pr(11, 'bob'), pr(12, 'carol'), pr(13, 'dave'),
  ], bugReports: [] }, config);
  const body = renderLeaderboard(rows, config, '2026-12-05T12:34:56Z');
  assert.match(body, /\| 🥇 \| \[alice\]\(https:\/\/github\.com\/alice\) \| \*\*5\*\* \| 1 \| 0 \|/);
  assert.match(body, /\| 🥉 \|/);
  assert.match(body, /\| 4 \| \[/);
  assert.match(body, /#10 Egress \\\| policy @​someone parser _\(wanted\)_/);
  assert.doesNotMatch(body, /@(?!​)\w/);
  assert.match(body, /#186/);
  assert.match(body, /Last updated 2026-12-05 12:34 UTC/);
  assert.match(renderLeaderboard([], config), /No points yet/);
});

test('a board that differs only in its timestamp is not edited again', () => {
  const a = renderLeaderboard([], config, '2026-12-05T00:00:00Z');
  assert.ok(sameBoard(a, renderLeaderboard([], config, '2026-12-06T00:00:00Z')));
  assert.ok(sameBoard(a.replace(/\n/g, '\r\n'), a));
  assert.ok(!sameBoard(a, renderLeaderboard([], { ...config, end: '2027-01-31' }, '2026-12-05T00:00:00Z')));
});

test('table cells never break the table', () => {
  assert.equal(cell('a|b\r\nc'), 'a\\|b c');
  assert.equal(cell(null), '');
});

test('the board goes where this token can write: the configured discussion, else its own', () => {
  const mine = { number: 185, title: BOARD_TITLE, viewerCanUpdate: false };
  const bots = { number: 190, title: BOARD_TITLE, viewerCanUpdate: true };
  const other = { number: 191, title: 'Something else', viewerCanUpdate: true };
  assert.equal(pickDiscussion({ ...mine, viewerCanUpdate: true }, [bots]).number, 185);
  assert.equal(pickDiscussion(mine, [other, bots]).number, 190);
  assert.equal(pickDiscussion(mine, [other]), null);
  assert.equal(pickDiscussion(null, []), null);
  assert.equal(renderLeaderboard([], config).split('\n')[0], `# ${BOARD_TITLE}`);
});
