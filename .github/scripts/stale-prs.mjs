import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { eligible } from './leaderboard.mjs';

// Auto-closes contributor pull requests created on or after `config.from` that
// stay open past `config.hours` without merging (settings in .github/stale-prs.json).
//
// Existing PRs created before `config.from` and PRs from maintainers/bots are
// never closed. Reopening a PR resets its 24-hour clock from the latest
// `reopened` event so a genuine reopened PR is not closed again immediately.
//
// The workflow runs this from the default branch and reads pull requests,
// timelines, reviews and check runs through the API; it never checks out or
// runs pull request code.

const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required']);

/** Whether `user` is a contributor (not a maintainer or bot). */
export function isContributor(user, people) {
  if (!user?.login || user.type === 'Bot' || user.login.endsWith('[bot]')) return false;
  return eligible({ login: user.login, __typename: 'User' }, people);
}

/** Latest `reopened` event ISO timestamp from a PR timeline, or null. */
export function lastReopenedAt(timeline) {
  let at = null;
  for (const event of timeline ?? []) {
    if (event.event === 'reopened' && event.created_at && (!at || event.created_at > at)) at = event.created_at;
  }
  return at;
}

/** Whether a maintainer requested changes and the author has not pushed or replied since. */
export function hasUnaddressedChangesRequested({ pull, timeline = [], reviews = [], people }) {
  const author = pull.user?.login;
  let latestRequestAt = null;
  const latestByReviewer = new Map();
  for (const review of reviews) {
    const login = review.user?.login;
    if (!login || isContributor(review.user, people)) continue;
    const at = review.submitted_at ?? '';
    const state = String(review.state ?? '').toUpperCase();
    if (!['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(state)) continue;
    const prev = latestByReviewer.get(login.toLowerCase());
    if (!prev || at >= prev.at) latestByReviewer.set(login.toLowerCase(), { state, at });
  }
  for (const entry of latestByReviewer.values()) {
    if (entry.state === 'CHANGES_REQUESTED' && entry.at && (!latestRequestAt || entry.at > latestRequestAt)) {
      latestRequestAt = entry.at;
    }
  }
  if (!latestRequestAt) return false;

  const authorActedAfter = timeline.some((event) => {
    const at = event.created_at ?? event.committer?.date ?? event.author?.date ?? '';
    if (!at || at <= latestRequestAt) return false;
    if (event.event === 'committed' || event.event === 'head_ref_force_pushed') return true;
    if (event.event === 'commented' && same(event.user?.login ?? event.actor?.login, author)) return true;
    return false;
  });
  return !authorActedAfter;
}

/** Failing check run names on the PR head commit. */
export function failingChecks(checkRuns = []) {
  return checkRuns
    .filter((run) => run.status === 'completed' && FAILING_CONCLUSIONS.has(run.conclusion))
    .map((run) => run.name)
    .filter(Boolean);
}

/** Formats the closing comment posted when a PR expires past the merge limit. */
export function buildCloseComment({ login, hours, discordUrl, changesRequested = false, failedChecks = [] }) {
  const notes = [];
  if (changesRequested) notes.push('- Maintainer-requested changes have not been addressed yet.');
  if (failedChecks.length) {
    const shown = failedChecks.slice(0, 5).join(', ') + (failedChecks.length > 5 ? ', ...' : '');
    notes.push(`- Checks still failing: ${shown}.`);
  }
  const details = notes.length ? `\n\n${notes.join('\n')}` : '';
  return `@${login} We are closing this pull request because PRs have a ${hours}-hour limit to get merged.${details}\n\nIf you think this is a genuine PR, please reopen it. If you want it to get merged, reach out to the founders directly on Discord: ${discordUrl}`;
}

/**
 * Evaluates whether a single open pull request should be auto-closed.
 * Returns `{ close: false, reason }` or `{ close: true, deadline, comment, ... }`.
 */
export function evaluatePullRequest({ pull, timeline = [], reviews = [], checkRuns = [], config, people, now = new Date() }) {
  if (pull.state && pull.state !== 'open') return { close: false, reason: 'not-open' };
  if (!isContributor(pull.user, people)) return { close: false, reason: 'maintainer-or-bot' };

  const createdMs = Date.parse(pull.created_at);
  const fromMs = Date.parse(config.from);
  if (Number.isNaN(createdMs) || createdMs < fromMs) return { close: false, reason: 'before-cutoff' };

  const reopened = lastReopenedAt(timeline);
  const windowStartMs = reopened ? Math.max(createdMs, Date.parse(reopened)) : createdMs;
  const deadlineMs = windowStartMs + config.hours * 3600_000;
  if (now.getTime() < deadlineMs) return { close: false, reason: 'within-window', deadline: new Date(deadlineMs) };

  const changesRequested = hasUnaddressedChangesRequested({ pull, timeline, reviews, people });
  const failedChecks = failingChecks(checkRuns);
  const comment = buildCloseComment({
    login: pull.user.login,
    hours: config.hours,
    discordUrl: config.discordUrl,
    changesRequested,
    failedChecks,
  });
  return {
    close: true,
    deadline: new Date(deadlineMs),
    changesRequested,
    failedChecks,
    comment,
  };
}

/** Closes every eligible open PR past its 24-hour merge window. */
export async function closeStalePullRequests({ gh, config, people, now = new Date(), dryRun = false }) {
  const closed = [];
  const pulls = await gh.openPullRequests();
  for (const pull of pulls) {
    // Cheap pre-checks before making per-PR API requests.
    if (!isContributor(pull.user, people)) continue;
    const createdMs = Date.parse(pull.created_at);
    if (Number.isNaN(createdMs) || createdMs < Date.parse(config.from)) continue;

    const [timeline, reviews, checkRuns] = await Promise.all([
      gh.timeline(pull.number),
      gh.reviews(pull.number),
      pull.head?.sha ? gh.checkRuns(pull.head.sha) : Promise.resolve([]),
    ]);
    const decision = evaluatePullRequest({ pull, timeline, reviews, checkRuns, config, people, now });
    if (!decision.close) continue;

    if (!dryRun) {
      await gh.comment(pull.number, decision.comment);
      await gh.closePullRequest(pull.number);
    }
    closed.push({
      number: pull.number,
      login: pull.user.login,
      changesRequested: decision.changesRequested,
      failedChecks: decision.failedChecks,
    });
  }
  return closed;
}

/** Small GitHub REST client for stale PR closing. */
export function github(token, repo, fetchImpl = fetch) {
  const base = `https://api.github.com/repos/${repo}`;
  async function request(method, path, body) {
    const url = path.startsWith('https://') ? path : `${base}${path}`;
    const response = await fetchImpl(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'raytrace-stale-prs',
        'x-github-api-version': '2022-11-28',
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
  return {
    openPullRequests: () => all('/pulls?state=open&per_page=100'),
    timeline: (number) => all(`/issues/${number}/timeline?per_page=100`),
    reviews: (number) => all(`/pulls/${number}/reviews?per_page=100`),
    checkRuns: async (sha) => {
      try {
        return (await request('GET', `/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`)).data.check_runs ?? [];
      } catch {
        return [];
      }
    },
    comment: async (number, body) => (await request('POST', `/issues/${number}/comments`, { body })).data,
    closePullRequest: async (number) => (await request('PATCH', `/pulls/${number}`, { state: 'closed' })).data,
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY ?? 'RayTrace-Inc/RayTrace';
  const dryRun = process.env.DRY_RUN === 'true';
  if (!token) throw new Error('GITHUB_TOKEN is required.');
  const config = JSON.parse(readFileSync(new URL('../stale-prs.json', import.meta.url), 'utf8'));
  const people = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const gh = github(token, repo);
  const closed = await closeStalePullRequests({ gh, config, people, dryRun });
  if (!closed.length) {
    console.log(dryRun ? 'Dry run: no stale pull requests to close.' : 'No stale pull requests to close.');
    return;
  }
  console.log(`${dryRun ? 'Dry run would close' : 'Closed'}: ${closed.map((item) => `#${item.number} (@${item.login})`).join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
