import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { eligible, pointsFromLabels } from './leaderboard.mjs';

// The "Points" check on every pull request (rules: CONTRIBUTING.md, Internship
// challenge). A PR from anyone in leaderboard.json's `excluded` list, or a bot,
// passes at once. Everyone else's PR needs:
//   1. a points claim in its description ("**Points claimed:** 5"), from the author;
//   2. a points:N label, from a maintainer confirming the final points.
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

function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const config = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const { ok, message } = checkPullRequest(event.pull_request, config);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Points\n\n${message}\n`);
  if (ok) { console.log(message); return; }
  console.log(`::error title=Points::${message.replace(/\n/g, ' ')}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
