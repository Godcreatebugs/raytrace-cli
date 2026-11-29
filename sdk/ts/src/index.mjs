// @raytrace-cli/sdk — Typed high-level SDK over RayTrace's frozen /v1 API.
import { randomBytes } from 'node:crypto';
import { RayTraceClient, RayTraceError, buildTarGz, buildMultipartSandboxBody, archiveFromDirectory, archiveFromRepo, repoName, githubRepo, workBranch, connectScript } from './client.mjs';

export { RayTraceClient, RayTraceError, buildTarGz, archiveFromDirectory, archiveFromRepo, githubRepo, workBranch, connectScript };

const TERMINAL_STATES = new Set(['completed', 'cancelled', 'timed_out', 'interrupted']);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeRequestId() {
  return `req_${randomBytes(12).toString('hex')}`;
}

/** The GitHub repositories a sandbox's git may open (through its relay, with the org's GitHub App). */
class SandboxRepos {
  constructor(client, id) {
    this._client = client;
    this._path = `/v1/sandboxes/${encodeURIComponent(id)}/repos`;
  }

  async list() {
    const { data } = await this._client.request('GET', this._path);
    return data?.repos || [];
  }

  /** Replaces the whole list; [] takes them all off. Each must be one the org's GitHub App is installed on. */
  async set(repos) {
    if (!Array.isArray(repos)) throw new Error('repos.set takes a list of GitHub repositories (owner/name)');
    const names = repos.map((repo) => {
      const name = githubRepo(repo);
      if (!name) throw new Error(`Not a GitHub repository: ${repo} (use owner/name)`);
      return name;
    });
    const { data } = await this._client.request('PUT', this._path, { body: { repos: names } });
    return data?.repos || [];
  }
}

class SandboxEnvProfile {
  constructor(client, sandbox) {
    this._client = client;
    this._sandbox = sandbox;
    this._path = `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/env-profile`;
  }

  async get() {
    const { data } = await this._client.request('GET', this._path);
    return data?.env_profile || null;
  }

  /** Attaches an env profile by ID or name, or detaches when passed null. */
  async set(envProfile) {
    const { data } = await this._client.request('PUT', this._path, { body: { env_profile: envProfile ?? null } });
    const prof = data?.env_profile || null;
    this._sandbox.info = {
      ...this._sandbox.info,
      env_profile_id: prof?.id ?? null,
      env_profile_name: prof?.name ?? null,
    };
    return prof;
  }
}

export class Sandbox {
  constructor(client, info) {
    this._client = client;
    this.id = info.id;
    this.info = info;
    this.repos = new SandboxRepos(client, info.id);
    this.envProfile = new SandboxEnvProfile(client, this);
  }

  get status() { return this.info.status; }
  get size() { return this.info.size || 'small'; }
  get name() { return this.info.name; }

