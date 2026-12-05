import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { github } from './claims.mjs';
import { eligible, pointsFromLabels } from './leaderboard.mjs';

// The "Points" check on every pull request (rules: CONTRIBUTING.md, Internship
// challenge). A PR from anyone in leaderboard.json's `excluded` list, or a bot,
// passes at once. Everyone else's PR needs:
//   1. a points claim in its description ("**Points claimed:** 5"), from the author;
//   2. a points:N label, from a maintainer confirming the final points;
//   3. for PRs opened from claims.json `from`: its author assigned to every
//      issue it links (`Closes #N`, `Part of #N`), which is how /claim works.
//
// The workflow runs this with the base branch checked out and reads only the
// event payload, so a PR cannot change the check it is judged by.

/** The points claimed in a PR description, or null. HTML comments (the template's hints) are ignored. */
export function claimedPoints(body) {
  const text = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const match = /points(?:\s+claimed)?\s*\**\s*:\s*\**\s*(\d+)/i.exec(text);
  return match ? Number(match[1]) : null;
}

/** { ok, message } for one pull request ({ user, body, labels } from the event payload). */
export function checkPullRequest(pr, config) {
  const author = { login: pr.user?.login, __typename: pr.user?.type === 'Bot' ? 'Bot' : 'User' };
  if (!eligible(author, config)) {
    return { ok: true, message: `No points needed: @${author.login ?? 'unknown'} is a maintainer or a bot.` };
  }
  const claimed = claimedPoints(pr.body);
  if (claimed === null) {
    return { ok: false, message: 'This PR does not claim any points. Edit the PR description and fill in the **Points** section of the template, for example `**Points claimed:** 3` and `**Why:** Closes #172`. PRs without a points claim are closed without review. See CONTRIBUTING.md, "Internship challenge".' };
  }
  const confirmed = pointsFromLabels((pr.labels ?? []).map((label) => label.name));
  if (confirmed === null) {
    return { ok: false, message: `Claims ${claimed} point(s). Waiting for a maintainer to confirm the points with a \`points:N\` label before merging.` };
  }
  return { ok: true, message: `Claims ${claimed} point(s); a maintainer confirmed ${confirmed}.` };
}

/** Issue numbers a PR description links with a closing keyword or "Part of". */
export function linkedIssues(body) {
  const text = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part\s+of)\s*:?\s+(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/|#)(\d+)\b/gi;
  return [...new Set([...text.matchAll(pattern)].map((match) => Number(match[1])))];
}

/** { ok, message } for the claim rule. `issues` are the linked issues as the API returns them (missing ones left out). */
export function checkClaim(pr, issues, config, claims) {
  const author = { login: pr.user?.login, __typename: pr.user?.type === 'Bot' ? 'Bot' : 'User' };
  if (!eligible(author, config) || Date.parse(pr.created_at) < Date.parse(claims.from)) return { ok: true, message: '' };
  const login = author.login.toLowerCase();
  const unclaimed = issues.filter((issue) => !issue.pull_request)
    .filter((issue) => !(issue.assignees ?? []).some((user) => user.login.toLowerCase() === login))
    .map((issue) => issue.number);
  if (!unclaimed.length) return { ok: true, message: '' };
  const list = unclaimed.map((number) => `#${number}`).join(', ');
  return { ok: false, message: `@${author.login} isn't assigned to ${list}. Comment \`/claim\` on ${unclaimed.length === 1 ? 'the issue' : 'each issue'} first (CONTRIBUTING.md, "Claiming work"), then edit this description or push to run this check again. A pull request on an issue you haven't claimed scores 0.` };
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const config = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const claims = JSON.parse(readFileSync(new URL('../claims.json', import.meta.url), 'utf8'));
  const pr = event.pull_request;
  const results = [checkPullRequest(pr, config)];
  const numbers = linkedIssues(pr.body).slice(0, 10);
  if (numbers.length) {
    const gh = github(process.env.GITHUB_TOKEN, process.env.GITHUB_REPOSITORY);
    const issues = (await Promise.all(numbers.map((number) => gh.issue(number).catch((error) => {
      if (/: 404 /.test(error.message)) return null;
      throw error;
    })))).filter(Boolean);
    results.push(checkClaim(pr, issues, config, claims));
  }
  const ok = results.every((result) => result.ok);
  const message = results.map((result) => result.message).filter(Boolean).join('\n\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Points\n\n${message}\n`);
  if (ok) { console.log(message); return; }
  console.log(`::error title=Points::${message.replace(/\n/g, ' ')}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.log(`::error title=Points::${error.message}`); process.exit(1); });
}
