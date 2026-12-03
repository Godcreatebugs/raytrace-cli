import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The internship challenge leaderboard (rules: .github/leaderboard.json and
// CONTRIBUTING.md). Every run recomputes the whole board from GitHub, so a
// label changed later, a late merge or a missed run never leaves it wrong:
//
//   merged PR with a points:N label            N  (maintainer override, incl. partial credit and 0)
//   merged PR closing a `wanted` issue         that issue's points:N
//   merged PR closing a `bug` issue            points.bugFix
//   any other merged PR                        points.default
//   issue labelled bug:confirmed               points.bugReport to its author
//
// Maintainers in `excluded`, bots and deleted accounts never score. Only PRs
// merged (and bug reports opened) from `start` to the end of `end` count.
//
// The workflow runs this with the base branch checked out; it reads PR
// metadata only and never checks out or runs a PR's code.

const POINTS_LABEL = /^points:(\d+)$/;

const labelNames = (node) => (node?.labels?.nodes ?? []).map((label) => label.name);

/** The points:N on a list of label names, or null. Several: the highest. */
export function pointsFromLabels(names) {
  const values = names.map((name) => POINTS_LABEL.exec(name)).filter(Boolean).map((match) => Number(match[1]));
  return values.length ? Math.max(...values) : null;
}

/** Whether `login` may score: not a maintainer, not a bot, not a deleted account. */
export function eligible(author, config) {
  if (!author?.login) return false;
  if (author.__typename === 'Bot' || author.login.endsWith('[bot]')) return false;
  const login = author.login.toLowerCase();
  return !config.excluded.some((name) => name.toLowerCase() === login);
}

/** Whether an ISO time falls inside the challenge: from `start` to the end of `end`. */
export function inWindow(time, config) {
  if (!time) return false;
  const at = Date.parse(time);
  if (at < Date.parse(`${config.start}T00:00:00Z`)) return false;
  return !config.end || at <= Date.parse(`${config.end}T23:59:59.999Z`);
}

/** Points for one merged PR, and why. */
export function scorePullRequest(pr, config) {
  const override = pointsFromLabels(labelNames(pr));
  if (override !== null) return { points: override, reason: 'label' };
  const closes = pr.closingIssuesReferences?.nodes ?? [];
  const wanted = closes.filter((issue) => labelNames(issue).includes('wanted'))
    .map((issue) => pointsFromLabels(labelNames(issue))).filter((points) => points !== null);
  if (wanted.length) return { points: Math.max(...wanted), reason: 'wanted' };
  if (closes.some((issue) => labelNames(issue).includes('bug'))) return { points: config.points.bugFix, reason: 'bug fix' };
  return { points: config.points.default, reason: 'merged PR' };
}

/** Ranked rows ({ login, points, prs, bugReports, events }) from merged PRs and confirmed bug reports. */
export function buildLeaderboard({ pullRequests, bugReports }, config) {
  const people = new Map();
  const person = (login) => {
    if (!people.has(login)) people.set(login, { login, points: 0, prs: 0, bugReports: 0, lastScoredAt: '', events: [] });
    return people.get(login);
  };
  const add = (login, points, at, event) => {
    const row = person(login);
    row.points += points;
    if (points > 0 && at > row.lastScoredAt) row.lastScoredAt = at;
    row.events.push({ ...event, login, points, at });
  };
  for (const pr of pullRequests) {
    if (!pr.mergedAt || !eligible(pr.author, config) || !inWindow(pr.mergedAt, config)) continue;
    const { points, reason } = scorePullRequest(pr, config);
    person(pr.author.login).prs += 1;
    add(pr.author.login, points, pr.mergedAt, { kind: 'pr', number: pr.number, title: pr.title, reason });
  }
  for (const issue of bugReports) {
    if (!labelNames(issue).includes('bug:confirmed') || !eligible(issue.author, config) || !inWindow(issue.createdAt, config)) continue;
    person(issue.author.login).bugReports += 1;
    add(issue.author.login, config.points.bugReport, issue.createdAt, { kind: 'bug', number: issue.number, title: issue.title, reason: 'bug report' });
  }
  // Ties go to whoever reached the score first.
  return [...people.values()].filter((row) => row.points > 0).sort((a, b) =>
    b.points - a.points || a.lastScoredAt.localeCompare(b.lastScoredAt) || a.login.localeCompare(b.login));
}

/** Text from a title, safe in a Markdown table: no pipes, newlines or @mentions. */
export function cell(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').replace(/@/g, '@\u200b').trim();
}

const MEDALS = ['🥇', '🥈', '🥉'];
const UPDATED = '<!-- leaderboard:updated -->';
const day = (iso) => iso.slice(0, 10);

/** The discussion body. */
export function renderLeaderboard(rows, config, now = new Date().toISOString()) {
  const lines = [
    '# 🏆 Internship Challenge Leaderboard',
    '',
    'The top 3 on this leaderboard get the chance to join the RayTrace team as **remote, paid interns**.',
    '',
    `👉 **Rules, scoring and wanted features: #${config.rulesDiscussion}.** Ask questions there; this post is updated by a bot and locked.`,
    '',
  ];
  if (!rows.length) {
    lines.push('**No points yet.** The board fills in as PRs merge.');
  } else {
    lines.push('| Rank | Contributor | Points | Merged PRs | Bug reports |', '|---:|---|---:|---:|---:|');
    rows.forEach((row, index) => lines.push(
      `| ${MEDALS[index] ?? index + 1} | [${row.login}](https://github.com/${row.login}) | **${row.points}** | ${row.prs} | ${row.bugReports} |`));
    const recent = rows.flatMap((row) => row.events).sort((a, b) => b.at.localeCompare(a.at) || b.number - a.number).slice(0, 10);
    lines.push('', '### Latest points', '');
    for (const event of recent) {
      lines.push(`- ${day(event.at)} · ${event.login} **+${event.points}** · #${event.number} ${cell(event.title)} _(${event.reason})_`);
    }
  }
  const window = config.end ? `${config.start} to ${config.end}` : `from ${config.start} (end date to be announced in #${config.rulesDiscussion})`;
  lines.push('', '---', `<sub>Counts PRs merged ${window}.</sub>`, '', `${UPDATED}<sub>Last updated ${now.slice(0, 16).replace('T', ' ')} UTC.</sub>`);
  return `${lines.join('\n')}\n`;
}

/** Bodies equal apart from the "last updated" line, so a run with nothing new edits nothing. */
export function sameBoard(a, b) {
  const strip = (body) => String(body ?? '').replace(/\r\n/g, '\n').split('\n').filter((line) => !line.startsWith(UPDATED)).join('\n').trim();
  return strip(a) === strip(b);
}

async function graphql(token, query, variables) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'raytrace-leaderboard' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await response.json();
  if (!response.ok || json.errors) throw new Error(`GitHub GraphQL: ${JSON.stringify(json.errors ?? json)}`);
  return json.data;
}

