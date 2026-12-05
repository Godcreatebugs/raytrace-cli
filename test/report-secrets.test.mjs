import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport, redactSecrets } from '../src/report.mjs';

// Fake values in the same shape as real ones, built from parts so this file
// holds nothing a secret scanner would flag.
const STRIPE = 'sk_' + 'live_' + '51HxQaB2c3D4e5F6g7H8i9J0kLmNoPqRsT';
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';
const SLACK = 'https://hooks.slack.com/services/' + 'T0123ABCD/B0456EFGH/aBcDeFgHiJkLmNoPqRsTuVwX';
const GITLAB = 'glpat-' + 'Ab12Cd34Ef56Gh78Ij90';
const JWT = 'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const NPM = 'npm_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
const HF = 'hf_' + 'aBcDeFgHiJkLmNoPqRsTuVwXyZ012345';
const PASSWORD = 'S3cr3tP4ssw0rd!';

// Each case from issue #224: the command, the secret it holds, and what
// should still be readable afterwards.
const LEAKS = [
  ['Stripe key', `stripe charges create --api-key ${STRIPE}`, STRIPE, 'stripe charges create --api-key [REDACTED]'],
  ['Stripe webhook secret', `export WEBHOOK=${'whsec_' + 'aBcDeFgHiJkLmNoPqRsT'}`, 'whsec_aBcD', 'export WEBHOOK=[REDACTED]'],
  ['Google API key', `curl "https://maps.googleapis.com/maps/api/geocode/json?address=x&key=${GOOGLE}"`, GOOGLE, 'json?address=x&key=[REDACTED]"'],
  ['Slack webhook', `curl -X POST ${SLACK}`, 'T0123ABCD/B0456EFGH', 'curl -X POST [REDACTED]'],
  ['GitLab token in a clone URL', `git clone https://oauth2:${GITLAB}@gitlab.com/acme/app.git`, GITLAB, 'git clone https://oauth2:[REDACTED]@gitlab.com/acme/app.git'],
  ['password in a database URL', `psql postgres://admin:${PASSWORD}@db.internal:5432/prod`, PASSWORD, 'psql postgres://admin:[REDACTED]@db.internal:5432/prod'],
  ['JWT', `node login.js --session ${JWT}`, 'dozjgNryP4J3', 'node login.js --session [REDACTED]'],
  ['npm token', `npm publish --//registry.npmjs.org/:_auth ${NPM}`, NPM, 'npm publish --//registry.npmjs.org/:_auth [REDACTED]'],
  ['Hugging Face token', `huggingface-cli login --token ${HF}`, HF, 'huggingface-cli login --token [REDACTED]'],
  ['--password with a space', `mysql -u root --password ${PASSWORD}`, PASSWORD, 'mysql -u root --password [REDACTED]'],
  ['--token with a quoted value', `gh-tool --token "abcdef123456789xyz"`, 'abcdef123456789xyz', 'gh-tool --token "[REDACTED]"'],
];

for (const [name, command, secret, readable] of LEAKS) {
  test(`report masks: ${name}`, () => {
    const { text, count } = redactSecrets(command);
    assert.ok(!text.includes(secret), `${name} leaked: ${text}`);
    assert.ok(text.includes(readable), `expected "${readable}" in: ${text}`);
    assert.equal(count, 1, 'counted once, not once per rule');
  });
}

test('ordinary commands stay exactly as they were', () => {
  for (const command of [
    'npm test',
    'git clone https://github.com/acme/app.git',
    'git push origin main',
    'psql postgres://localhost:5432/dev',
    'psql postgres://admin@db.internal/prod',
    'psql "postgres://admin:$DB_PASSWORD@db.internal/prod"',
    'curl https://api.example.com/v1/items?page=2',
    'gh auth login --token $GITHUB_TOKEN',
    'deploy --token ${DEPLOY_TOKEN}',
    'ssh-keygen -t ed25519 --password-file ./secret.txt',
    'docker login --password-stdin',
    'kubectl create secret generic app --from-file=./creds.json',
    'python -m pip install scikit-learn',
    'stripe listen --forward-to localhost:4242/webhook',
  ]) {
    const { text, count } = redactSecrets(command);
    assert.equal(text, command);
    assert.equal(count, 0, command);
  }
});

test('formatReport redacts secrets before wrapping in <code> tags and ignores short non-secrets', () => {
  const withSecret = formatReport({
    id: 'tr_1',
    status: 'complete',
    model: 'claude-sonnet-4',
    callVerifications: [{ kind: 'command', proposed: 'curl --token mysecret123', exit_code: 0, verified: true }],
  });
  assert.match(withSecret, /<code>curl --token \[REDACTED\]<\/code>/);
  assert.match(withSecret, /1 value that looked like secrets was hidden\./);

  const withShortValue = formatReport({
    id: 'tr_2',
    status: 'complete',
    model: 'claude-sonnet-4',
    callVerifications: [{ kind: 'command', proposed: 'export API_KEY=abc', exit_code: 0, verified: true }],
  });
  assert.match(withShortValue, /<code>export API_KEY=abc<\/code>/);
  assert.doesNotMatch(withShortValue, /\[REDACTED\]/);
  assert.doesNotMatch(withShortValue, /hidden\./);
});
