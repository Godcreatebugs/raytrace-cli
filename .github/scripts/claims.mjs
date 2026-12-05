import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { eligible, pointsFromLabels } from './leaderboard.mjs';

// Issue claims for the internship challenge (CONTRIBUTING.md, "Claiming work";
// settings in .github/claims.json). Being assigned to an issue is the claim:
//
//   /claim     on an open issue: assigns the commenter if a slot is free.
//              `slots` people per issue; a feature issue worth
//              `bigFeaturePoints` or more has `bigFeatureSlots`. Asking again
//              never takes a second slot.
//   /unclaim   gives the slot back.
//
// A contributor holds at most `openClaims` claims with no pull request linked
// yet, and may have at most `openPullRequests` open pull requests. A claim
// with no open or merged pull request from its holder linking the issue
// `hours` after it was made is dropped by the scheduled run. Maintainers
// (leaderboard.json `excluded`) are never limited, counted or dropped.
//
// The workflow runs this with the base branch checked out. It reads issues,
// timelines and pull requests through the API and only ever assigns,
// unassigns and comments; it never checks out or runs a pull request's code.

/** 'claim', 'unclaim' or null: a line of the comment must be exactly the command. Code blocks and quotes don't count. */
export function parseCommand(body) {
  const text = String(body ?? '').replace(/```[\s\S]*?```/g, '').replace(/<!--[\s\S]*?-->/g, '');
  for (const line of text.split(/\r?\n/)) {
    const word = line.trim().toLowerCase();
    if (word === '/claim') return 'claim';
    if (word === '/unclaim') return 'unclaim';
  }
  return null;
}

const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

/** Whether a login is a contributor: not a maintainer, not a bot. */
export function isContributor(login, people) {
  return eligible({ login, __typename: 'User' }, people);
}

/** How many contributors may claim this issue at once. */
export function slotsFor(issue, config) {
  const points = pointsFromLabels((issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)));
  return points !== null && points >= config.bigFeaturePoints ? config.bigFeatureSlots : config.slots;
}

/** When `login` was last assigned to the issue (ISO time from its timeline), or null. */
export function claimedAt(timeline, login) {
  let at = null;
  for (const event of timeline) {
    if (event.event === 'assigned' && same(event.assignee?.login, login) && (!at || event.created_at > at)) at = event.created_at;
  }
  return at;
}

/** Whether `login` opened a pull request in `repo` that links the issue and is still open or was merged. */
export function hasPullRequest(timeline, login, repo) {
  return timeline.some((event) => {
    const source = event.event === 'cross-referenced' ? event.source?.issue : null;
    if (!source?.pull_request || !same(source.user?.login, login)) return false;
    if (!String(source.html_url ?? '').toLowerCase().includes(`/${repo.toLowerCase()}/pull/`)) return false;
    return source.state === 'open' || Boolean(source.pull_request.merged_at);
  });
}

/** When a claim made at `at` expires: `hours` after it, or after `from` for claims made before the bot started. */
export function deadline(at, config) {
  const start = Math.max(Date.parse(at), Date.parse(config.from));
  return new Date(start + config.hours * 3600_000);
}

