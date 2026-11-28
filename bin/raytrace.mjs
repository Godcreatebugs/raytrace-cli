#!/usr/bin/env node
// The `raytrace` command. Each subcommand lives in src/commands.mjs.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closestCommand } from '../src/command-suggestion.mjs';

const HELP = `RayTrace: see what your coding agent did.

Usage: raytrace <command>

On this machine:
  raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]
                                            first-time settings: adds the Claude Code hook
                                            (--no-claude-code: don't), saves your settings, then
                                            starts RayTrace (--no-start: don't; --yes: no prompts;
                                            --openrouter-key turns on local summaries)
  raytrace start | stop | status            the local proxy and dashboard process
  raytrace open                             open the local dashboard and sign the browser in
  raytrace doctor                           what this machine has and lacks
  raytrace uninstall [--purge] [--yes]      stop RayTrace and remove the Claude Code hook; --purge
                                            also deletes the local sandbox VM and ~/.raytrace
  raytrace --version | -v                   print the installed version (a newer published one is
                                            noted on each command; RAYTRACE_NO_UPDATE_CHECK=1: don't)

Get started in the cloud (preview):
  1. raytrace auth login             sign in, or create your account, in the browser
  2. raytrace sandbox create         from a Git repository: upload it to a new sandbox
  3. raytrace connect <sandbox-id> --claude
                                     a terminal in it, with Claude Code running (or --codex)

Cloud sandboxes:
  raytrace auth login|status|logout         your RayTrace sign-in
  raytrace sandbox create [--name <name>] [--size small|medium|large] [--from-master <name>] [--env-profile <name>]
                                            upload this Git repository to a new sandbox
                                            (up to 200 MiB, 25 MiB a file, 20,000 files; default: small;
                                            or --master --name <name> for an org master sandbox)
  raytrace sandbox masters | publish <master> | delete-master <master> [--yes]
                                            list, publish, or delete org master sandboxes (/opt/env)
  raytrace sandbox branch <parent> [--name <name>] [--inherit-git none|read|write] [--inherit-env-profile]
                                            branch a child sandbox from a parent (cloud; fresh /home/node)
  raytrace sandbox env-profile [id] [<name> | --detach]
                                            view, attach, or detach a cloud sandbox's env profile
  raytrace env-profile list | create <name> | delete <id-or-name>
                                            manage encrypted org env profiles (cloud, org admins)
  raytrace sandbox create --connect [--repo owner/name]
                                            the same, then make it a clone of the repository's
                                            GitHub origin (or --repo) that its agent can fetch
                                            and push to raytrace/<id>/... branches; an org admin
                                            connects GitHub on the account page first
  raytrace sandbox repos [id] [--add owner/name] [--remove owner/name] [--connect]
                                            the GitHub repositories its git may open; --connect
                                            with one --add also makes /workspace a clone of it
  raytrace connect [id] [--claude|--codex]  a terminal in it; with one sandbox the id is
                                            optional (same as: raytrace sandbox shell [id]);
                                            --claude or --codex starts that agent in it at
                                            once, without approval prompts
  raytrace --code <code>                    beta invite: redeem a code RayTrace gave you for one
                                            free 3-day sandbox (signed in first; also: raytrace code <code>)
  raytrace sandbox list
  raytrace sandbox start [id] [--size small|medium|large]
                                            start a stopped or archived sandbox (optionally resize)
  raytrace sandbox stop [id]
  raytrace sandbox keep-alive [id]          pause the 15-minute idle auto-stop for 60 minutes
  raytrace sandbox destroy [id] [--yes] [--keep-traces]
                                            delete it; traces go too unless --keep-traces (paid plans)

Use from your editor's agent (VS Code, Cursor, Claude Code, any MCP client):
  raytrace mcp                              MCP server on stdio: create, open, list, start, stop
                                            and destroy local and cloud sandboxes, and run
                                            commands in cloud ones. Add it to your editor as:
                                            npx -y @raytrace-cli/cli@latest mcp
                                            (Claude Code: claude mcp add --scope user raytrace
                                             -- npx -y @raytrace-cli/cli@latest mcp)

Local sandboxes (your project stays on this machine):
  raytrace sandbox create --local [--name <name>] [--yes]
                                            a copy of this Git repository in a gVisor sandbox
                                            in a Linux VM here; the name defaults to the folder's.
                                            Offers to download Lima if missing (--yes: no prompt)
  raytrace connect <name> [--claude|--codex]
                                            a terminal in it, optionally with that agent running
  raytrace sandbox list --local
  raytrace sandbox start|stop <name>
  raytrace sandbox destroy <name> [--delete-logs | --keep-logs]
                                            asks whether to delete its captured logs too;
                                            kept logs move to ~/.raytrace/archive
  raytrace sandbox files <name>             show the files the agent may not change (Restrict)
                                            and the files whose every read is recorded (Report)
  raytrace sandbox files <name> --restrict <path> | --report <path> | --clear <path>
                                            change them; paths are from the project's root,
                                            and each option can be repeated
  Recorded commands, files and connections: raytrace open, then Sandbox evidence.
  macOS and Linux; Windows is experimental. raytrace doctor shows what is missing.

Upload local evidences to RayTrace cloud (needs sign-in):
  raytrace upload logs [--sandbox <name>] [--dry-run] [--yes]
                                            gzip and upload a local sandbox's evidences;
                                            they appear at https://app.raytracer.si
  raytrace upload status                    your plan's evidences storage

Export recorded traces:
  raytrace export <trace-id>                view trace details in terminal as Markdown
  raytrace export <trace-id> --format json  export trace structured as JSON
  raytrace export <trace-id> --output <file>
                                            save export to file with owner-only permissions

Share recorded traces (time-limited cloud link):
  raytrace share <trace-id> [--fork]        create a share link for peers
  raytrace share --list                     list your active share links
  raytrace share --revoke <share-id>        revoke an active share link

Report a run on a pull request (commands and exit codes, files changed, cost):
  raytrace report <trace-id>                print the comment (Markdown); secrets are hidden
  raytrace report <trace-id> --pr <number>  post it with the GitHub CLI (gh), signed in as you;
                                            run again to update the same comment
      --sandbox <rtp-id>                    a cloud sandbox's run (needs sign-in)
      --link                                add a share link (cloud runs; uses one of your
                                            plan's share links, which expire)
      --dry-run                             print what would be posted, post nothing

AI features in the dashboard (summaries, recaps, Chain of thought), on your own key:
  raytrace key                              which keys are set
  raytrace key openrouter                   add your OpenRouter key (asked for, not echoed)
  raytrace key typesafe                     optional: Jev ranking and command severity
  raytrace key <name> --remove

Your sign-in stays on this machine; raytrace auth logout removes it.`;

