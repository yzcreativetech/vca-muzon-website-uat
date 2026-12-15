import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { persistGeneration } from './persist.mjs';
import { restoreSnapshot } from './restore.mjs';
import { REPOSITORY, REF } from './config.mjs';
import { sha256, strictJSON } from './contracts.mjs';

const generation = 'generation-11111111-1111-4111-8111-111111111111';
const previous = 'state/generation-22222222-2222-4222-8222-222222222222/archive.json';
const channel = `UC${'T'.repeat(22)}`;
const stamp = '2026-10-19T04:00:00.000Z';
const now = Date.parse('2026-10-26T01:00:00.000Z');
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const statusError = status => Object.assign(new Error('TEST ONLY private transport detail'),
  { $metadata: { httpStatusCode: status } });
function config(extra = {}) {
  const target = { accountId: 'a'.repeat(32), bucket: 'test-only-private-uat', jurisdiction: 'default', channelId: channel };
  return { repository: REPOSITORY, ref: REF, commit: '1'.repeat(40), expectedCommit: '1'.repeat(40),
    ...target, approvedTarget: target, credentials: { accessKeyId: 'TESTONLYNOTREAL000', secretAccessKey: 'TESTONLYNOTREAL'.repeat(4) },
    timeoutMs: 100, maxRetries: 2, ...extra };
}
function fixture() {
  const docs = {
    'archive.json': { entries: [], lastSuccessfulCheckAt: stamp },
    'state.json': { status: 'OFFLINE', lastSuccessfulCheckAt: stamp },
    'metadata.json': { channel: { id: channel, title: 'TEST ONLY', uploadsPlaylistId: `UU${channel.slice(2)}` },
      sources: [], backfill: { nextPageToken: 'TEST_ONLY_CHECKPOINT' } }
  };
  const payloads = Object.fromEntries(Object.entries(docs).map(([key, doc]) => [key, encode(doc)]));
  const objects = new Map([['state/current.json', Buffer.from('TEST ONLY previous pointer')],
    [previous, Buffer.from('TEST ONLY previous good archive')]]);
  const initial = new Map([...objects].map(([key, value]) => [key, Buffer.from(value)]));
  const calls = [];
  const storage = {
    async listObjects(prefix) { calls.push(['list', prefix]); return [...objects.keys()].filter(key => key.startsWith(prefix)); },
    async putObject(key, { bytes, ifNoneMatch, signal }) {
      calls.push(['put', key, ifNoneMatch]);
      assert.equal(signal.aborted, false); assert.equal(ifNoneMatch, '*');
      assert.match(key, /^state\/generation-[a-f0-9-]+\/(archive|state|metadata|manifest)\.json$/);
      if (objects.has(key)) throw statusError(412);
      objects.set(key, Buffer.from(bytes)); return { conditionApplied: '*' };
    },
    async getObject(key) {
      calls.push(['get', key]); if (!objects.has(key)) throw statusError(404);
      const bytes = Buffer.from(objects.get(key));
      return { body: Readable.from([bytes]), contentLength: bytes.length };
    }
  };
  return { docs, payloads, objects, storage, calls, initial };
}
const persist = (f, extra = {}) => persistGeneration({ config: config(), generation, payloads: f.payloads,
  storage: f.storage, clock: () => now, ...extra });
function preserved(f) {
  for (const [key, value] of f.initial) assert.deepEqual(f.objects.get(key), value);
  assert.ok(f.calls.filter(([op]) => op === 'put').every(([, key]) => key.startsWith(`state/${generation}/`)));
}
async function rejects(f, code, extra) {
  const result = await persist(f, extra);
  assert.deepEqual(result, { ok: false, error: { code }, committed: false }); preserved(f); return result;
}

