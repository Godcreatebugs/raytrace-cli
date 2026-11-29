// `raytrace master`: manage org Master Sandboxes (/opt/env dependency snapshots).
// Master Sandboxes hold reusable dependencies in /opt/env (no personal credentials or
// project code) so employees can create sandboxes with pre-installed packages in <1s.
import { call } from './api.mjs';
import { confirm, interactive } from './prompt.mjs';

const say = (line = '') => console.log(line);
const JSON_HEADERS = { 'content-type': 'application/json' };
const MASTER_ID = /^mst-[a-f0-9]{32}$/;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const usageError = (message) => {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
};

const formatBytes = (bytes) => {
  if (bytes == null) return '—';
  const mib = bytes / (1024 * 1024);
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${mib.toFixed(mib < 10 ? 1 : 0)} MiB`;
};

function depSummary(deps) {
  if (!deps || typeof deps !== 'object') return '';
  const parts = [];
  if (Array.isArray(deps.pypi) && deps.pypi.length) parts.push(`${deps.pypi.length} PyPI`);
  if (Array.isArray(deps.npm) && deps.npm.length) parts.push(`${deps.npm.length} npm`);
  if (Array.isArray(deps.binaries) && deps.binaries.length) parts.push(`${deps.binaries.length} CLI`);
  return parts.length ? `  [${parts.join(' · ')}]` : '';
}

export async function listMasters() {
  const res = await call('GET', '/v1/masters');
  const masters = res.masters || [];
  if (!masters.length) {
    say('No master sandboxes yet. Admins can create one: raytrace master create <name>');
  } else {
    for (const m of masters) {
      const snap = m.latest_snapshot || null;
      const ver = m.active_version ? `v${m.active_version}` : 'draft';
      const status = snap?.status || (m.active_version ? 'ready' : 'draft');
      const size = formatBytes(snap?.size_bytes);
      const deps = depSummary(snap?.dependencies);
      const flags = [];
      if (m.rebuild_recommended) flags.push('WARNING: rebuild recommended (ABI drift)');
      const readyCount = Array.isArray(m.snapshots) ? m.snapshots.filter((s) => s.status === 'ready').length : 0;
      if (readyCount > 1) flags.push(`${readyCount} versions`);
      const tag = flags.length ? `  (${flags.join(' · ')})` : '';
      say(`${m.id}  ${m.name.padEnd(20)}  ${ver.padEnd(6)}  ${status.padEnd(10)}  ${size.padEnd(9)}${deps}${tag}`);
      if (m.setup_sandbox_id) say(`  setup sandbox: ${m.setup_sandbox_id}  (edit: raytrace connect ${m.setup_sandbox_id})`);
    }
  }
  if (res.storage_used_bytes != null || res.storage_bytes != null) {
    const used = formatBytes(res.storage_used_bytes ?? 0);
    const total = res.storage_bytes != null ? ` / ${formatBytes(res.storage_bytes)}` : '';
    say(`\nOrg snapshot storage: ${used}${total}`);
  }
}

async function resolveMasterId(ref) {
  if (MASTER_ID.test(ref)) return ref;
  const res = await call('GET', '/v1/masters');
  const match = (res.masters || []).find((m) => m.name.toLowerCase() === ref.toLowerCase());
  if (!match) throw new Error(`Master sandbox "${ref}" was not found. List available masters: raytrace master list`);
  return match.id;
}

export async function inspectMaster(ref) {
  if (!ref) throw usageError('Usage: raytrace master inspect <id-or-name>');
  const id = await resolveMasterId(ref);
  const m = await call('GET', `/v1/masters/${id}`);
  const activeVer = m.active_version ? `v${m.active_version}` : 'draft (no published version)';
  say(`Master: ${m.name} (${m.id})`);
  say(`Active version: ${activeVer}`);
  if (m.description) say(`Description: ${m.description}`);
  if (m.default_env_profile_name || m.default_env_profile_id) {
    say(`Default env profile: ${m.default_env_profile_name || m.default_env_profile_id}`);
  }
  if (m.rebuild_recommended) {
    say('Warning: rebuild recommended — host image changed since this snapshot was published.');
  }
  if (m.setup_sandbox_id) {
    say(`Setup sandbox: ${m.setup_sandbox_id}  (edit: raytrace connect ${m.setup_sandbox_id})`);
  }
  if (m.setup_script) {
    say(`Setup script:\n  ${String(m.setup_script).split('\n').join('\n  ')}`);
  }
  const snapshots = Array.isArray(m.snapshots) ? m.snapshots : [];
  say('\nSnapshots:');
  if (!snapshots.length) {
    say('  (none yet — publish with: raytrace master publish ' + m.name + ')');
  } else {
    for (const snap of snapshots) {
      const activeMark = snap.version === m.active_version ? ' *active*' : '';
      const when = snap.created ? new Date(typeof snap.created === 'number' ? snap.created * 1000 : snap.created).toISOString().slice(0, 19).replace('T', ' ') : '';
      say(`  v${String(snap.version).padEnd(4)}  ${String(snap.status || 'unknown').padEnd(10)}  ${formatBytes(snap.size_bytes).padEnd(9)}  ${when}${depSummary(snap.dependencies)}${activeMark}`);
    }
  }
  const activeSnap = snapshots.find((s) => s.version === m.active_version) || m.latest_snapshot || null;
  const deps = activeSnap?.dependencies;
  if (deps && typeof deps === 'object') {
    const sections = [
      ['PyPI packages', deps.pypi],
      ['npm packages', deps.npm],
      ['CLI binaries', deps.binaries],
    ].filter(([, list]) => Array.isArray(list) && list.length);
    if (sections.length) {
      say('\nDependencies (active snapshot):');
      for (const [label, list] of sections) {
        const preview = list.slice(0, 20).map((item) => (typeof item === 'string' ? item : `${item.name}${item.version ? `@${item.version}` : ''}`)).join(', ');
        say(`  ${label} (${list.length}): ${preview}${list.length > 20 ? `, ... (+${list.length - 20} more)` : ''}`);
      }
    }
  }
}

export async function createMaster(nameArg, flags = {}) {
  const name = nameArg || flags.name;
  if (!name) throw usageError('Usage: raytrace master create <name> [--size small|medium|large] [--description <text>] [--default-env-profile <profile>] [--setup-script <script>]');
  const body = {
    name,
    description: flags.description || '',
    ...(flags.size ? { size: flags.size } : {}),
    ...(flags['default-env-profile'] ? { default_env_profile: flags['default-env-profile'] } : {}),
    ...(flags['setup-script'] ? { setup_script: flags['setup-script'] } : {}),
  };
  say(`Creating master sandbox "${name}"...`);
  const created = await call('POST', '/v1/masters', { headers: JSON_HEADERS, body: JSON.stringify(body) });
  say(`\nMaster sandbox "${created.name}" (${created.id}) created.`);
  if (created.setup_sandbox_id) {
    say(`Setup sandbox: ${created.setup_sandbox_id} (running)`);
    say('1. Open it and install dependencies into /opt/env (pip, npm -g, CLIs):');
    say(`   raytrace connect ${created.setup_sandbox_id}`);
    say('2. When ready, publish an immutable snapshot for your organization:');
    say(`   raytrace master publish ${created.name}`);
  }
}

export async function publishMaster(ref, flags = {}) {
  if (!ref) throw usageError('Usage: raytrace master publish <id-or-name> [--no-wait]');
  const id = await resolveMasterId(ref);
  say(`Publishing snapshot for master sandbox "${ref}" (${id})...`);
  const job = await call('POST', `/v1/masters/${id}/publish`, { headers: JSON_HEADERS, body: '{}' });
  const version = job.version;
  if (flags['no-wait']) {
    say(`Publish job queued: ${id} v${version} (status: ${job.status}).`);
    return;
  }
  const pollMs = Math.max(50, Number(process.env.RAYTRACE_PUBLISH_POLL_MS) || 1500);
  const deadline = Date.now() + 10 * 60_000;
  let current = job;
  while (['queued', 'publishing'].includes(current.status) && Date.now() < deadline) {
    await sleep(pollMs);
    current = await call('GET', `/v1/masters/${id}/versions/${version}`);
  }
  if (current.status === 'failed') {
    throw new Error(`Master publish failed: ${current.error || 'unknown error'}`);
  }
  if (current.status !== 'ready') {
    throw new Error(`Timed out waiting for ${id} v${version} to publish (last status: ${current.status}).`);
  }
  say(`\nPublished master "${ref}" v${version} (${formatBytes(current.size_bytes)})${depSummary(current.dependencies)}.`);
  say(`Create a sandbox from it: raytrace sandbox create --from-master ${ref}`);
}

export async function updateMaster(ref, flags = {}) {
  const usage = 'Usage: raytrace master update <id-or-name> [--description <text>] [--default-env-profile <profile> | --clear-default-env-profile] [--setup-script <script>]';
  if (!ref) throw usageError(usage);
  if (flags['default-env-profile'] && flags['clear-default-env-profile']) {
    throw usageError('Pick one: --default-env-profile or --clear-default-env-profile.');
  }
  const body = {};
  if (flags.description !== undefined) body.description = flags.description;
  if (flags['clear-default-env-profile']) body.default_env_profile = null;
  else if (flags['default-env-profile'] !== undefined) body.default_env_profile = flags['default-env-profile'];
  if (flags['setup-script'] !== undefined) body.setup_script = flags['setup-script'];
  if (!Object.keys(body).length) throw usageError(`Nothing to update.\n${usage}`);
  const id = await resolveMasterId(ref);
  const updated = await call('PUT', `/v1/masters/${id}`, {
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  say(`Updated master sandbox "${updated.name}" (${id}).`);
}

export async function rollbackMaster(ref, versionArg, flags = {}) {
  const rawVer = versionArg ?? flags.version;
  const ver = Number(String(rawVer || '').replace(/^v/i, ''));
  if (!ref || !Number.isInteger(ver) || ver < 1) {
    throw usageError('Usage: raytrace master rollback <id-or-name> <version>');
  }
  const id = await resolveMasterId(ref);
  const updated = await call('PUT', `/v1/masters/${id}`, {
    headers: JSON_HEADERS,
    body: JSON.stringify({ active_version: ver }),
  });
  say(`Activated v${updated.active_version} for master sandbox "${updated.name}" (${id}).`);
}

export async function deleteMaster(ref, flags = {}) {
  if (!ref) throw usageError('Usage: raytrace master delete <id-or-name> [--yes]');
  const id = await resolveMasterId(ref);
  if (!flags.yes) {
    if (!interactive()) throw new Error('Pass --yes to delete a master sandbox without a prompt.');
    if (!(await confirm(`Delete master sandbox "${ref}" (${id}) and its setup sandbox? Existing sandboxes created from it keep working.`, false))) {
      say('Not deleted.');
      return;
    }
  }
  await call('DELETE', `/v1/masters/${id}`);
  say(`Deleted master sandbox "${ref}" (${id}).`);
}
