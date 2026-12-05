import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  claimedAt, deadline, expireClaims, github, handleComment, hasPullRequest, parseCommand, slotsFor,
} from '../.github/scripts/claims.mjs';

const repo = 'RayTrace-Inc/RayTrace';
const people = JSON.parse(readFileSync(new URL('../.github/leaderboard.json', import.meta.url), 'utf8'));
const config = {
  from: '2026-12-05T00:00:00Z', hours: 24, slots: 3, bigFeaturePoints: 10, bigFeatureSlots: 1, openClaims: 1, openPullRequests: 2,
};
const NOW = new Date('2026-12-06T12:00:00Z');

/** An in-memory GitHub: issues, their timelines, open pull requests and posted comments. */
function fakeGitHub({ issues = [], pulls = [] } = {}) {
  const state = { issues: new Map(), timelines: new Map(), pulls, comments: [], clock: Date.parse('2026-12-06T10:00:00Z') };
  const tick = () => new Date(state.clock += 60_000).toISOString();
  for (const issue of issues) {
    state.issues.set(issue.number, { state: 'open', labels: [], ...issue, assignees: [] });
    state.timelines.set(issue.number, []);
    for (const [login, at] of issue.claims ?? []) {
      state.issues.get(issue.number).assignees.push({ login });
      state.timelines.get(issue.number).push({ event: 'assigned', assignee: { login }, created_at: at });
    }
  }
  const linkPullRequest = (number, login, { pr = 500, prState = 'open', merged = false } = {}) => state.timelines.get(number).push({
    event: 'cross-referenced', created_at: tick(),
    source: { issue: { number: pr, state: prState, user: { login }, html_url: `https://github.com/${repo}/pull/${pr}`, pull_request: { merged_at: merged ? '2026-12-06T11:00:00Z' : null } } },
  });
  const copy = (value) => structuredClone(value);
  const gh = {
    issue: async (number) => copy(state.issues.get(number)),
    timeline: async (number) => copy(state.timelines.get(number) ?? []),
    assignedIssues: async (login) => copy([...state.issues.values()].filter((issue) => issue.state === 'open' && issue.assignees.some((user) => user.login === login))),
    issuesWithAssignees: async () => copy([...state.issues.values()].filter((issue) => issue.state === 'open' && issue.assignees.length)),
    openPullRequests: async () => copy(state.pulls),
    addAssignees: async (number, logins) => {
      const issue = state.issues.get(number);
      for (const login of logins) {
        if (issue.assignees.some((user) => user.login === login)) continue;
        issue.assignees.push({ login });
        state.timelines.get(number).push({ event: 'assigned', assignee: { login }, created_at: tick() });
      }
      return copy(issue);
    },
    removeAssignees: async (number, logins) => {
      const issue = state.issues.get(number);
      issue.assignees = issue.assignees.filter((user) => !logins.includes(user.login));
      return copy(issue);
    },
    comment: async (number, body) => { state.comments.push({ number, body }); },
  };
  return { gh, state, linkPullRequest, assignees: (number) => state.issues.get(number).assignees.map((user) => user.login) };
}

const comment = (number, login, body, { type = 'User', pullRequest = false } = {}) => ({
  issue: { number, ...(pullRequest ? { pull_request: {} } : {}) }, comment: { body, user: { login, type } },
});
const run = (fake, event) => handleComment({ gh: fake.gh, event, config, people, repo, now: NOW });

