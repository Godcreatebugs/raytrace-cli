import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCloseComment, closeStalePullRequests, evaluatePullRequest, failingChecks,
  hasUnaddressedChangesRequested, lastReopenedAt,
} from '../.github/scripts/stale-prs.mjs';

const people = JSON.parse(readFileSync(new URL('../.github/leaderboard.json', import.meta.url), 'utf8'));
const config = {
  from: '2026-12-05T19:00:00Z',
  hours: 24,
  discordUrl: 'https://discord.gg/k7VWV5Gac9',
};
const NOW = new Date('2026-12-07T00:00:00Z');

function fakeGitHub({ pulls = [], timelines = {}, reviews = {}, checkRuns = {} } = {}) {
  const closed = [];
  const comments = [];
  const calls = [];
  const gh = {
    openPullRequests: async () => structuredClone(pulls),
    timeline: async (number) => { calls.push(`timeline:${number}`); return structuredClone(timelines[number] ?? []); },
    reviews: async (number) => { calls.push(`reviews:${number}`); return structuredClone(reviews[number] ?? []); },
    checkRuns: async (sha) => { calls.push(`checks:${sha}`); return structuredClone(checkRuns[sha] ?? []); },
    comment: async (number, body) => { comments.push({ number, body }); },
    closePullRequest: async (number) => { closed.push(number); },
  };
  return { gh, closed, comments, calls };
}

test('the checked-in stale-prs config parses with a valid cutoff and 24-hour window', () => {
  const real = JSON.parse(readFileSync(new URL('../.github/stale-prs.json', import.meta.url), 'utf8'));
  assert.equal(real.hours, 24);
  assert.ok(!Number.isNaN(Date.parse(real.from)));
  assert.equal(real.discordUrl, 'https://discord.gg/k7VWV5Gac9');
});

test('existing PRs created before config.from are never closed', async () => {
  const fake = fakeGitHub({
    pulls: [{
      number: 280,
      state: 'open',
      created_at: '2026-12-05T18:59:59Z',
      user: { login: 'contributor-a', type: 'User' },
      head: { sha: 'abc123' },
    }],
  });
  const result = await closeStalePullRequests({ gh: fake.gh, config, people, now: NOW });
  assert.deepEqual(result, []);
  assert.deepEqual(fake.closed, []);
  assert.deepEqual(fake.comments, []);
  // Pre-cutoff PRs shouldn't even trigger per-PR API fetches.
  assert.deepEqual(fake.calls, []);
});

test('maintainer and bot PRs are never closed', async () => {
  const fake = fakeGitHub({
    pulls: [
      { number: 401, state: 'open', created_at: '2026-12-05T20:00:00Z', user: { login: 'Godcreatebugs', type: 'User' }, head: { sha: 'a1' } },
      { number: 402, state: 'open', created_at: '2026-12-05T20:00:00Z', user: { login: 'dependabot[bot]', type: 'Bot' }, head: { sha: 'a2' } },
    ],
  });
  const result = await closeStalePullRequests({ gh: fake.gh, config, people, now: NOW });
  assert.deepEqual(result, []);
  assert.deepEqual(fake.closed, []);
  assert.deepEqual(fake.calls, []);
});

test('future PRs still within their 24-hour window remain open', async () => {
  const fake = fakeGitHub({
    pulls: [{
      number: 410,
      state: 'open',
      created_at: '2026-12-06T00:00:01Z',
      user: { login: 'contributor-b', type: 'User' },
      head: { sha: 'b1' },
    }],
  });
  const result = await closeStalePullRequests({ gh: fake.gh, config, people, now: NOW });
  assert.deepEqual(result, []);
  assert.deepEqual(fake.closed, []);
});