const SANDBOX_HELP = [
  'Usage: raytrace sandbox <command>',
  ...HELP.split('\n').filter((line) => line.startsWith('  raytrace sandbox ')),
  '  raytrace sandbox shell [id]',
].join('\n');

function unknownCommand(input, names, scope = '') {
  const suggestion = closestCommand(input, names);
  const prefix = scope ? `${scope} ` : '';
  return `Unknown ${prefix}command: ${input}.`
    + (suggestion ? ` Did you mean: raytrace ${prefix}${suggestion}?` : '')
    + '\nRun raytrace help for all commands.';
}

// The recorder stores everything in node:sqlite and searches it with SQLite's FTS5,
// which Node.js builds in from 22.16 (22.13-22.15 and 23.x ship node:sqlite without it,
// and every evidence database then fails with "no such module: fts5").
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 16) || major === 23) {
  console.error(`RayTrace needs Node.js 22.16 or newer (or 24+); this is ${process.version}.`);
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);

// The hook runs on every Claude Code tool call: dispatch it before anything else.
if (command === 'hook') {
  const { hook } = await import('../src/commands.mjs');
  await hook(rest[0]);
  process.exit(0);
}

if (command === '--version' || command === '-v') {
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
// `raytrace mcp`: stdout belongs to the MCP protocol, so nothing else may run first.
if (command === 'mcp') {
  if (rest.length) { console.error('Usage: raytrace mcp'); process.exit(2); }
  const { serve } = await import('../src/mcp.mjs');
  await serve();
  process.exit(0);
}

// A newer published version: one line on stderr, from what the registry last said (src/update-check.mjs).
{
  const { checkForUpdate } = await import('../src/update-check.mjs');
  checkForUpdate(command);
}

if (!command || command === 'help' || command === '--help' || command === '-h') { console.log(HELP); process.exit(0); }

// `raytrace --code <code>` (also `raytrace code <code>`): redeem a beta code.
if (command === '--code' || command.startsWith('--code=') || command === 'code') {
  const beta = await import('../src/beta.mjs');
  const code = command.startsWith('--code=') ? command.slice('--code='.length) : rest[0];
  const extra = command.startsWith('--code=') ? rest.length : rest.length - 1;
  if (!code || extra !== 0) { console.error('Usage: raytrace --code <code>'); process.exit(2); }
  try { await beta.redeemBetaCode(code); process.exit(0); }
  catch (error) { console.error(`raytrace --code: ${error.message}`); process.exit(1); }
}

const commands = await import('../src/commands.mjs');

// `codex` passes everything after it straight to Codex.
if (command === 'codex') { await commands.codex(rest); process.exit(); }

if (command === 'auth') {
  const auth = await import('../src/auth.mjs');
  const sub = rest[0];
  const action = { login: auth.loginCommand, status: auth.status, logout: auth.logout }[sub];
  if (!action || rest.length !== 1) { console.error(`Usage: raytrace auth login | status | logout`); process.exit(2); }
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace auth ${sub}: ${error.message}`); process.exit(1); }
}

// `raytrace connect <id>`: the sandbox's terminal, by the id the dashboard shows.
if (command === 'connect') {
  const agents = ['claude', 'codex'].filter((agent) => rest.includes(`--${agent}`));
  const flags = { local: rest.includes('--local'), agent: agents[0] };
  const args = rest.filter((arg) => !['--local', '--claude', '--codex'].includes(arg));
  if (args.length > 1 || args[0]?.startsWith('-') || agents.length > 1) { console.error('Usage: raytrace connect [sandbox-id or local name] [--local] [--claude | --codex]'); process.exit(2); }
  const sandbox = await import('../src/sandbox.mjs');
  try { await sandbox.shell(args[0], flags); process.exit(0); }
  catch (error) { console.error(`raytrace connect: ${error.message}`); process.exit(1); }
}

// `raytrace key [openrouter|typesafe] [--remove]`: the keys the dashboard's AI features use.
if (command === 'key') {
  const args = rest.filter((arg) => arg !== '--remove');
  if (rest.includes('--remove') && !args.length) { console.error('Usage: raytrace key <openrouter|typesafe> --remove'); process.exit(2); }
  if (args.length > 1 || args[0]?.startsWith('-')) { console.error('Usage: raytrace key [openrouter|typesafe] [--remove]'); process.exit(2); }
  const { keyCommand } = await import('../src/commands.mjs');
  try { await keyCommand(args[0], { remove: rest.includes('--remove') }); process.exit(0); }
  catch (error) { console.error(`raytrace key: ${error.message}`); process.exit(1); }
}

if (command === 'sandbox') {
  const sandbox = await import('../src/sandbox.mjs');
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      name: { type: 'string' },
      size: { type: 'string' },
      local: { type: 'boolean' },
      'delete-logs': { type: 'boolean' },
      'keep-logs': { type: 'boolean' },
      'keep-traces': { type: 'boolean' },
      restrict: { type: 'string', multiple: true },
      report: { type: 'string', multiple: true },
      clear: { type: 'string', multiple: true },
      connect: { type: 'boolean' },
      repo: { type: 'string' },
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      'env-profile': { type: 'string' },
      detach: { type: 'boolean' },
      master: { type: 'boolean' },
      'from-master': { type: 'string' },
      'default-env-profile': { type: 'string' },
      description: { type: 'string' },
      empty: { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      'inherit-workspace': { type: 'boolean' },
      'no-inherit-workspace': { type: 'boolean' },
      'inherit-git': { type: 'string' },
      'inherit-env-profile': { type: 'boolean' },
      'parent-turn': { type: 'string' },
    } });
  } catch (error) { console.error(`${error.message}\n\nRun \`raytrace help\` for usage.`); process.exit(2); }
  const [sub, id, extraArg] = parsed.positionals;
  if (sub === 'destroy' && parsed.values['delete-logs'] && parsed.values['keep-logs']) {
    console.error('raytrace sandbox destroy: Pick one: --delete-logs or --keep-logs.'); process.exit(2);
  }
  const actions = {
    create: () => sandbox.create(parsed.values),
    branch: () => sandbox.branch(id, parsed.values),
    list: () => sandbox.list(parsed.values),
    shell: () => sandbox.shell(id, parsed.values),
    start: () => sandbox.start(id, parsed.values),
    stop: () => sandbox.stop(id, parsed.values),
    'keep-alive': () => sandbox.keepAlive(id, parsed.values),
    destroy: () => sandbox.destroy(id, parsed.values),
    files: () => sandbox.files(id, parsed.values),
    repos: () => sandbox.repos(id, parsed.values),
    'env-profile': () => sandbox.envProfile(id, extraArg, parsed.values),
    masters: async () => (await import('../src/master.mjs')).listMasters(),
    publish: async () => (await import('../src/master.mjs')).publishMaster(id, parsed.values),
    'delete-master': async () => (await import('../src/master.mjs')).deleteMaster(id, parsed.values),
  };
  const action = actions[sub];
  if (!sub) { console.error(SANDBOX_HELP); process.exit(2); }
  if (!action) { console.error(unknownCommand(sub, Object.keys(actions), 'sandbox')); process.exit(2); }
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace sandbox ${sub}: ${error.message}`); process.exit(1); }
}

if (command === 'env-profile') {
  const usage = 'Usage: raytrace env-profile list | create <name> [--from-file <path>] [--var KEY=VALUE ...] [--description <text>] [--admin-only] | delete <id-or-name> [--yes]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      description: { type: 'string' },
      'admin-only': { type: 'boolean' },
      'from-file': { type: 'string' },
      var: { type: 'string', multiple: true },
      local: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  if (parsed.values.local) {
    console.error('raytrace env-profile: Env profiles require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
    process.exit(2);
  }
  const [sub, target, ...extra] = parsed.positionals;
  if (!sub || extra.length) { console.error(usage); process.exit(2); }
  const envMod = await import('../src/env-profile.mjs');
  const actions = {
    list: () => envMod.listEnvProfiles(),
    create: () => envMod.createEnvProfile(target, parsed.values),
    delete: () => envMod.deleteEnvProfile(target, parsed.values),
  };
  const action = actions[sub];
  if (!action) { console.error(unknownCommand(sub, Object.keys(actions), 'env-profile')); process.exit(2); }
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace env-profile ${sub}: ${error.message}`); process.exit(1); }
}

