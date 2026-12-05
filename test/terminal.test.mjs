import test from 'node:test';
import assert from 'node:assert/strict';
import { shellQuote, terminalCandidates, winQuote } from '../src/terminal.mjs';

test('shellQuote: leaves safe tokens unquoted', () => {
  for (const token of ['raytrace', './bin/raytrace.mjs', 'http://127.0.0.1:8797']) {
    assert.equal(shellQuote(token), token);
  }
});

test('shellQuote: quotes a value with spaces', () => {
  assert.equal(shellQuote('raytrace connect my-box'), "'raytrace connect my-box'");
});

test('shellQuote: escapes a single quote', () => {
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test('shellQuote: quotes the empty string', () => {
  assert.equal(shellQuote(''), "''");
});

test('winQuote: quotes spaces, metacharacters, empty strings, and trailing backslashes cleanly', () => {
  assert.equal(winQuote('connect'), 'connect');
  assert.equal(winQuote('C:\\nodejs\\node.exe'), 'C:\\nodejs\\node.exe');
  assert.equal(winQuote('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(winQuote('C:\\Users\\A&B\\raytrace.mjs'), '"C:\\Users\\A&B\\raytrace.mjs"');
  assert.equal(winQuote('C:\\Program Files\\dir\\'), '"C:\\Program Files\\dir\\\\"');
  assert.equal(winQuote(''), '""');
});

test('terminalCandidates on win32 passes args cleanly to wt and verbatim to cmd start', () => {
  const args = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\My User\\raytrace\\bin\\raytrace.mjs', 'connect', 'my-box', '--claude'];
  const withWt = terminalCandidates(args, {
    title: 'RayTrace "my-box"\n',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => true,
  });
  assert.equal(withWt.length, 2);
  assert.deepEqual(withWt[0], [
    'a new Windows Terminal tab',
    'wt',
    ['new-tab', '--title', 'RayTrace my-box', '--', ...args],
    {},
  ]);
  assert.deepEqual(withWt[1], [
    'a new Command Prompt window',
    'cmd',
    ['/d', '/c', 'start "RayTrace my-box" "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\My User\\raytrace\\bin\\raytrace.mjs" connect my-box --claude'],
    { windowsVerbatimArguments: true },
  ]);

  const semi = terminalCandidates(['C:\\dir;1\\node.exe', 'script.mjs'], {
    title: 'RayTrace box',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => true,
  });
  assert.equal(semi[0][2][4], 'C:\\dir\\;1\\node.exe');

  const cmdOnly = terminalCandidates(args, {
    title: 'RayTrace box',
    env: {},
    platform: 'win32',
    hasProgram: () => false,
    hasWt: () => false,
  });
  assert.equal(cmdOnly.length, 1);
  assert.equal(cmdOnly[0][1], 'cmd');
  assert.equal(cmdOnly[0][3].windowsVerbatimArguments, true);
  assert.doesNotMatch(cmdOnly[0][2][2], /\\"/);
});
