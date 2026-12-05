import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isContributor } from './stale-prs.mjs';

// CI check + bot comment requiring future contributor PRs to include:
//   1. An explanation of what changed and how it was solved;
//   2. Distinct Before and After PNG screenshots (attached under Before / After).
//
// Maintainers (.github/leaderboard.json `excluded`), bots, existing PRs opened
// before `.github/stale-prs.json` `from`, and PRs labelled `evidence:skip` pass
// automatically. Runs from the default branch via `pull_request_target` and
// never checks out or executes PR code.

export const BOT_MARKER = '<!-- raytrace-pr-evidence-bot -->';
const SKIP_LABEL = 'evidence:skip';
const DISALLOWED_IMAGE_EXT = /\.(?:jpe?g|gif|webp|svg|bmp|ico|avif|mp4|mov|webm)(?:$|[?#])/i;
const PNG_EXT = /\.png(?:$|[?#])/i;
const GITHUB_ATTACHMENT_HOST = /^https:\/\/(?:github\.com\/user-attachments\/assets\/|(?:private-)?user-images\.githubusercontent\.com\/)/i;

/** Strips HTML comments so untouched template hints never count as real content. */
export function stripComments(body) {
  return String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
}

/** Extracts all image URLs from Markdown (`![alt](url)`) and HTML (`<img src="url">`). */
export function extractImageUrls(text) {
  const urls = [];
  for (const match of String(text ?? '').matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g)) {
    urls.push(match[1]);
  }
  for (const match of String(text ?? '').matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    urls.push(match[1]);
  }
  return urls;
}

/**
 * Whether an image URL is accepted as a PNG screenshot.
 * Accepts explicit `.png` URLs as well as GitHub's drag-and-drop PNG upload
 * URLs (`https://github.com/user-attachments/assets/<uuid>`), while rejecting
 * non-PNG extensions (`.jpg`, `.gif`, `.svg`, `.webp`, etc.).
 */
export function isAcceptedPngUrl(url) {
  if (!/^https?:\/\//i.test(String(url ?? '').trim())) return false;
  if (DISALLOWED_IMAGE_EXT.test(url)) return false;
  return PNG_EXT.test(url) || GITHUB_ATTACHMENT_HOST.test(url);
}

/** Extracts text under Before and After headings/labels and classifies their image URLs. */
export function extractBeforeAfter(body) {
  const clean = stripComments(body);
  const lines = clean.split(/\r?\n/);
  const beforeLines = [];
  const afterLines = [];
  let section = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:#{1,6}\s+|\*{0,2})before(?:\b[^:]*:|\*{2}:?|:?\*{2}|\s*$)/i.test(trimmed) && !/^[-*]\s/.test(trimmed)) {
      section = 'before';
      const remainder = trimmed.replace(/^(?:#{1,6}\s+|\*{0,2})before(?:\b[^:]*:|\*{2}:?|:?\*{2})?/i, '').trim();
      if (remainder) beforeLines.push(remainder);
      continue;
    }
    if (/^(?:#{1,6}\s+|\*{0,2})after(?:\b[^:]*:|\*{2}:?|:?\*{2}|\s*$)/i.test(trimmed) && !/^[-*]\s/.test(trimmed)) {
      section = 'after';
      const remainder = trimmed.replace(/^(?:#{1,6}\s+|\*{0,2})after(?:\b[^:]*:|\*{2}:?|:?\*{2})?/i, '').trim();
      if (remainder) afterLines.push(remainder);
      continue;
    }
    if (/^#{1,2}\s+/.test(trimmed) || /^-{3,}$/.test(trimmed)) {
      section = null;
      continue;
    }
    if (section === 'before') beforeLines.push(line);
    else if (section === 'after') afterLines.push(line);
  }

  const rawBefore = extractImageUrls(beforeLines.join('\n'));
  const rawAfter = extractImageUrls(afterLines.join('\n'));
  return {
    beforeImages: rawBefore.filter(isAcceptedPngUrl),
    afterImages: rawAfter.filter(isAcceptedPngUrl),
    rejectedImages: [...rawBefore, ...rawAfter].filter((url) => !isAcceptedPngUrl(url)),
  };
}

/**
 * Whether the PR description contains a real explanation of what changed and
 * how it was solved (outside the Points section, issue links, and image embeds).
 */
export function hasChangeExplanation(body) {
  let text = stripComments(body);
  // Drop the Points section, the template footer after `---`, image embeds/URLs, and issue links.
  text = text.replace(/(?:^|\r?\n)##\s+Points\b[\s\S]*?(?=\r?\n##\s+|\r?\n---\s*(?:\r?\n|$)|$)/gi, '');
  text = text.replace(/(?:^|\r?\n)---\s*(?:\r?\n[\s\S]*|$)/, '');
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  text = text.replace(/<img\b[^>]*>/gi, ' ');
  text = text.replace(/https?:\/\/\S+/g, ' ');
  text = text.replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part\s+of)\s*:?\s+#\d*\b/gi, ' ');
  // Drop markdown headings and Before/After labels so bare template headings don't count.
  text = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#{1,6}\s+/.test(line))
    .filter((line) => !/^\s*\*{0,2}(?:before|after)\*{0,2}\s*:?\s*$/i.test(line))
    .join(' ');
  const normalized = text.replace(/[`*_>#~|[\]()-]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = normalized ? normalized.split(' ').filter((word) => word.length >= 2) : [];
  return normalized.length >= 40 && words.length >= 6;
}

/** Evaluates one pull request for explanation + before/after PNG screenshots. */
export function checkPullRequestEvidence(pr, { people, config }) {
  if (!isContributor(pr.user, people)) {
    return { ok: true, skipped: true, missing: [], message: `No evidence check needed: @${pr.user?.login ?? 'unknown'} is a maintainer or a bot.` };
  }
  const labels = (pr.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name).toLowerCase());
  if (labels.includes(SKIP_LABEL)) {
    return { ok: true, skipped: true, missing: [], message: `Evidence check skipped via \`${SKIP_LABEL}\` label.` };
  }
  const createdMs = Date.parse(pr.created_at);
  if (!Number.isNaN(createdMs) && createdMs < Date.parse(config.from)) {
    return { ok: true, skipped: true, missing: [], message: 'Existing PR opened before the evidence check cutoff; skipped.' };
  }

  const missing = [];
  if (!hasChangeExplanation(pr.body)) {
    missing.push('An explanation in the PR description of **what was changed and how you solved it**');
  }

  const { beforeImages, afterImages, rejectedImages } = extractBeforeAfter(pr.body);
  if (rejectedImages.length) {
    missing.push('PNG image attachments (`.png` files) — non-PNG image links were found instead');
  }
  if (!beforeImages.length) {
    missing.push('A **Before** `.png` screenshot under `**Before:**` showing the behavior before your change');
  }
  if (!afterImages.length) {
    missing.push('An **After** `.png` screenshot under `**After:**` showing the fixed/new behavior after running the sandbox locally');
  }
  if (beforeImages.length && afterImages.length && new Set([...beforeImages, ...afterImages]).size < 2) {
    missing.push('Two **distinct** screenshots for **Before** and **After** (the same image URL was used for both)');
  }

  if (missing.length) {
    return {
      ok: false,
      skipped: false,
      missing,
      message: `Missing required PR evidence: ${missing.join('; ')}.`,
    };
  }
  return {
    ok: true,
    skipped: false,
    missing: [],
    message: `PR includes change explanation and before/after PNG screenshots (${beforeImages.length} before, ${afterImages.length} after).`,
  };
}

/** Formats the sticky bot comment posted on a PR when evidence is missing or later satisfied. */
export function buildEvidenceBotComment({ login, ok, missing, discordUrl }) {
  if (ok) {
    return `${BOT_MARKER}\nThanks @${login} — your PR explanation and **Before** / **After** PNG screenshots are attached. The **PR Evidence** check has passed.`;
  }
  const bullets = missing.map((item) => `- ${item}`).join('\n');
  return [
    BOT_MARKER,
    `Hi @${login} — before this PR can be reviewed or merged, please update the **PR description** to include:`,
    '',
    bullets,
    '',
    '**What to do:**',
    '1. Explain clearly in **What changed and why** what was changed and **how you solved it**.',
    '2. Run the sandbox locally (`raytrace sandbox create --local` / `raytrace connect` / `raytrace open`), capture **Before** and **After** `.png` screenshots showing the real behavior, and attach both images under `**Before:**` and `**After:**` in the PR description (dragging & dropping `.png` files into the PR editor works).',
    '',
    `Editing the PR description will automatically re-run this check. Remember PRs have a 24-hour merge window; if you need help or want a review, reach out on Discord: ${discordUrl}`,
  ].join('\n');
}

/** Creates or updates the single sticky bot comment on the PR when needed. */
export async function syncEvidenceComment({ gh, pr, result, config }) {
  if (result.skipped) return { action: 'none' };
  const comments = await gh.issueComments(pr.number);
  const existing = comments.find((comment) => String(comment.body ?? '').includes(BOT_MARKER));
  if (result.ok && !existing) return { action: 'none' };
  const body = buildEvidenceBotComment({
    login: pr.user?.login ?? 'contributor',
    ok: result.ok,
    missing: result.missing,
    discordUrl: config.discordUrl,
  });
  if (existing) {
    if (existing.body === body) return { action: 'unchanged', id: existing.id };
    await gh.updateComment(existing.id, body);
    return { action: 'updated', id: existing.id };
  }
  await gh.createComment(pr.number, body);
  return { action: 'created' };
}

/** Minimal GitHub REST client for PR evidence comments. */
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
        'user-agent': 'raytrace-pr-evidence',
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
    issueComments: (number) => all(`/issues/${number}/comments?per_page=100`),
    createComment: async (number, body) => (await request('POST', `/issues/${number}/comments`, { body })).data,
    updateComment: async (commentId, body) => (await request('PATCH', `/issues/comments/${commentId}`, { body })).data,
  };
}

async function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const people = JSON.parse(readFileSync(new URL('../leaderboard.json', import.meta.url), 'utf8'));
  const config = JSON.parse(readFileSync(new URL('../stale-prs.json', import.meta.url), 'utf8'));
  const pr = event.pull_request;
  const result = checkPullRequestEvidence(pr, { people, config });

  if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY) {
    const gh = github(process.env.GITHUB_TOKEN, process.env.GITHUB_REPOSITORY);
    await syncEvidenceComment({ gh, pr, result, config });
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### PR Evidence\n\n${result.message}\n`);
  }
  if (result.ok) {
    console.log(result.message);
    return;
  }
  console.log(`::error title=PR Evidence::${result.message.replace(/\n/g, ' ')}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.log(`::error title=PR Evidence::${error.message}`); process.exit(1); });
}
