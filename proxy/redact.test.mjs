import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactValue, createRedactor, envSecretValues, compileExtraPatterns, looksLikeSecretValue, shannonEntropy, marker, redactionSettings } from './redact.mjs';

// Test secrets are assembled at runtime from obviously fake parts, so the
// file itself never contains a string that secret scanners (or people
// grepping a checkout) would mistake for a real credential.
const fake = (prefix, body) => `${prefix}${body}`;
const mixed = (length, seed = 7) => {
  const alphabet = 'aB3dE5fG7hJ9kLmN2pQ4rS6tU8vWxYz';
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[(i * seed + 3) % alphabet.length];
  return out;
};
const FAKE = {
  github: fake('gh' + 'p_', mixed(36)),
  githubFine: fake('github' + '_pat_', `11ABCDEFG0${mixed(72, 5)}`),
  aws: fake('AK' + 'IA', 'IOSFODNN7EXAMPLE'),
  awsSecret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  openai: fake('sk-' + 'proj-', mixed(48, 11)),
  anthropic: fake('sk-' + 'ant-api03-', mixed(80, 13)),
  stripe: fake('sk' + '_live_', mixed(24, 3)),
  slack: fake('xo' + 'xb-', `123456789012-1234567890123-${mixed(24, 9)}`),
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.'),
};
const PEM = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaN', 'k3fZ0aLWm6tG7cGh4y5Wd9N1vXfL', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');

test('known token formats are masked with their type', () => {
  const cases = [
    [FAKE.github, 'github_token'],
    [FAKE.githubFine, 'github_token'],
    [FAKE.aws, 'aws_access_key_id'],
    [FAKE.openai, 'openai_key'],
    [FAKE.anthropic, 'anthropic_key'],
    [FAKE.stripe, 'stripe_key'],
    [FAKE.slack, 'slack_token'],
    [FAKE.jwt, 'jwt'],
  ];
  for (const [secret, type] of cases) {
    const { text, count, counts } = redact(`export TOKEN_VALUE ${secret} # from the shell`);
    assert.equal(text, `export TOKEN_VALUE ${marker(type)} # from the shell`, type);
    assert.equal(count, 1, type);
    assert.deepEqual(counts, { [type]: 1 }, type);
  }
});

test('an Anthropic key is labelled as Anthropic, not as a generic sk- key', () => {
  assert.equal(redact(`key ${FAKE.anthropic}`).text, `key ${marker('anthropic_key')}`);
});

test('private key blocks are masked whole, across lines', () => {
  const { text, counts } = redact(`cat ~/.ssh/id_rsa\n${PEM}\ndone`);
  assert.equal(text, `cat ~/.ssh/id_rsa\n${marker('private_key')}\ndone`);
  assert.deepEqual(counts, { private_key: 1 });
});

test('AWS secret keys are masked after their name, the name kept', () => {
  const { text } = redact(`aws_secret_access_key = ${FAKE.awsSecret}`);
  assert.equal(text, `aws_secret_access_key = ${marker('aws_secret_access_key')}`);
});

test('Authorization headers keep the scheme and lose the credential', () => {
  const { text } = redact(`curl -H "Authorization: Bearer ${mixed(40)}" https://api.example.com`);
  assert.equal(text, `curl -H "Authorization: Bearer ${marker('authorization')}" https://api.example.com`);
  assert.equal(redact(`x-api-key: ${mixed(32, 3)}`).text, `x-api-key: ${marker('authorization')}`);
});

test('high-entropy values next to secret words are masked; the key name stays', () => {
  const value = mixed(32, 17);
  assert.equal(redact(`API_KEY=${value}`).text, `API_KEY=${marker('secret')}`);
  assert.equal(redact(`{"client_secret": "${value}"}`).text, `{"client_secret": "${marker('secret')}"}`);
  assert.equal(redact(`db.password: Tr0ub4dor&3x`).text, `db.password: ${marker('secret')}`);
});

test('ordinary settings next to secret words survive', () => {
  for (const line of [
    'max_tokens=4096',
    'token_limit: 128000',
    'password: changeme123',
    'API_KEY=$OPENAI_API_KEY',
    'api_key = process.env.OPENAI_API_KEY',
    'SECRET_FILE=./config/secret.json',
    'token: your-token-here-please',
    'secret_key: xxxxxxxxxxxxxxxxxxxx',
    'auth_key=https://auth.example.com/keys',
  ]) {
    assert.equal(redact(line).text, line, line);
  }
});