test('the checked-in claims config parses and matches the rules in CONTRIBUTING.md', () => {
  const real = JSON.parse(readFileSync(new URL('../.github/claims.json', import.meta.url), 'utf8'));
  assert.deepEqual({ ...real, from: undefined }, { ...config, from: undefined });
  assert.ok(!Number.isNaN(Date.parse(real.from)));
  const contributing = readFileSync(new URL('../CONTRIBUTING.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  for (const text of ['`/claim`', '`/unclaim`', '24 hours', '3 people', '10 points or more']) assert.ok(contributing.includes(text), text);
});

test('only a line that is exactly the command counts', () => {
  assert.equal(parseCommand('/claim'), 'claim');
  assert.equal(parseCommand('  /CLAIM  \r\n'), 'claim');
  assert.equal(parseCommand('Hi! I would like this.\n/claim\nPlan: ...'), 'claim');
  assert.equal(parseCommand('/unclaim'), 'unclaim');
  assert.equal(parseCommand('can I /claim this?'), null);
  assert.equal(parseCommand('> /claim'), null);
  assert.equal(parseCommand('```\n/claim\n```'), null);
  assert.equal(parseCommand('<!--\n/claim\n-->'), null);
  assert.equal(parseCommand('/claimed'), null);
  assert.equal(parseCommand(null), null);
});

test('3 slots per issue; a feature worth 10 points or more has 1', () => {
  assert.equal(slotsFor({ labels: [{ name: 'good first issue' }, { name: 'points:2' }] }, config), 3);
  assert.equal(slotsFor({ labels: [] }, config), 3);
  assert.equal(slotsFor({ labels: [{ name: 'feature' }, { name: 'points:5' }] }, config), 3);
  assert.equal(slotsFor({ labels: [{ name: 'points:10' }] }, config), 1);
  assert.equal(slotsFor({ labels: ['points:15'] }, config), 1);
});

test('claim time is the latest assignment; a claim from before the bot started gets 24 hours from its start', () => {
  const timeline = [
    { event: 'assigned', assignee: { login: 'alice' }, created_at: '2026-12-05T10:00:00Z' },
    { event: 'unassigned', assignee: { login: 'alice' }, created_at: '2026-12-05T11:00:00Z' },
    { event: 'assigned', assignee: { login: 'alice' }, created_at: '2026-12-06T09:00:00Z' },
  ];
  assert.equal(claimedAt(timeline, 'Alice'), '2026-12-06T09:00:00Z');
  assert.equal(claimedAt(timeline, 'bob'), null);
  assert.equal(deadline('2026-12-06T09:00:00Z', config).toISOString(), '2026-12-07T09:00:00.000Z');
  assert.equal(deadline('2026-11-27T16:59:21Z', config).toISOString(), '2026-12-06T00:00:00.000Z');
});

test('a linked pull request counts only if the claimant opened it here and it is open or merged', () => {
  const ref = (login, state, merged, url = `https://github.com/${repo}/pull/9`) => ({
    event: 'cross-referenced', source: { issue: { state, user: { login }, html_url: url, pull_request: { merged_at: merged } } },
  });
  assert.equal(hasPullRequest([ref('alice', 'open', null)], 'alice', repo), true);
  assert.equal(hasPullRequest([ref('alice', 'closed', '2026-12-06T00:00:00Z')], 'alice', repo), true);
  assert.equal(hasPullRequest([ref('alice', 'closed', null)], 'alice', repo), false, 'closed without merging');
  assert.equal(hasPullRequest([ref('bob', 'open', null)], 'alice', repo), false, 'someone else\'s PR');
  assert.equal(hasPullRequest([ref('alice', 'open', null, 'https://github.com/alice/other/pull/1')], 'alice', repo), false, 'another repo');
  const issueMention = { event: 'cross-referenced', source: { issue: { state: 'open', user: { login: 'alice' }, html_url: `https://github.com/${repo}/issues/3` } } };
  assert.equal(hasPullRequest([issueMention], 'alice', repo), false, 'an issue, not a PR');
});

test('/claim assigns the commenter and says when the claim expires', async () => {
  const fake = fakeGitHub({ issues: [{ number: 240, labels: [{ name: 'points:1' }] }] });
  const result = await run(fake, comment(240, 'alice', '/claim'));
  assert.equal(result.action, 'claimed');
  assert.deepEqual(fake.assignees(240), ['alice']);
  assert.match(result.reply, /^@alice it's yours \(1 of 3 slots taken\)/);
  assert.match(result.reply, /`Closes #240`/);
  assert.match(result.reply, /by 2026-12-07 10:01 UTC/);
  assert.match(result.reply, /the others score 0/);
  assert.deepEqual(fake.state.comments.map((c) => c.number), [240]);
});

test('3 unique people per issue: repeat claims take no second slot and a 4th is refused', async () => {
  const fake = fakeGitHub({ issues: [{ number: 236 }] });
  for (const login of ['alice', 'bob']) assert.equal((await run(fake, comment(236, login, '/claim'))).action, 'claimed');
  const again = await run(fake, comment(236, 'alice', '/claim'));
  assert.equal(again.action, 'none');
  assert.match(again.reply, /already have this issue/);
  assert.equal((await run(fake, comment(236, 'carol', '/claim'))).action, 'claimed');
  const full = await run(fake, comment(236, 'dave', '/claim'));
  assert.equal(full.action, 'refused');
  assert.match(full.reply, /all 3 slots are taken \(alice, bob, carol\)/);
  assert.deepEqual(fake.assignees(236), ['alice', 'bob', 'carol']);
});

test('a feature worth 10 points or more takes 1 claimant', async () => {
  const fake = fakeGitHub({ issues: [{ number: 229, labels: [{ name: 'feature' }, { name: 'points:15' }] }] });
  assert.match((await run(fake, comment(229, 'alice', '/claim'))).reply, /1 of 1 slot taken/);
  const refused = await run(fake, comment(229, 'bob', '/claim'));
  assert.match(refused.reply, /it has 1 slot \(alice\)/);
  assert.deepEqual(fake.assignees(229), ['alice']);
});

test('maintainers take no slot and are never limited', async () => {
  const fake = fakeGitHub({ issues: [{ number: 229, labels: [{ name: 'points:15' }], claims: [['alice', '2026-12-06T09:00:00Z']] }] });
  const result = await run(fake, comment(229, 'revanthchristober', '/claim'));
  assert.equal(result.action, 'claimed');
  assert.deepEqual(fake.assignees(229), ['alice', 'revanthchristober']);
  assert.equal((await run(fake, comment(229, 'bob', '/claim'))).action, 'refused', 'the maintainer did not free a contributor slot');
});

test('one claim without a pull request at a time', async () => {
  const fake = fakeGitHub({ issues: [{ number: 236 }, { number: 237 }] });
  await run(fake, comment(236, 'alice', '/claim'));
  const second = await run(fake, comment(237, 'alice', '/claim'));
  assert.equal(second.action, 'refused');
  assert.match(second.reply, /already have #236 claimed with no pull request linked/);
  assert.deepEqual(fake.assignees(237), []);
  fake.linkPullRequest(236, 'alice');
  assert.equal((await run(fake, comment(237, 'alice', '/claim'))).action, 'claimed', 'free again once a PR is linked');
});

test('at most 2 open pull requests', async () => {
  const fake = fakeGitHub({ issues: [{ number: 236 }], pulls: [{ number: 1, user: { login: 'alice' } }, { number: 2, user: { login: 'Alice' } }, { number: 3, user: { login: 'bob' } }] });
  const result = await run(fake, comment(236, 'alice', '/claim'));
  assert.equal(result.action, 'refused');
  assert.match(result.reply, /2 open pull requests \(#1, #2\)/);
  assert.equal((await run(fake, comment(236, 'bob', '/claim'))).action, 'claimed');
});

test('/unclaim frees the slot; on an issue you don\'t hold it changes nothing', async () => {
  const fake = fakeGitHub({ issues: [{ number: 229, labels: [{ name: 'points:10' }], claims: [['alice', '2026-12-06T09:00:00Z']] }] });
  assert.equal((await run(fake, comment(229, 'bob', '/unclaim'))).action, 'none');
  assert.deepEqual(fake.assignees(229), ['alice']);
  assert.equal((await run(fake, comment(229, 'alice', '/unclaim'))).action, 'unclaimed');
  assert.equal((await run(fake, comment(229, 'bob', '/claim'))).action, 'claimed');
});

test('closed issues, pull request comments, bots and ordinary comments are left alone', async () => {
  const fake = fakeGitHub({ issues: [{ number: 1, state: 'closed' }, { number: 2 }] });
  assert.equal((await run(fake, comment(1, 'alice', '/claim'))).action, 'refused');
  assert.equal(await run(fake, comment(2, 'alice', '/claim', { pullRequest: true })), null);
  assert.equal(await run(fake, comment(2, 'helper[bot]', '/claim')), null);
  assert.equal(await run(fake, comment(2, 'some-app', '/claim', { type: 'Bot' })), null);
  assert.equal(await run(fake, comment(2, 'alice', 'Can I take this one?')), null);
  assert.deepEqual(fake.assignees(2), []);
});

test('if GitHub refuses the assignment, the commenter is told', async () => {
  const fake = fakeGitHub({ issues: [{ number: 2 }] });
  fake.gh.addAssignees = async (number) => structuredClone(fake.state.issues.get(number));
  const result = await run(fake, comment(2, 'alice', '/claim'));
  assert.equal(result.action, 'refused');
  assert.match(result.reply, /didn't let the bot assign you/);
});

test('two claims racing for the last slot: the earlier assignment keeps it', async () => {
  const fake = fakeGitHub({ issues: [{ number: 229, labels: [{ name: 'points:10' }] }] });
  // Bob's run assigned him a moment before Alice's run got there, after both saw a free slot.
  const realIssue = fake.gh.issue;
  let first = true;
  fake.gh.issue = async (number) => {
    const snapshot = await realIssue(number);
    if (first) { first = false; await fake.gh.addAssignees(number, ['bob']); }
    return snapshot;
  };
  const result = await run(fake, comment(229, 'alice', '/claim'));
  assert.equal(result.action, 'refused');
  assert.match(result.reply, /took the last slot just before you/);
  assert.deepEqual(fake.assignees(229), ['bob']);
});

test('the hourly run drops claims past 24 hours with no linked pull request, and only those', async () => {
  const fake = fakeGitHub({
    issues: [
      { number: 236, claims: [['alice', '2026-12-05T10:00:00Z'], ['bob', '2026-12-05T10:00:00Z'], ['carol', '2026-12-06T09:00:00Z']] },
      { number: 127, claims: [['dave', '2026-11-27T16:59:21Z']] },
      { number: 245, claims: [['revanthchristober', '2026-12-01T00:00:00Z']] },
    ],
  });
  fake.linkPullRequest(236, 'bob');
  const dropped = await expireClaims({ gh: fake.gh, config, people, repo, now: NOW });
  assert.deepEqual(dropped, [{ number: 236, logins: ['alice'] }, { number: 127, logins: ['dave'] }]);
  assert.deepEqual(fake.assignees(236), ['bob', 'carol'], 'bob has a PR; carol is inside 24 hours');
  assert.deepEqual(fake.assignees(245), ['revanthchristober'], 'maintainers never expire');
  assert.match(fake.state.comments[0].body, /^@alice your claim expired: no pull request linked this issue within 24 hours/);

  // An older assignment gets its 24 hours from the start date, not from when it was made.
  const early = fakeGitHub({ issues: [{ number: 127, claims: [['dave', '2026-11-27T16:59:21Z']] }] });
  assert.deepEqual(await expireClaims({ gh: early.gh, config, people, repo, now: new Date('2026-12-05T23:00:00Z') }), []);
});

test('a claim whose pull request was closed without merging expires', async () => {
  const fake = fakeGitHub({ issues: [{ number: 236, claims: [['alice', '2026-12-05T10:00:00Z']] }] });
  fake.linkPullRequest(236, 'alice', { prState: 'closed' });
  assert.deepEqual(await expireClaims({ gh: fake.gh, config, people, repo, now: NOW }), [{ number: 236, logins: ['alice'] }]);
});

test('the REST client follows pagination and sends the token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body });
    const next = url.endsWith('per_page=100') ? '<https://api.github.com/repos/o/r/issues/5/timeline?per_page=100&page=2>; rel="next"' : '';
    return new Response(JSON.stringify(url.includes('page=2') ? [{ event: 'b' }] : [{ event: 'a' }]), { status: 200, headers: { link: next } });
  };
  const gh = github('t0k', 'o/r', fetchImpl);
  assert.deepEqual((await gh.timeline(5)).map((e) => e.event), ['a', 'b']);
  assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/issues/5/timeline?per_page=100');
  assert.equal(calls[0].auth, 'Bearer t0k');
  await gh.removeAssignees(5, ['alice']);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.deepEqual(JSON.parse(calls.at(-1).body), { assignees: ['alice'] });
  const failing = github('t', 'o/r', async () => new Response('nope', { status: 403 }));
  await assert.rejects(failing.issue(1), /403 nope/);
});