test('immutable generation round trips through accepted restore contracts without selecting a pointer', async () => {
  const f = fixture(); const result = await persist(f);
  assert.equal(result.ok, true); assert.equal(result.committed, false); preserved(f);
  const prefix = `state/${generation}/`;
  const manifestBytes = f.objects.get(prefix + 'manifest.json');
  const manifest = strictJSON(manifestBytes, 32768);
  assert.equal(result.manifestSha256, sha256(manifestBytes));
  assert.equal(result.byteLength, [...f.objects].filter(([key]) => key.startsWith(prefix)).reduce((n, [, b]) => n + b.length, 0));
  for (const [name, bytes] of Object.entries(f.payloads)) {
    assert.deepEqual(f.objects.get(prefix + name), bytes);
    assert.deepEqual(manifest.files[name], { byteLength: bytes.length, sha256: sha256(bytes) });
    assert.equal(f.calls.filter(([op, key]) => op === 'get' && key === prefix + name).length, 2);
  }
  assert.equal(f.calls.filter(([op]) => op === 'put').at(-1)[1], prefix + 'manifest.json');
  // A read-only test adapter exposes a virtual pointer, never modifying storage.
  const pointer = encode({ formatVersion: 1, generation, manifestSha256: result.manifestSha256,
    revision: '33333333-3333-4333-8333-333333333333' });
  const reader = { ...f.storage, async getObject(key, { ifMatch } = {}) {
    if (key !== 'state/current.json') return f.storage.getObject(key);
    return { body: Readable.from([pointer]), contentLength: pointer.length, etag: '"TEST"', conditionApplied: ifMatch };
  } };
  const restored = await restoreSnapshot({ config: config(), transport: reader, clock: () => now,
    targetIO: async (_command, args) => ({ stdout: args[0] === 'symbolic-ref' ? REF :
      args[0] === 'remote' ? `https://github.com/${REPOSITORY}.git` : '1'.repeat(40) }) });
  assert.equal(restored.ok, true);
  try { assert.deepEqual(restored.snapshot.archive, f.docs['archive.json']); }
  finally { await restored.dispose(); }
  preserved(f);
});

for (const [name, change, code] of [
  ['missing object', f => delete f.payloads['state.json'], 'CONTRACT'],
  ['extra object', f => { f.payloads['current.json'] = encode({}); }, 'CONTRACT'],
  ['invalid JSON', f => { f.payloads['state.json'] = Buffer.from('{'); }, 'JSON'],
  ['duplicate JSON key', f => { f.payloads['state.json'] = Buffer.from('{"status":"OFFLINE","status":"LIVE"}'); }, 'DUPLICATE_KEY'],
  ['invalid schema', f => { f.docs['archive.json'].entries = [{}]; f.payloads['archive.json'] = encode(f.docs['archive.json']); }, 'SNAPSHOT'],
  ['channel mismatch', f => { f.docs['metadata.json'].channel.id = `UC${'X'.repeat(22)}`; f.payloads['metadata.json'] = encode(f.docs['metadata.json']); }, 'IDENTITY'],
  ['incomplete metadata', f => { delete f.docs['metadata.json'].backfill; f.payloads['metadata.json'] = encode(f.docs['metadata.json']); }, 'CONTRACT'],
  ['timestamp mismatch', f => { f.docs['state.json'].lastSuccessfulCheckAt = '2026-10-18T00:00:00Z'; f.payloads['state.json'] = encode(f.docs['state.json']); }, 'TIMESTAMP'],
  ['nonbyte payload', f => { f.payloads['state.json'] = 'not bytes'; }, 'SIZE']
]) test(`validation before storage: ${name}`, async () => {
  const f = fixture(); change(f); await rejects(f, code); assert.deepEqual(f.calls, []);
});