test('git SHAs and UUIDs are never treated as secrets', () => {
  const log = [
    'commit 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'Merge: 1a2b3c4 5d6e7f8',
    'request id 123e4567-e89b-12d3-a456-426614174000',
    'cache_key: 9fceb02d0ae598e95dc970b74767f19372d61af8',
    'session_token=123e4567-e89b-12d3-a456-426614174000',
    'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  ].join('\n');
  const { text, count } = redact(log);
  assert.equal(text, log);
  assert.equal(count, 0);
});

test('kebab-case words that start with sk- are not OpenAI keys', () => {
  const line = 'see docs/sk-learn-pipeline-overview-for-beginners.md';
  assert.equal(redact(line).text, line);
});

test('.env values are masked exactly, wherever they appear', () => {
  const env = [
    '# local settings',
    'DATABASE_URL="postgres://app:hunter2hunter2@localhost/app"',
    'export INTERNAL_TOKEN=plainwordsbutsecret',
    'DEBUG=true',
    'PORT=3000',
    'NODE_ENV=production',
    'SHORT=abc',
    'HOME_DIR=~/projects',
  ].join('\n');
  const values = envSecretValues(env);
  assert.deepEqual(values, ['postgres://app:hunter2hunter2@localhost/app', 'plainwordsbutsecret', 'production']);
  const redactor = createRedactor({ envValues: values.filter((value) => value !== 'production') });
  const { text, counts } = redactor.redact('connecting with plainwordsbutsecret to postgres://app:hunter2hunter2@localhost/app on port 3000');
  assert.equal(text, `connecting with ${marker('env_value')} to ${marker('env_value')} on port 3000`);
  assert.deepEqual(counts, { env_value: 2 });
});

test('a longer .env value containing a shorter one is masked whole', () => {
  const redactor = createRedactor({ envValues: ['abcdefgh', 'abcdefgh-ijklmnop'] });
  assert.equal(redactor.redact('v=abcdefgh-ijklmnop').text, `v=${marker('env_value')}`);
});

test('redaction is idempotent', () => {
  const input = `GITHUB_TOKEN=${FAKE.github}\nAuthorization: Bearer ${mixed(40)}\npassword: "${mixed(20, 3)}"\n${PEM}`;
  const once = redact(input);
  const twice = redact(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.count, 0);
  assert.ok(once.count >= 4);
});

test('several secrets in one text are each masked and counted by type', () => {
  const { text, count, counts } = redact(`gh=${FAKE.github} aws=${FAKE.aws} again=${FAKE.github}`);
  assert.doesNotMatch(text, /gh[p]_|AK[I]A/);
  assert.equal(count, 3);
  assert.deepEqual(counts, { github_token: 2, aws_access_key_id: 1 });
});

test('turning redaction off returns the text untouched', () => {
  const redactor = createRedactor({ enabled: false });
  const input = `token ${FAKE.github}`;
  assert.deepEqual(redactor.redact(input), { text: input, count: 0, counts: {} });
  assert.equal(redactor.enabled, false);
});

test('user-defined patterns add their own types', () => {
  const redactor = createRedactor({ extraPatterns: [
    { type: 'Internal ID', pattern: 'ACME-[0-9]{6}' },
    /corp-secret-\w+/,
  ] });
  const { text, counts } = redactor.redact('ticket ACME-123456 uses corp-secret-blue');
  assert.equal(text, `ticket ${marker('internal_id')} uses ${marker('custom')}`);
  assert.deepEqual(counts, { internal_id: 1, custom: 1 });
});

test('invalid user patterns fail loudly', () => {
  assert.throws(() => compileExtraPatterns(['(unclosed']), /invalid redaction pattern #1/);
  assert.throws(() => compileExtraPatterns([{ pattern: 'x*' }]), /matches empty text/);
  assert.throws(() => compileExtraPatterns([{ pattern: 42 }]), /string or RegExp/);
});

test('redactValue masks strings inside tool arguments and results, keeping structure', () => {
  const args = {
    cmd: `curl -H "Authorization: Bearer ${mixed(40)}" https://api.example.com`,
    env: { GITHUB_TOKEN: FAKE.github, RETRIES: 3 },
    files: ['README.md', `key=${FAKE.aws}`],
    ok: true,
  };
  const { value, count, counts } = redactValue(args);
  assert.deepEqual(value, {
    cmd: `curl -H "Authorization: Bearer ${marker('authorization')}" https://api.example.com`,
    env: { GITHUB_TOKEN: marker('github_token'), RETRIES: 3 },
    files: ['README.md', `key=${marker('aws_access_key_id')}`],
    ok: true,
  });
  assert.equal(count, 3);
  assert.deepEqual(counts, { authorization: 1, github_token: 1, aws_access_key_id: 1 });
  // The input is not mutated.
  assert.equal(args.env.GITHUB_TOKEN, FAKE.github);
});

test('non-string input passes through', () => {
  assert.deepEqual(redact(undefined), { text: undefined, count: 0, counts: {} });
  assert.deepEqual(redact(''), { text: '', count: 0, counts: {} });
  assert.deepEqual(redactValue(null), { value: null, count: 0, counts: {} });
});

test('entropy separates generated values from words', () => {
  assert.ok(shannonEntropy('aaaaaaaa') === 0);
  assert.ok(shannonEntropy(mixed(32, 17)) > 3.5);
  assert.equal(looksLikeSecretValue('correcthorsebattery'), false);
  assert.equal(looksLikeSecretValue(mixed(32, 17)), true);
});

test('settings: RAYTACE_REDACT=off turns masking off', () => {
  for (const value of ['off', '0', 'false', 'no']) {
    assert.deepEqual(redactionSettings({ RAYTACE_REDACT: value }, { readFile: () => { throw new Error('unused'); } }).options, { enabled: false });
  }
});

test('settings: extra patterns from a JSON file or inline, .env values from the named files', () => {
  const files = {
    '/home/me/patterns.json': JSON.stringify(['ACME-\\d{6}', { type: 'ticket', pattern: 'TKT-\\d+' }]),
    '/work/app/.env': 'API_TOKEN=plainwordsbutsecret\nDEBUG=true\n',
  };
  const readFile = (path) => { if (path in files) return files[path]; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const { options, warnings } = redactionSettings({ RAYTACE_REDACT_PATTERNS: '/home/me/patterns.json' }, { cwd: '/work/app', readFile });
  assert.deepEqual(warnings, []);
  assert.equal(options.enabled, true);
  assert.equal(options.extraPatterns.length, 2);
  assert.deepEqual(options.envValues, ['plainwordsbutsecret']);
  const inline = redactionSettings({ RAYTACE_REDACT_PATTERNS: '["X-\\\\d{4}"]', RAYTACE_REDACT_ENV_FILES: '' }, { cwd: '/work/app', readFile });
  assert.equal(inline.options.extraPatterns.length, 1);
  assert.deepEqual(inline.options.envValues, []);
});

test('settings: a bad setting is reported and skipped, never thrown', () => {
  const readFile = (path) => { if (path === '/p.json') return '{not json'; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  const bad = redactionSettings({ RAYTACE_REDACT_PATTERNS: '/p.json', RAYTACE_REDACT_ENV_FILES: '/nope/.env' }, { cwd: '/', readFile });
  assert.equal(bad.options.enabled, true);
  assert.deepEqual(bad.options.extraPatterns, []);
  assert.equal(bad.warnings.length, 2);
  assert.match(bad.warnings[0], /RAYTACE_REDACT_PATTERNS ignored/);
  assert.match(bad.warnings[1], /cannot read \/nope\/\.env: ENOENT/);
  // The default ./.env is optional: no warning when it is missing.
  assert.deepEqual(redactionSettings({}, { cwd: '/', readFile }).warnings, []);
  const invalid = redactionSettings({ RAYTACE_REDACT_PATTERNS: '["(unclosed"]' }, { cwd: '/', readFile });
  assert.match(invalid.warnings[0], /invalid redaction pattern/);
});

test('secrets inside JSON-escaped serialized strings are masked without corrupting JSON escaping', () => {
  const secretToken = mixed(32, 19);
  const secretPwd = `${mixed(14, 23)}!`;
  const inner = JSON.stringify({
    token: secretToken,
    password: secretPwd,
    AWS_SECRET_ACCESS_KEY: FAKE.awsSecret,
    cmd: `PASSWORD="${secretPwd}" ./run.sh`,
  });
  const wrapped = { output: JSON.stringify({ body: inner }) };
  const { value, count, counts } = redactValue(wrapped);
  assert.equal(count, 4);
  assert.equal(counts.aws_secret_access_key, 1);
  assert.equal(counts.secret, 3);
  assert.equal(value.output.includes(secretToken), false);
  assert.equal(value.output.includes(secretPwd), false);
  assert.equal(value.output.includes(FAKE.awsSecret), false);
  const parsedBody = JSON.parse(JSON.parse(value.output).body);
  assert.deepEqual(parsedBody, {
    token: marker('secret'),
    password: marker('secret'),
    AWS_SECRET_ACCESS_KEY: marker('aws_secret_access_key'),
    cmd: `PASSWORD="${marker('secret')}" ./run.sh`,
  });
  assert.equal(redactValue(value).count, 0, 'JSON-escaped redaction stays idempotent');
});

test('custom patterns with group preserve uncaptured prefix/suffix and handle named groups', () => {
  const plain = redact('prefix token=abcdefghij123456; next token=zzzzzzzzzz111111;', {
    extraPatterns: [{ type: 'custom', pattern: 'token=([a-z0-9]{10,});', group: 1 }],
    assignments: false,
  });
  assert.equal(plain.text, 'prefix token=[REDACTED:custom]; next token=[REDACTED:custom];');
  assert.equal(plain.count, 2);

  const named = redact('token=abcdefghij123456', {
    extraPatterns: [{ type: 'custom', pattern: '(?<k>token)=(?<v>[a-z0-9]{10,})', group: 2 }],
    assignments: false,
  });
  assert.equal(named.text, 'token=[REDACTED:custom]');
  assert.equal(named.count, 1);
  assert.equal(redact(named.text, {
    extraPatterns: [{ type: 'custom', pattern: '(?<k>token)=(?<v>[a-z0-9]{10,})', group: 2 }],
    assignments: false,
  }).count, 0);
});
