import test from 'node:test';
import assert from 'node:assert/strict';
import { closestCommand } from '../src/command-suggestion.mjs';

test('closestCommand prefers short prefix completions and typo matches within two edits', () => {
  const cmds = ['start', 'stop', 'status', 'setup', 'share', 'doctor', 'uninstall'];
  assert.equal(closestCommand('', cmds), undefined);
  assert.equal(closestCommand('sta', cmds), 'start');
  assert.equal(closestCommand('stat', cmds), 'status');
  assert.equal(closestCommand('doctr', cmds), 'doctor');
  assert.equal(closestCommand('uninstal', cmds), 'uninstall');
  assert.equal(closestCommand('completely-wrong', cmds), undefined);
});