const LABELS = 'labels(first: 30) { nodes { name } }';
const AUTHOR = 'author { login __typename }';

async function search(token, q, fields) {
  const nodes = [];
  let after = null;
  do {
    const data = await graphql(token, `query($q: String!, $after: String) {
      search(query: $q, type: ISSUE, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${fields} } }
    }`, { q, after });
    nodes.push(...data.search.nodes);
    after = data.search.pageInfo.hasNextPage ? data.search.pageInfo.endCursor : null;
  } while (after);
  return nodes;
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const [owner, name] = (process.env.GITHUB_REPOSITORY ?? 'RayTrace-Inc/RayTrace').split('/');
  const dryRun = process.argv.includes('--dry-run');
  if (!token) throw new Error('GITHUB_TOKEN is required.');
  const config = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const repo = `repo:${owner}/${name}`;
  const pullRequests = await search(token, `${repo} is:pr is:merged merged:>=${config.start}`, `... on PullRequest {
    number title mergedAt ${AUTHOR} ${LABELS}
    closingIssuesReferences(first: 10) { nodes { number ${LABELS} } } }`);
  const bugReports = await search(token, `${repo} is:issue label:"bug:confirmed" created:>=${config.start}`,
    `... on Issue { number title createdAt ${AUTHOR} ${LABELS} }`);
  const rows = buildLeaderboard({ pullRequests, bugReports }, config);
  const body = renderLeaderboard(rows, config);
  if (dryRun) { process.stdout.write(body); return; }
  const fields = 'id number title body url viewerCanUpdate';
  const { repository } = await graphql(token, `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      id
      discussion(number: $number) { ${fields} }
      discussionCategories(first: 25) { nodes { id slug } }
      discussions(first: 50, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${fields} } }
    } }`, { owner, name, number: config.leaderboardDiscussion });
  let discussion = pickDiscussion(repository.discussion, repository.discussions.nodes);
  if (!discussion) {
    // The Actions token can edit only discussions it created, so it makes its own board.
    const category = repository.discussionCategories.nodes.find((node) => node.slug === config.leaderboardCategory);
    if (!category) throw new Error(`No discussion category "${config.leaderboardCategory}".`);
    ({ createDiscussion: { discussion } } = await graphql(token, `mutation($repo: ID!, $category: ID!, $title: String!, $body: String!) {
      createDiscussion(input: { repositoryId: $repo, categoryId: $category, title: $title, body: $body }) { discussion { ${fields} } } }`,
    { repo: repository.id, category: category.id, title: BOARD_TITLE, body }));
    console.log(`Created the leaderboard discussion #${discussion.number}: ${discussion.url}`);
    return;
  }
  if (discussion.number !== config.leaderboardDiscussion) console.log(`#${config.leaderboardDiscussion} is not editable by this token; using #${discussion.number}.`);
  if (sameBoard(discussion.body, body)) { console.log(`Leaderboard unchanged (#${discussion.number}).`); return; }
  await graphql(token, `mutation($id: ID!, $body: String!) { updateDiscussion(input: { discussionId: $id, body: $body }) { discussion { number } } }`,
    { id: discussion.id, body });
  console.log(`Leaderboard #${discussion.number} updated: ${rows.length} contributor(s) from ${pullRequests.length} merged PR(s) and ${bugReports.length} bug report(s).`);
}

export const BOARD_TITLE = '🏆 Internship Challenge Leaderboard';

/** The discussion to write the board into: the configured one if this token may edit
 * it, else the newest editable one with the board's title, else null (create one). */
export function pickDiscussion(configured, recent) {
  if (configured?.viewerCanUpdate) return configured;
  return recent.find((node) => node.viewerCanUpdate && node.title === BOARD_TITLE) ?? null;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
