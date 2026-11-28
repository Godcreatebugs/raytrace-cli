// `raytrace sandbox masters | publish | create --master`: manage org Master Sandboxes.
// Master Sandboxes hold reusable dependencies in /opt/env (no personal credentials or
// project code) so employees can create sandboxes with pre-installed packages in <1s.
import { call } from './api.mjs';
import { confirm, interactive } from './prompt.mjs';

const say = (line = '') => console.log(line);
const JSON_HEADERS = { 'content-type': 'application/json' };
const MASTER_ID = /^mst-[a-f0-9]{32}$/;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
    say('No master sandboxes yet. Admins can create one: raytrace sandbox create --master --name <name>');
    return;
  }
  for (const m of masters) {
    const snap = m.latest_snapshot || null;
    const ver = m.active_version ? `v${m.active_version}` : 'draft';
    const status = snap?.status || (m.active_version ? 'ready' : 'draft');
    const size = formatBytes(snap?.size_bytes);
    const deps = depSummary(snap?.dependencies);
    say(`${m.id}  ${m.name.padEnd(20)}  ${ver.padEnd(6)}  ${status.padEnd(10)}  ${size.padEnd(9)}${deps}`);
    if (m.setup_sandbox_id) say(`  setup sandbox: ${m.setup_sandbox_id}  (edit: raytrace connect ${m.setup_sandbox_id})`);
  }
}

export async function createMaster(flags = {}) {
  if (flags.local) throw new Error('Master sandboxes require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
  const name = flags.name;
  if (!name) throw new Error('Master sandboxes require a name: raytrace sandbox create --master --name <name>');
  const body = {
    name,
    description: flags.description || '',
    ...(flags.size ? { size: flags.size } : {}),
    ...(flags['default-env-profile'] ? { default_env_profile: flags['default-env-profile'] } : {}),
  };
  say(`Creating master sandbox "${name}"...`);
  const created = await call('POST', '/v1/masters', { headers: JSON_HEADERS, body: JSON.stringify(body) });
  say(`\nMaster sandbox "${created.name}" (${created.id}) created.`);
  if (created.setup_sandbox_id) {
    say(`Setup sandbox: ${created.setup_sandbox_id} (running)`);
    say(`1. Open it and install dependencies into /opt/env (pip, npm -g, CLIs):`);
    say(`   raytrace connect ${created.setup_sandbox_id}`);
    say(`2. When ready, publish an immutable snapshot for your organization:`);
    say(`   raytrace sandbox publish ${created.name}`);
  }
}

async function resolveMasterId(ref) {
  if (MASTER_ID.test(ref)) return ref;
  const res = await call('GET', '/v1/masters');
  const match = (res.masters || []).find((m) => m.name.toLowerCase() === ref.toLowerCase());
  if (!match) throw new Error(`Master sandbox "${ref}" was not found. List available masters: raytrace sandbox masters`);
  return match.id;
}

export async function publishMaster(ref, flags = {}) {
  if (flags.local) throw new Error('Master sandboxes apply to cloud sandboxes only; omit --local.');
  if (!ref) throw new Error('Usage: raytrace sandbox publish <master-id-or-name>');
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

export async function deleteMaster(ref, flags = {}) {
  if (flags.local) throw new Error('Master sandboxes apply to cloud sandboxes only; omit --local.');
  if (!ref) throw new Error('Usage: raytrace sandbox delete-master <master-id-or-name> [--yes]');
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