test('future PRs open 24+ hours are closed with the required comment and Discord link', async () => {
  const fake = fakeGitHub({
    pulls: [{
      number: 420,
      state: 'open',
      created_at: '2026-12-05T23:00:00Z',
      user: { login: 'contributor-c', type: 'User' },
      head: { sha: 'c1' },
    }],
    reviews: {
      420: [{ user: { login: 'Godcreatebugs', type: 'User' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-06T02:00:00Z' }],
    },
    checkRuns: {
      c1: [
        { name: 'CLI (Node 22.16)', status: 'completed', conclusion: 'failure' },
        { name: 'Points claimed and confirmed', status: 'completed', conclusion: 'failure' },
        { name: 'SDKs', status: 'completed', conclusion: 'success' },
      ],
    },
  });
  const result = await closeStalePullRequests({ gh: fake.gh, config, people, now: NOW });
  assert.equal(result.length, 1);
  assert.equal(result[0].number, 420);
  assert.equal(result[0].changesRequested, true);
  assert.deepEqual(result[0].failedChecks, ['CLI (Node 22.16)', 'Points claimed and confirmed']);
  assert.deepEqual(fake.closed, [420]);
  assert.equal(fake.comments.length, 1);
  const body = fake.comments[0].body;
  assert.match(body, /@contributor-c/);
  assert.match(body, /24-hour limit to get merged/);
  assert.match(body, /genuine PR, please reopen it/);
  assert.match(body, /reach out to the founders directly on Discord: https:\/\/discord\.gg\/k7VWV5Gac9/);
  assert.match(body, /Maintainer-requested changes have not been addressed/);
  assert.match(body, /CLI \(Node 22\.16\), Points claimed and confirmed/);
});

test('reopening a PR gives a fresh 24-hour window before closing again', () => {
  const pull = {
    number: 430,
    state: 'open',
    created_at: '2026-12-05T20:00:00Z',
    user: { login: 'contributor-d', type: 'User' },
  };
  const timeline = [{ event: 'reopened', created_at: '2026-12-06T22:00:00Z' }];
  assert.equal(lastReopenedAt(timeline), '2026-12-06T22:00:00Z');

  // 2 hours after reopen: stays open.
  const soon = evaluatePullRequest({ pull, timeline, config, people, now: NOW });
  assert.equal(soon.close, false);
  assert.equal(soon.reason, 'within-window');

  // 25 hours after reopen: closes again.
  const later = evaluatePullRequest({ pull, timeline, config, people, now: new Date('2026-12-07T23:00:00Z') });
  assert.equal(later.close, true);
});

test('changes-requested flag clears when the author pushes a commit or replies', () => {
  const pull = { user: { login: 'alice', type: 'User' } };
  const reviews = [{ user: { login: 'Godcreatebugs', type: 'User' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-06T10:00:00Z' }];
  assert.equal(hasUnaddressedChangesRequested({ pull, reviews, timeline: [], people }), true);
  assert.equal(hasUnaddressedChangesRequested({
    pull,
    reviews,
    timeline: [{ event: 'committed', committer: { date: '2026-12-06T11:00:00Z' } }],
    people,
  }), false);
  assert.equal(hasUnaddressedChangesRequested({
    pull,
    reviews,
    timeline: [{ event: 'commented', user: { login: 'alice' }, created_at: '2026-12-06T11:00:00Z' }],
    people,
  }), false);
});

test('dryRun reports matches without commenting or closing', async () => {
  const fake = fakeGitHub({
    pulls: [{
      number: 440,
      state: 'open',
      created_at: '2026-12-05T20:00:00Z',
      user: { login: 'contributor-e', type: 'User' },
      head: { sha: 'e1' },
    }],
  });
  const result = await closeStalePullRequests({ gh: fake.gh, config, people, now: NOW, dryRun: true });
  assert.equal(result.length, 1);
  assert.deepEqual(fake.closed, []);
  assert.deepEqual(fake.comments, []);
});

test('failingChecks filters completed failing conclusions and buildCloseComment truncates long lists', () => {
  const names = failingChecks([
    { name: 'a', status: 'completed', conclusion: 'failure' },
    { name: 'b', status: 'in_progress', conclusion: null },
    { name: 'c', status: 'completed', conclusion: 'timed_out' },
  ]);
  assert.deepEqual(names, ['a', 'c']);
  const msg = buildCloseComment({
    login: 'dev',
    hours: 24,
    discordUrl: config.discordUrl,
    failedChecks: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
  });
  assert.match(msg, /c1, c2, c3, c4, c5, \.\.\./);
});