test('aggregate and individual byte limits reject before storage', async () => {
  const f = fixture(); await rejects(f, 'SIZE', { config: config({ limits: { aggregate: 1 } }) });
  await rejects(f, 'SIZE', { config: config({ limits: { payload: 1 } }) }); assert.deepEqual(f.calls, []);
});
test('invalid generation and absent adapter never acquire a live transport', async () => {
  const f = fixture(); await rejects(f, 'GENERATION', { generation: '../current.json' });
  await rejects(f, 'STORAGE', { storage: undefined }); assert.deepEqual(f.calls, []);
});
test('completed and partially occupied prefixes reject even byte-identical duplicates', async () => {
  const f = fixture(); assert.equal((await persist(f)).ok, true);
  const before = new Map(f.objects); await rejects(f, 'GENERATION_EXISTS'); assert.deepEqual(f.objects, before);
  const partial = fixture(); partial.objects.set(`state/${generation}/archive.json`, partial.payloads['archive.json']);
  await rejects(partial, 'GENERATION_EXISTS'); assert.equal(partial.calls.some(([op]) => op === 'put'), false);
});
test('race after inventory cannot overwrite an existing immutable key', async () => {
  const f = fixture(); const put = f.storage.putObject;
  f.storage.putObject = async (key, options) => { f.objects.set(key, Buffer.from('CONFLICT')); return put(key, options); };
  await rejects(f, 'IMMUTABLE_CONFLICT'); assert.equal(f.objects.get(`state/${generation}/archive.json`).toString(), 'CONFLICT');
});
test('partial upload failure leaves previous data intact and no manifest', async () => {
  const f = fixture(); const put = f.storage.putObject;
  f.storage.putObject = async (key, options) => { if (key.endsWith('/state.json')) throw statusError(403); return put(key, options); };
  await rejects(f, 'TRANSPORT');
  assert.equal(f.objects.has(`state/${generation}/archive.json`), true);
  assert.equal(f.objects.has(`state/${generation}/manifest.json`), false);
  await rejects(f, 'GENERATION_EXISTS');
});
test('transient upload retries only with create-if-absent', async () => {
  const f = fixture(); const put = f.storage.putObject; let attempts = 0;
  f.storage.putObject = async (...args) => { if (++attempts === 1) throw statusError(503); return put(...args); };
  assert.equal((await persist(f)).ok, true); assert.equal(attempts, 5); preserved(f);
});
test('lost upload acknowledgement accepts only an exact existing retry object', async () => {
  const f = fixture(); const put = f.storage.putObject; let first = true;
  f.storage.putObject = async (...args) => { const result = await put(...args); if (first) { first = false; throw statusError(503); } return result; };
  assert.equal((await persist(f)).ok, true); preserved(f);
});
test('uncertain retry with conflicting bytes fails integrity verification', async () => {
  const f = fixture(); const put = f.storage.putObject; let first = true;
  f.storage.putObject = async (key, options) => { if (first) { first = false; f.objects.set(key, Buffer.alloc(options.bytes.length, 0)); throw statusError(503); } return put(key, options); };
  await rejects(f, 'INTEGRITY'); assert.equal(f.objects.has(`state/${generation}/manifest.json`), false);
});
for (const kind of ['corrupt', 'missing', 'truncated', 'error']) test(`readback rejects ${kind}`, async () => {
  const f = fixture(); const get = f.storage.getObject;
  f.storage.getObject = async key => {
    if (kind === 'missing') throw statusError(404);
    if (kind === 'error') throw statusError(403);
    const response = await get(key);
    const size = response.contentLength;
    response.body = Readable.from([Buffer.alloc(kind === 'truncated' ? size - 1 : size)]);
    return response;
  };
  await rejects(f, { corrupt: 'INTEGRITY', missing: 'MISSING_OBJECT', truncated: 'TRUNCATED', error: 'TRANSPORT' }[kind]);
  assert.equal(f.objects.has(`state/${generation}/manifest.json`), false);
});
test('missing condition acknowledgement is never success', async () => {
  const f = fixture(); const put = f.storage.putObject;
  f.storage.putObject = async (...args) => { await put(...args); return {}; };
  await rejects(f, 'CONDITION');
});
test('retry exhaustion is bounded and diagnostics are sanitized', async () => {
  const f = fixture(); let attempts = 0;
  f.storage.putObject = async () => { attempts++; throw statusError(503); };
  await rejects(f, 'TRANSPORT'); assert.equal(attempts, 3);
});
test('abort before work performs no storage operations', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  await rejects(f, 'ABORTED', { signal: controller.signal }); assert.deepEqual(f.calls, []);
});
test('interruption after an upload prevents further objects and retains orphan evidence', async () => {
  const f = fixture(); const controller = new AbortController(); const put = f.storage.putObject;
  f.storage.putObject = async (...args) => { const result = await put(...args); controller.abort(); return result; };
  await rejects(f, 'ABORTED', { signal: controller.signal });
  assert.equal([...f.objects.keys()].filter(k => k.startsWith(`state/${generation}/`)).length, 1);
});
test('upload timeout cannot select a generation even if a late operation ignores abort', async () => {
  const f = fixture(); let finish;
  f.storage.putObject = (key, { bytes }) => new Promise(resolve => { finish = () => { f.objects.set(key, Buffer.from(bytes)); resolve({ conditionApplied: '*' }); }; });
  await rejects(f, 'TIMEOUT', { config: config({ timeoutMs: 10 }) });
  finish(); await Promise.resolve(); preserved(f);
  assert.equal(f.objects.has(`state/${generation}/manifest.json`), false);
});
for (const kind of ['extra', 'duplicate', 'missing']) test(`final inventory rejects ${kind} keys`, async () => {
  const f = fixture(); const list = f.storage.listObjects; let reads = 0;
  f.storage.listObjects = async (...args) => { const keys = await list(...args); if (++reads === 2) {
    if (kind === 'extra') keys.push(`state/${generation}/extra.json`);
    if (kind === 'duplicate') keys.push(keys[0]);
    if (kind === 'missing') keys.pop();
  } return keys; };
  await rejects(f, 'OBJECT_SET');
});
test('final readback catches corruption after initial object verification', async () => {
  const f = fixture(); const get = f.storage.getObject; let reads = 0;
  f.storage.getObject = async key => { if (++reads === 5) f.objects.set(key, Buffer.alloc(f.objects.get(key).length)); return get(key); };
  await rejects(f, 'INTEGRITY');
});
test('caller mutation during async validation cannot change uploaded bytes', async () => {
  const f = fixture(); const expected = Buffer.from(f.payloads['archive.json']);
  const pending = persist(f); f.payloads['archive.json'].fill(0);
  assert.equal((await pending).ok, true); assert.deepEqual(f.objects.get(`state/${generation}/archive.json`), expected); preserved(f);
});
test('manifest readback corruption cannot produce a prepared generation', async () => {
  const f = fixture(); const get = f.storage.getObject;
  f.storage.getObject = async key => {
    const response = await get(key);
    if (key.endsWith('/manifest.json')) response.body = Readable.from([Buffer.alloc(response.contentLength)]);
    return response;
  };
  await rejects(f, 'INTEGRITY');
  assert.equal(f.objects.has(`state/${generation}/manifest.json`), true);
});
test('wrong approved target and repository are rejected without storage calls', async () => {
  const f = fixture();
  await rejects(f, 'CONFIG', { config: config({ repository: 'wrong/repository' }) });
  await rejects(f, 'CONFIG', { config: config({ approvedTarget: { accountId: 'b'.repeat(32) } }) });
  assert.deepEqual(f.calls, []);
});
test('malformed inventory fails before writes', async () => {
  const f = fixture(); f.storage.listObjects = async () => [null];
  await rejects(f, 'OBJECT_SET'); assert.equal(f.calls.some(([op]) => op === 'put'), false);
});
test('two concurrent writers cannot overwrite each other or select a pointer', async () => {
  const f = fixture();
  const list = f.storage.listObjects; const waiting = []; let listings = 0;
  f.storage.listObjects = async (...args) => {
    const keys = await list(...args);
    if (++listings > 2) return keys;
    return new Promise(resolve => {
      waiting.push(() => resolve(keys));
      if (waiting.length === 2) waiting.forEach(release => release());
    });
  };
  const results = await Promise.all([persist(f), persist(f)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.find(result => !result.ok).error.code, 'IMMUTABLE_CONFLICT');
  preserved(f);
});