  async exec(command, { timeoutSeconds = 120, pollIntervalMs = 250, requestId = makeRequestId() } = {}) {
    const { data: created } = await this._client.request(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(this.id)}/commands`,
      { body: { command, timeout_seconds: timeoutSeconds, request_id: requestId } },
    );
    let job = created;
    while (!TERMINAL_STATES.has(job.state) || job.recovery_pending) {
      await sleep(pollIntervalMs);
      const { data: latest } = await this._client.request(
        'GET',
        `/v1/sandboxes/${encodeURIComponent(this.id)}/commands/${encodeURIComponent(job.command_id)}`,
      );
      job = latest;
    }
    return {
      commandId: job.command_id,
      state: job.state,
      exitCode: job.exit_code,
      stdout: job.stdout || '',
      stderr: job.stderr || '',
      timedOut: Boolean(job.timed_out),
      outputTruncated: Boolean(job.output_truncated),
    };
  }

  /**
   * Connects this sandbox to a GitHub repository: attaches it (keeping any
   * already attached), then makes /workspace a clone of it on the branch the
   * agent may push to (workBranch). `commit` lines the files up with that
   * commit when GitHub has it, else `ref`, else the default branch.
   */
  async connectRepo(repo, { ref = undefined, commit = undefined, timeoutSeconds = 300 } = {}) {
    const name = githubRepo(repo);
    if (!name) throw new Error(`Not a GitHub repository: ${repo} (use owner/name)`);
    const script = connectScript({ repo: name, sandboxId: this.id, ref, commit });
    const attached = await this.repos.list();
    if (!attached.some((other) => other.toLowerCase() === name.toLowerCase())) await this.repos.set([...attached, name]);
    const result = await this.exec(script, { timeoutSeconds });
    if (result.exitCode !== 0) {
      const why = result.stderr.trim() || result.stdout.trim() || `the setup command ended ${result.state}`;
      throw new RayTraceError(`Could not connect ${this.id} to ${name}: ${why}`, { body: result });
    }
    return { repo: name, branch: workBranch(this.id), output: result.stdout };
  }

  async start({ size = undefined, waitForRestore = true, pollIntervalMs = 500 } = {}) {
    const body = size ? { size } : {};
    const { status, data } = await this._client.request(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(this.id)}/start`,
      { body },
    );
    this.info = { ...this.info, ...data };
    if (status === 202 && data?.restoring && waitForRestore) {
      while (true) {
        await sleep(pollIntervalMs);
        const { data: list } = await this._client.request('GET', '/v1/sandboxes');
        const current = (list || []).find(item => item.id === this.id);
        if (!current) throw new RayTraceError(`Sandbox ${this.id} disappeared while restoring`, { status: 404 });
        this.info = current;
        if (current.restore_error) {
          throw new RayTraceError(`Archive restore failed: ${current.restore_error}`, { status: 500, body: current });
        }
        if (!current.restoring && (current.status === 'running' || current.status === 'archived')) {
          break;
        }
      }
    }
    return this.info;
  }

  async stop() {
    const { data } = await this._client.request('POST', `/v1/sandboxes/${encodeURIComponent(this.id)}/stop`);
    this.info = { ...this.info, ...data };
    return this.info;
  }

  async keepAlive(minutes) {
    const { data } = await this._client.request(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(this.id)}/keep-alive`,
      { body: { minutes } },
    );
    return data;
  }

  async destroy({ keepTraces = false } = {}) {
    const qs = keepTraces ? '?keep_traces=1' : '';
    const { data } = await this._client.request('DELETE', `/v1/sandboxes/${encodeURIComponent(this.id)}${qs}`);
    this.info = { ...this.info, ...data, status: 'deleted' };
    return data;
  }

  async branch({ name = undefined, size = undefined, inheritWorkspace = true, inheritEnv = undefined, inheritGit = 'none', inheritEnvProfile = false, inheritAuth = undefined, envProfile = undefined, parentTurnId = undefined } = {}) {
    const body = {
      ...(name ? { name } : {}),
      ...(size ? { size } : {}),
      inherit_workspace: inheritWorkspace,
      ...(inheritEnv !== undefined ? { inherit_env: Boolean(inheritEnv) } : {}),
      inherit_git: inheritGit,
      inherit_env_profile: inheritEnvProfile,
      ...(inheritAuth !== undefined ? { inherit_auth: Boolean(inheritAuth) } : {}),
      ...(envProfile ? { env_profile: envProfile } : {}),
      ...(parentTurnId ? { parent_turn_id: parentTurnId } : {}),
    };
    const { data } = await this._client.request('POST', `/v1/sandboxes/${encodeURIComponent(this.id)}/branch`, { body });
    return new Sandbox(this._client, data);
  }
}

function masterSetupSandbox(client, master) {
  return new Sandbox(client, {
    id: master.setup_sandbox_id,
    name: `Master setup: ${master.name}`,
    status: 'running',
    size: 'small',
    created: master.created,
    master_id: master.id,
    master_name: master.name,
  });
}

class SandboxesResource {
  constructor(client) {
    this._client = client;
  }

  async list() {
    const { data } = await this._client.request('GET', '/v1/sandboxes');
    return (data || []).map(item => new Sandbox(this._client, item));
  }

  async get(id) {
    const all = await this.list();
    const found = all.find(sb => sb.id === id);
    if (found) return found;
    // Master setup sandboxes are intentionally hidden from GET /v1/sandboxes;
    // org admins can still resolve them via GET /v1/masters.
    try {
      const { data } = await this._client.request('GET', '/v1/masters');
      const master = (data?.masters || []).find(m => m.setup_sandbox_id === id);
      if (master) return masterSetupSandbox(this._client, master);
    } catch (err) {
      if (!(err instanceof RayTraceError) || (err.status !== 403 && err.status !== 404)) throw err;
    }
    throw new RayTraceError(`Sandbox not found: ${id}`, { status: 404 });
  }

  async create({ name = undefined, size = 'small', archive = undefined, files = undefined, dir = undefined, repo = undefined, ref = undefined, connect = false, master = undefined, envProfile = undefined, idempotencyKey = undefined } = {}) {
    if (connect) {
      // Checked before anything is uploaded: connectScript throws on a ref it would not run.
      if (!githubRepo(repo)) throw new Error('connect needs repo: a GitHub repository, as owner/name');
      connectScript({ repo, sandboxId: '', ref });
    }
    let payload = archive;
    if (!payload) {
      if (files) {
        payload = buildTarGz(files);
      } else if (dir) {
        payload = archiveFromDirectory(dir);
      } else if (repo) {
        payload = await archiveFromRepo(repo, { ref });
      } else if (!master) {
        throw new Error('Provide one of { archive, files, dir, repo, master } to create a sandbox');
      }
    }
    const derivedName = name || (repo ? repoName(repo) : master ? `${master}-sandbox` : 'sandbox');
    const cleanName = String(derivedName).replace(/[^A-Za-z0-9._ -]/g, '-').slice(0, 100) || 'sandbox';
    let headers = {};
    let body;
    if (!payload) {
      body = { name: cleanName, size, ...(master ? { master } : {}), ...(envProfile ? { env_profile: envProfile } : {}) };
    } else if (envProfile || master) {
      const mp = buildMultipartSandboxBody({ name: cleanName, size, ...(master ? { master } : {}), ...(envProfile ? { env_profile: envProfile } : {}) }, payload);
      headers = { 'Content-Type': mp.contentType };
      body = mp.body;
    } else {
      headers = {
        'Content-Type': 'application/gzip',
        'X-RayTrace-Name': cleanName,
        'X-RayTrace-Size': size,
      };
      body = payload;
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const { data } = await this._client.request('POST', '/v1/sandboxes', { headers, body });
    const sandbox = new Sandbox(this._client, data);
    if (connect) {
      try {
        sandbox.git = await sandbox.connectRepo(repo, { ref });
      } catch (error) {
        // The sandbox exists either way: say so, and hand it over to retry or destroy.
        error.message = `Sandbox ${sandbox.id} was created, but ${error.message.replace(/^Could not/, 'could not')}`;
        error.sandbox = sandbox;
        throw error;
      }
    }
    return sandbox;
  }

  async branch(parentId, options = {}) {
    const body = {
      ...(options.name ? { name: options.name } : {}),
      ...(options.size ? { size: options.size } : {}),
      inherit_workspace: options.inheritWorkspace ?? true,
      ...(options.inheritEnv !== undefined ? { inherit_env: Boolean(options.inheritEnv) } : {}),
      inherit_git: options.inheritGit ?? 'none',
      inherit_env_profile: options.inheritEnvProfile ?? false,
      ...(options.inheritAuth !== undefined ? { inherit_auth: Boolean(options.inheritAuth) } : {}),
      ...(options.envProfile ? { env_profile: options.envProfile } : {}),
      ...(options.parentTurnId ? { parent_turn_id: options.parentTurnId } : {}),
    };
    const { data } = await this._client.request('POST', `/v1/sandboxes/${encodeURIComponent(parentId)}/branch`, { body });
    return new Sandbox(this._client, data);
  }
}

class UsageResource {
  constructor(client) {
    this._client = client;
  }

  async get({ days = 30 } = {}) {
    const { data } = await this._client.request('GET', `/v1/usage?days=${encodeURIComponent(days)}`);
    return data;
  }
}

class ApiKeysResource {
  constructor(client) {
    this._client = client;
  }

  async create(name) {
    const { data } = await this._client.request('POST', '/v1/api-keys', { body: { name } });
    return data;
  }

  async list() {
    const { data } = await this._client.request('GET', '/v1/api-keys');
    return data?.keys || [];
  }

  async revoke(id) {
    const { data } = await this._client.request('DELETE', `/v1/api-keys/${encodeURIComponent(id)}`);
    return data;
  }
}

class EnvProfilesResource {
  constructor(client) {
    this._client = client;
  }

  async list() {
    const { data } = await this._client.request('GET', '/v1/env-profiles');
    return data?.profiles || [];
  }

  async get(id) {
    const { data } = await this._client.request('GET', `/v1/env-profiles/${encodeURIComponent(id)}`);
    return data;
  }

  async create({ name, description = '', memberUsable = true, variables = {} }) {
    const { data } = await this._client.request('POST', '/v1/env-profiles', {
      body: { name, description, member_usable: memberUsable, variables },
    });
    return data;
  }

  async update(id, { name = undefined, description = undefined, memberUsable = undefined, variables = undefined, set = undefined, unset = undefined } = {}) {
    const body = {};
    if (name !== undefined) body.name = name;
    if (description !== undefined) body.description = description;
    if (memberUsable !== undefined) body.member_usable = memberUsable;
    if (variables !== undefined) body.variables = variables;
    if (set !== undefined) body.set = set;
    if (unset !== undefined) body.unset = unset;
    const { data } = await this._client.request('PUT', `/v1/env-profiles/${encodeURIComponent(id)}`, { body });
    return data;
  }

  async delete(id) {
    const { data } = await this._client.request('DELETE', `/v1/env-profiles/${encodeURIComponent(id)}`);
    return data;
  }
}

class MastersResource {
  constructor(client) {
    this._client = client;
  }

  async list() {
    const { data } = await this._client.request('GET', '/v1/masters');
    return data?.masters || [];
  }

  async get(id) {
    const { data } = await this._client.request('GET', `/v1/masters/${encodeURIComponent(id)}`);
    return data;
  }

  async setupSandbox(id) {
    const master = await this.get(id);
    if (!master?.setup_sandbox_id) {
      throw new RayTraceError(`Master sandbox "${master?.name || id}" has no accessible setup sandbox`, { status: 404 });
    }
    return masterSetupSandbox(this._client, master);
  }

  async create({ name, description = '', size = 'small', defaultEnvProfile = undefined, setupScript = undefined }) {
    const body = { name, description, size };
    if (defaultEnvProfile !== undefined) body.default_env_profile = defaultEnvProfile;
    if (setupScript !== undefined) body.setup_script = setupScript;
    const { data } = await this._client.request('POST', '/v1/masters', { body });
    return data;
  }

  async update(id, { description = undefined, defaultEnvProfile = undefined, setupScript = undefined, activeVersion = undefined } = {}) {
    const body = {};
    if (description !== undefined) body.description = description;
    if (defaultEnvProfile !== undefined) body.default_env_profile = defaultEnvProfile;
    if (setupScript !== undefined) body.setup_script = setupScript;
    if (activeVersion !== undefined) body.active_version = activeVersion;
    const { data } = await this._client.request('PUT', `/v1/masters/${encodeURIComponent(id)}`, { body });
    return data;
  }

  async publish(id, { wait = true, pollIntervalMs = 1000 } = {}) {
    const { data: started } = await this._client.request('POST', `/v1/masters/${encodeURIComponent(id)}/publish`, { body: {} });
    if (!wait) return started;
    let current = started;
    while (current.status === 'queued' || current.status === 'publishing') {
      await sleep(pollIntervalMs);
      const { data: latest } = await this._client.request('GET', `/v1/masters/${encodeURIComponent(id)}/versions/${encodeURIComponent(started.version)}`);
      current = latest;
    }
    if (current.status === 'failed') {
      throw new RayTraceError(current.error || 'Master publish failed', { status: 500, body: current });
    }
    return current;
  }

  async getVersion(id, version) {
    const { data } = await this._client.request('GET', `/v1/masters/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`);
    return data;
  }

  async delete(id) {
    const { data } = await this._client.request('DELETE', `/v1/masters/${encodeURIComponent(id)}`);
    return data;
  }
}

export class RayTrace {
  constructor(options = {}) {
    this.client = new RayTraceClient(options);
    this.sandboxes = new SandboxesResource(this.client);
    this.usage = new UsageResource(this.client);
    this.apiKeys = new ApiKeysResource(this.client);
    this.envProfiles = new EnvProfilesResource(this.client);
    this.masters = new MastersResource(this.client);
  }
}

export default RayTrace;