if (command === 'upload') {
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      sandbox: { type: 'string' },
      'dry-run': { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\nUsage: raytrace upload logs [--sandbox <name>] [--dry-run] [--yes] | raytrace upload status`); process.exit(2); }
  const [sub, ...extra] = parsed.positionals;
  if (extra.length || (sub !== 'logs' && sub !== 'status')) {
    console.error('Usage: raytrace upload logs [--sandbox <name>] [--dry-run] [--yes] | raytrace upload status');
    process.exit(2);
  }
  const upload = await import('../src/upload.mjs');
  try {
    if (sub === 'status') await upload.uploadStatus();
    else await upload.uploadLogs({ sandbox: parsed.values.sandbox, yes: parsed.values.yes, dryRun: parsed.values['dry-run'] });
    process.exit(0);
  } catch (error) { console.error(`raytrace upload ${sub}: ${error.message}`); process.exit(1); }
}

if (command === 'export') {
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      format: { type: 'string' },
      output: { type: 'string' },
    } });
  } catch (error) {
    console.error(`${error.message}\n\nUsage: raytrace export <trace-id> [--format json|markdown] [--output <file>]`);
    process.exit(2);
  }
  const [traceId, ...extra] = parsed.positionals;
  if (!traceId || extra.length > 0) {
    console.error('Usage: raytrace export <trace-id> [--format json|markdown] [--output <file>]');
    process.exit(2);
  }
  const format = parsed.values.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') {
    console.error(`Invalid format: ${format}. Expected 'markdown' or 'json'.`);
    process.exit(2);
  }
  const { exportCommand } = await import('../src/export.mjs');
  try {
    await exportCommand(traceId, { format, output: parsed.values.output });
    process.exit(0);
  } catch (error) {
    console.error(`raytrace export: ${error.message}`);
    process.exit(1);
  }
}

if (command === 'share') {
  const usage = 'Usage: raytrace share <trace-id> [--sandbox <id>] [--fork] | raytrace share --list | raytrace share --revoke <id>';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      list: { type: 'boolean', short: 'l' },
      revoke: { type: 'string' },
      sandbox: { type: 'string' },
      fork: { type: 'boolean' },
    } });
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    process.exit(2);
  }
  const [sub, ...extra] = parsed.positionals;
  const listing = parsed.values.list || sub === 'list';
  const revoking = parsed.values.revoke !== undefined || sub === 'revoke';
  const shareId = parsed.values.revoke ?? extra[0];
  const creationFlags = parsed.values.sandbox !== undefined || parsed.values.fork !== undefined;
  if ((listing && (revoking || creationFlags || parsed.positionals.length !== (sub === 'list' ? 1 : 0)))
      || (revoking && (creationFlags || !shareId || (parsed.values.revoke !== undefined
        ? parsed.positionals.length !== 0 : extra.length !== 1)))
      || (!listing && !revoking && (!sub || extra.length))) {
    console.error(usage); process.exit(2);
  }
  const share = await import('../src/share.mjs');
  try {
    if (listing) {
      await share.listShares();
      process.exit(0);
    }
    if (revoking) {
      await share.revokeShare(shareId);
      process.exit(0);
    }
    await share.sharePrompt(sub, { sandboxId: parsed.values.sandbox, allowFork: parsed.values.fork });
    process.exit(0);
  } catch (error) {
    console.error(`raytrace share: ${error.message}`);
    process.exit(1);
  }
}

if (command === 'report') {
  const usage = 'Usage: raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      pr: { type: 'string' },
      sandbox: { type: 'string' },
      link: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  const [traceId, ...extra] = parsed.positionals;
  if (!traceId || extra.length) { console.error(usage); process.exit(2); }
  const { reportCommand } = await import('../src/report.mjs');
  try {
    await reportCommand(traceId, { pr: parsed.values.pr ?? null, sandbox: parsed.values.sandbox ?? null,
      link: Boolean(parsed.values.link), dryRun: Boolean(parsed.values['dry-run']) });
    process.exit(0);
  } catch (error) { console.error(`raytrace report: ${error.message}`); process.exit(1); }
}

const commandOptions = {
  setup: {
    yes: { type: 'boolean', short: 'y' },
    'no-claude-code': { type: 'boolean' },
    'no-start': { type: 'boolean' },
    'openrouter-key': { type: 'string' },
  },
  uninstall: { purge: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } },
};
const commandUsage = {
  setup: 'Usage: raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]',
  uninstall: 'Usage: raytrace uninstall [--purge] [--yes]',
};
let flags;
try {
  ({ values: flags } = parseArgs({ args: rest, strict: true, options: commandOptions[command] ?? {} }));
} catch (error) { console.error(`${error.message}\n\n${commandUsage[command] ?? `Usage: raytrace ${command}`}`); process.exit(2); }

const actions = {
  setup: () => commands.setup(flags),
  start: () => commands.startCommand(),
  stop: () => commands.stopCommand(),
  status: () => commands.statusCommand(),
  open: () => commands.openCommand(),
  doctor: () => commands.doctor(),
  uninstall: () => commands.uninstall(flags),
};
const run = actions[command];

if (!run) {
  const names = [...Object.keys(actions), 'auth', 'code', 'codex', 'connect', 'env-profile', 'export', 'help', 'hook', 'key', 'mcp', 'report', 'sandbox', 'share', 'upload'];
  console.error(unknownCommand(command, names)); process.exit(2);
}
try { await run(); }
catch (error) { console.error(`raytrace ${command}: ${error.message}`); process.exitCode = 1; }
