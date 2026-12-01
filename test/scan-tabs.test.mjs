import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanTabs } from '../dashboard/app/scan-tabs.ts';

test('a loaded scan opens on its files', () => {
  assert.deepEqual(scanTabs({ scan: { files: [] }, error: null }), { show: true, first: 'files' });
});

test('no scan (a local sandbox) still shows the tabs, opening on activity', () => {
  // Local sandboxes keep no initial scan (the proxy answers 404), but the
  // fact engine's activity is there: hiding the tabs hid it too.
  assert.deepEqual(scanTabs({ scan: null, error: 'Not available for local sandboxes yet.' }), { show: true, first: 'activity' });
});

test('while the scan loads, no tabs yet', () => {
  assert.deepEqual(scanTabs({ scan: null, error: null }), { show: false, first: null });
});