const when = (date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const mention = (logins) => logins.map((login) => `@${login}`).join(', ');

/** Contributors assigned to an issue, earliest claim first, so racing claims settle the same way in every run. */
function holders(issue, timeline, people) {
  return (issue.assignees ?? []).map((user) => user.login).filter((login) => isContributor(login, people))
    .map((login) => ({ login, at: claimedAt(timeline, login) ?? '' }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.login.localeCompare(b.login));
}

/** Handles one issue comment. Returns what it did ({ action, reply }), or null when the comment isn't a command. */
export async function handleComment({ gh, event, config, people, repo, now = new Date() }) {
  if (!event.issue || event.issue.pull_request) return null;
  const command = parseCommand(event.comment?.body);
  const login = event.comment?.user?.login;
  if (!command || !login || event.comment.user.type === 'Bot' || login.endsWith('[bot]')) return null;
  const number = event.issue.number;
  const done = async (action, reply) => { await gh.comment(number, reply); return { action, reply }; };

  const issue = await gh.issue(number);
  const assigned = (issue.assignees ?? []).some((user) => same(user.login, login));
  const contributor = isContributor(login, people);

  if (command === 'unclaim') {
    if (!assigned) return done('none', `@${login} you don't have a claim on this issue.`);
    await gh.removeAssignees(number, [login]);
    return done('unclaimed', `@${login} released. The slot is open again: comment \`/claim\` to take it.`);
  }

  if (issue.state !== 'open') return done('refused', `@${login} this issue is closed, so it can't be claimed.`);
  if (!contributor) {
    if (!assigned) await gh.addAssignees(number, [login]);
    return done('claimed', `@${login} assigned (maintainer: no slot used).`);
  }
  const timeline = await gh.timeline(number);
  const limit = slotsFor(issue, config);
  if (assigned) {
    const note = hasPullRequest(timeline, login, repo) ? 'Your pull request is linked.'
      : `Link a pull request by ${when(deadline(claimedAt(timeline, login) ?? now.toISOString(), config))}, or the claim expires.`;
    return done('none', `@${login} you already have this issue. ${note}`);
  }
  const current = holders(issue, timeline, people);
  if (current.length >= limit) {
    return done('refused', `@${login} this issue is full: ${limit === 1 ? 'it has 1 slot' : `all ${limit} slots are taken`} (${current.map((h) => h.login).join(', ')}). A slot opens if someone runs \`/unclaim\` or their claim expires without a pull request. Or pick another issue.`);
  }

  const openPulls = (await gh.openPullRequests()).filter((pull) => same(pull.user?.login, login));
  if (openPulls.length >= config.openPullRequests) {
    return done('refused', `@${login} you have ${openPulls.length} open pull requests (${openPulls.map((pull) => `#${pull.number}`).join(', ')}). The limit is ${config.openPullRequests}: get one merged or closed before claiming more.`);
  }
  const unfinished = [];
  for (const other of await gh.assignedIssues(login)) {
    if (other.number === number) continue;
    if (!hasPullRequest(await gh.timeline(other.number), login, repo)) unfinished.push(other.number);
  }
  if (unfinished.length >= config.openClaims) {
    return done('refused', `@${login} you already have ${unfinished.map((n) => `#${n}`).join(', ')} claimed with no pull request linked. Open a pull request for it, or comment \`/unclaim\` there, before claiming another.`);
  }

  const updated = await gh.addAssignees(number, [login]);
  if (!(updated?.assignees ?? []).some((user) => same(user.login, login))) {
    return done('refused', `@${login} GitHub didn't let the bot assign you to this issue. A maintainer will take a look.`);
  }
  // Claims racing for the last slot: the earliest assignments keep it, the same way in every run.
  const after = await gh.timeline(number);
  const kept = holders(updated, after, people).slice(0, limit);
  if (!kept.some((h) => same(h.login, login))) {
    await gh.removeAssignees(number, [login]);
    return done('refused', `@${login} someone took the last slot just before you. A slot opens if someone runs \`/unclaim\` or their claim expires. Or pick another issue.`);
  }
  const by = when(deadline(claimedAt(after, login) ?? now.toISOString(), config));
  const shared = limit > 1
    ? ` Up to ${limit} people can claim this issue at a time; even if all ${limit} raise a pull request, only the best pull request merged earns the points and the others score 0.`
    : '';
  return done('claimed', `@${login} it's yours (${kept.length} of ${limit} slot${limit === 1 ? '' : 's'} taken). Open a pull request, a draft is fine, with \`Closes #${number}\` or \`Part of #${number}\` by ${by}, or the claim expires.${shared}`);
}

/** Drops every claim past its deadline with no linked pull request. Returns [{ number, logins }]. */
export async function expireClaims({ gh, config, people, repo, now = new Date() }) {
  const dropped = [];
  for (const issue of await gh.issuesWithAssignees()) {
    const timeline = await gh.timeline(issue.number);
    const expired = holders(issue, timeline, people)
      .filter((h) => h.at && deadline(h.at, config) <= now && !hasPullRequest(timeline, h.login, repo))
      .map((h) => h.login);
    if (!expired.length) continue;
    await gh.removeAssignees(issue.number, expired);
    await gh.comment(issue.number, `${mention(expired)} your claim expired: no pull request linked this issue within ${config.hours} hours of claiming. The slot is open again; comment \`/claim\` to take it.`);
    dropped.push({ number: issue.number, logins: expired });
  }
  return dropped;
}

/** A small GitHub REST client for this repository. */
export function github(token, repo, fetchImpl = fetch) {
  const base = `https://api.github.com/repos/${repo}`;
  async function request(method, path, body) {
    const url = path.startsWith('https://') ? path : `${base}${path}`;
    const response = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'content-type': 'application/json', 'user-agent': 'raytrace-claims', 'x-github-api-version': '2022-11-28',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`GitHub ${method} ${url}: ${response.status} ${await response.text()}`);
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1] ?? null;
    return { data: response.status === 204 ? null : await response.json(), next };
  }
  async function all(path) {
    const items = [];
    for (let url = path; url;) {
      const page = await request('GET', url);
      items.push(...page.data);
      url = page.next;
    }
    return items;
  }
  const issuesOnly = (items) => items.filter((item) => !item.pull_request);
  return {
    issue: async (number) => (await request('GET', `/issues/${number}`)).data,
    timeline: (number) => all(`/issues/${number}/timeline?per_page=100`),
    assignedIssues: async (login) => issuesOnly(await all(`/issues?state=open&assignee=${encodeURIComponent(login)}&per_page=100`)),
    issuesWithAssignees: async () => issuesOnly(await all('/issues?state=open&assignee=*&per_page=100')),
    openPullRequests: () => all('/pulls?state=open&per_page=100'),
    addAssignees: async (number, logins) => (await request('POST', `/issues/${number}/assignees`, { assignees: logins })).data,
    removeAssignees: async (number, logins) => (await request('DELETE', `/issues/${number}/assignees`, { assignees: logins })).data,
    comment: async (number, body) => (await request('POST', `/issues/${number}/comments`, { body })).data,
  };
}

async function main() {
  const mode = process.argv[2];
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY ?? 'RayTrace-Inc/RayTrace';
  if (!token) throw new Error('GITHUB_TOKEN is required.');
  const config = JSON.parse(readFileSync(new URL('../claims.json', import.meta.url), 'utf8'));
  const people = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const gh = github(token, repo);
  if (mode === 'comment') {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const result = await handleComment({ gh, event, config, people, repo });
    console.log(result ? `${result.action}: ${result.reply}` : 'Not a claim command.');
  } else if (mode === 'expire') {
    const dropped = await expireClaims({ gh, config, people, repo });
    console.log(dropped.length ? dropped.map((d) => `#${d.number}: ${d.logins.join(', ')}`).join('\n') : 'No expired claims.');
  } else {
    throw new Error('Usage: claims.mjs comment|expire');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
