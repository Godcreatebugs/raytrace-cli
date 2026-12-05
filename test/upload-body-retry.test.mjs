import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendChunks } from '../src/upload.mjs';

const CHUNK = 8 * 1024 * 1024;

async function fixture(t, size = 16) {
  const directory = await mkdtemp(join(tmpdir(), 'raytrace-upload-body-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'evidence.db.gz');
  await writeFile(file, Buffer.alloc(size, 42));
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); });
  return { url: 'https://api.test', key: 'test', sandbox: 'rtp-test', name: 'test', file, size, sha256: 'test-digest' };
}

function interruptedResponse() {
  return new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('response body interrupted')); },
  }), { headers: { 'content-type': 'application/json' } });
}

test('an interrupted success body retries the chunk and resumes from the server offset', async t => {
  const options = await fixture(t, CHUNK + 5);
  const requests = [];
  const progress = [];
  const complete = { complete: true, exchanges: 3 };
  const result = await sendChunks({ ...options, onProgress: offset => progress.push(offset),
    send: async (url, request) => {
      requests.push({ offset: url.searchParams.get('offset'), length: request.body.length });
      if (requests.length === 1) return interruptedResponse();
      if (requests.length === 2) return Response.json({ code: 'upload_offset', offset: CHUNK }, { status: 409 });
      return Response.json(complete);
    },
  });
  assert.deepEqual(result, complete);
  assert.deepEqual(requests, [
    { offset: '0', length: CHUNK },
    { offset: '0', length: CHUNK },
    { offset: String(CHUNK), length: 5 },
  ]);
  assert.deepEqual(progress, [CHUNK]);
});

test('repeated response-body interruptions stop at the existing retry limit', async t => {
  const options = await fixture(t);
  let attempts = 0;
  await assert.rejects(sendChunks({ ...options, send: async () => {
    attempts++;
    if (attempts > 6) throw new Error('retry budget exceeded');
    return interruptedResponse();
  } }), /Upload interrupted: response body interrupted.*Run it again to continue/);
  assert.equal(attempts, 6);
});

test('a non-JSON client error retains its HTTP error without retrying', async t => {
  const options = await fixture(t);
  let attempts = 0;
  await assert.rejects(sendChunks({ ...options, send: async () => {
    attempts++;
    return new Response('Request rejected', { status: 403 });
  } }), /HTTP 403/);
  assert.equal(attempts, 1);
});

test('repeated offset conflicts terminate instead of looping forever', async t => {
  const options = await fixture(t);
  let attempts = 0;
  await assert.rejects(sendChunks({ ...options, send: async () => {
    attempts++;
    if (attempts > 6) throw new Error('unexpected extra request');
    return Response.json({ code: 'upload_offset', offset: 0 }, { status: 409 });
  } }), /repeatedly rejected the upload offset/);
  assert.equal(attempts, 6);
});

test('invalid offsets and successful responses without progress fail clearly', async t => {
  const options = await fixture(t);
  for (const offset of [undefined, -1, 17, 1.5, '1']) {
    await assert.rejects(sendChunks({ ...options, send: async () =>
      Response.json({ code: 'upload_offset', offset }, { status: 409 }) }), /invalid upload offset/);
  }
  await assert.rejects(sendChunks({ ...options, send: async () => Response.json({ offset: 0 }) }), /unexpected upload offset/);
});

test('a successful response cannot acknowledge bytes that were not sent', async t => {
  const options = await fixture(t, CHUNK + 5);
  await assert.rejects(sendChunks({ ...options, send: async () => Response.json({ offset: CHUNK + 1 }) }), /unexpected upload offset/);
});

test('a partial acknowledgement resumes from the acknowledged byte', async t => {
  const options = await fixture(t);
  const requests = [];
  const result = await sendChunks({ ...options, send: async (url, request) => {
    requests.push([Number(url.searchParams.get('offset')), request.body.length]);
    return Response.json(requests.length === 1 ? { offset: 8 } : { complete: true });
  } });
  assert.equal(result.complete, true);
  assert.deepEqual(requests, [[0, 16], [8, 8]]);
});
