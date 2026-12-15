import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import util from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { restoreSnapshot } from './restore.mjs';
import { LIMITS, REPOSITORY, REF, validateConfig } from './config.mjs';
import { PAYLOADS, strictJSON, sha256, validatePointer, validateManifest } from './contracts.mjs';
import { createTransport, readObject, boundedOperation } from './client.mjs';

const generation = 'generation-11111111-1111-4111-8111-111111111111';
const revision = '22222222-2222-4222-8222-222222222222';
const now = '2026-10-26T01:00:00.000Z';
const stamp = '2026-10-19T04:00:00.000Z';
const channel = `UC${'T'.repeat(22)}`;
// Synthetic identity: no test requires a particular repository HEAD or checkout mode.
const commit = '1'.repeat(40);
function testGitIdentity({ head = commit, ref = REF, remote = `https://github.com/${REPOSITORY}.git` } = {}) {
  return async (command, args) => {
    assert.equal(command, 'git');
    const key = args.join(' ');
    if (key === 'rev-parse HEAD') return { stdout: `${head}\n` };
    if (key === 'symbolic-ref HEAD') {
      if (ref === null) throw new Error('TEST ONLY detached identity');
      return { stdout: `${ref}\n` };
    }
    if (key === 'remote get-url origin') return { stdout: `${remote}\n` };
    assert.fail(`Unexpected Git query: ${key}`);
  };
}
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
function configuration(extra = {}) {
  const target = { accountId: 'a'.repeat(32), bucket: 'test-only-private-uat',
    jurisdiction: 'default', channelId: channel };
  return { repository: REPOSITORY, ref: REF, commit, expectedCommit: commit,
    ...target, approvedTarget: target,
    credentials: { accessKeyId: 'TESTONLYNOTREAL000', secretAccessKey: 'TESTONLYNOTREAL'.repeat(4) },
    timeoutMs: 1000, maxRetries: 0, ...extra };
}
function fixture() {
  const docs = {
    'archive.json': { entries: [], lastSuccessfulCheckAt: stamp },
    'state.json': { status: 'OFFLINE', lastSuccessfulCheckAt: stamp },
    'metadata.json': { channel: { id: channel, title: 'TEST ONLY', uploadsPlaylistId: `UU${channel.slice(2)}` },
      sources: [], backfill: { nextPageToken: 'TEST_ONLY_CHECKPOINT' } }
  };
  const objects = new Map();
  let pointer; let manifest;
  function rebuild() {
    manifest = { formatVersion: 1, generation, channelId: channel, files: {} };
    for (const name of PAYLOADS) {
      const bytes = encode(docs[name]);
      objects.set(`state/${generation}/${name}`, bytes);
      manifest.files[name] = { byteLength: bytes.length, sha256: sha256(bytes) };
    }
    sealManifest();
  }
  function sealManifest() {
    const bytes = encode(manifest);
    objects.set(`state/${generation}/manifest.json`, bytes);
    pointer = { formatVersion: 1, generation, manifestSha256: sha256(bytes), revision };
    objects.set('state/current.json', encode(pointer));
  }
  const calls = []; const conditions = []; let pointerReads = 0;
  const transport = {
    async getObject(key, { ifMatch } = {}) {
      calls.push(['get', key]);
      conditions.push({ key, ifMatch });
      if (key === 'state/current.json') pointerReads++;
      if (!objects.has(key)) throw Object.assign(new Error('private secret'), { name: 'NoSuchKey' });
      if (ifMatch !== undefined && ifMatch !== '"opaque-not-a-digest"') {
        throw Object.assign(new Error('precondition failed'), { $metadata: { httpStatusCode: 412 } });
      }
      const bytes = objects.get(key);
      return { body: Readable.from([bytes]), contentLength: bytes.length, etag: '"opaque-not-a-digest"',
        conditionApplied: ifMatch };
    },
    async listObjects(prefix) { calls.push(['list', prefix]); return [...objects.keys()].filter(key => key.startsWith(prefix)); }
  };
  rebuild();
  return { docs, objects, transport, calls, conditions, rebuild, sealManifest,
    get pointer() { return pointer; }, get manifest() { return manifest; }, get pointerReads() { return pointerReads; } };
}
async function restore(f, extra = {}) {
  return restoreSnapshot({ config: configuration(), transport: f.transport, clock: () => now,
    targetIO: testGitIdentity(), ...extra });
}
async function rejected(f, code, extra = {}, { calls, writes = code === 'BASE_CHANGED' ? 4 : 0,
  workspaceCreated = !['TARGET', 'CONFIG', 'ABORTED'].includes(code) } = {}) {
  assert.equal(typeof code, 'string', 'Each rejection must identify its expected error code');
  let workspace; const opened = []; const baseIO = extra.io || fs;
  const io = { ...baseIO,
    async mkdtemp(prefix) { workspace = await baseIO.mkdtemp(prefix); return workspace; },
    async open(path, ...args) { opened.push(path); return baseIO.open(path, ...args); }
  };
  const callStart = f.calls.length;
  const result = await restore(f, { ...extra, io });
  if (result.ok) { await result.dispose(); assert.fail('unexpected restore success'); }
  assert.deepEqual(result.error, { code });
  assert.equal(result.cleanupError, undefined);
  assert.equal(Boolean(workspace), workspaceCreated, 'Unexpected workspace creation stage');
  assert.equal(opened.length, writes, 'Unexpected materialization stage');
  if (calls !== undefined) assert.equal(f.calls.length - callStart, calls, 'Unexpected subsequent remote operation');
  assert.ok(f.calls.every(([operation]) => ['get', 'list'].includes(operation)), 'No remote writes');
  if (workspace) await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
  return result;
}

test('valid restoration preserves exact bytes, checkpoint and opaque base identity', async () => {
  const f = fixture();
  const result = await restore(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  try {
    assert.deepEqual(result.snapshot.archive, f.docs['archive.json']);
    assert.deepEqual(result.snapshot.state, f.docs['state.json']);
    assert.equal(result.snapshot.backfill.nextPageToken, 'TEST_ONLY_CHECKPOINT');
    assert.deepEqual(result.base, { generation, revision, etag: '"opaque-not-a-digest"', manifestSha256: f.pointer.manifestSha256 });
    for (const name of PAYLOADS) assert.deepEqual(await fs.readFile(join(result.workspace, generation, name)), f.objects.get(`state/${generation}/${name}`));
    assert.equal(f.pointerReads, 2);
    assert.deepEqual(f.conditions.filter(({ ifMatch }) => ifMatch !== undefined),
      [{ key: 'state/current.json', ifMatch: result.base.etag }]);
    assert.ok(f.calls.every(([operation]) => ['get', 'list'].includes(operation)));
  } finally { await result.dispose(); }
  await assert.rejects(fs.stat(result.workspace), { code: 'ENOENT' });
  await result.dispose();
});

for (const [name, mutate] of [
  ['unsupported version', p => { p.formatVersion = 2; }],
  ['unknown property', p => { p.extra = true; }],
  ['missing field', p => { delete p.revision; }],
  ['invalid revision', p => { p.revision = 'not-a-uuid'; }],
  ['coerced revision', p => { p.revision = [revision]; }],
  ['coerced digest', p => { p.manifestSha256 = [p.manifestSha256]; }],
  ['invalid generation', p => { p.generation = 'generation-../../escape'; }],
  ['invalid digest', p => { p.manifestSha256 = 'F'.repeat(64); }],
  ['null previous', p => { p.previous = null; }],
  ['malformed previous', p => { p.previous = { generation }; }]
]) test(`pointer rejects ${name}`, async () => {
  const f = fixture(); mutate(f.pointer); f.objects.set('state/current.json', encode(f.pointer));
  const structural = ['unknown property', 'missing field', 'null previous', 'malformed previous'].includes(name);
  await rejected(f, structural ? 'CONTRACT' : 'POINTER', {}, { calls: 1 });
});
test('missing pointer fails closed', async () => {
  const f = fixture(); f.objects.delete('state/current.json'); await rejected(f, 'MISSING_OBJECT', {}, { calls: 1 });
});

for (const [name, mutate] of [
  ['unsupported version', m => { m.formatVersion = 2; }],
  ['unknown property', m => { m.extra = 1; }],
  ['missing field', m => { delete m.channelId; }],
  ['generation mismatch', m => { m.generation = `generation-${revision}`; }],
  ['wrong channel', m => { m.channelId = `UC${'X'.repeat(22)}`; }],
  ['missing payload', m => { delete m.files['state.json']; }],
  ['extra payload', m => { m.files['evil.json'] = m.files['state.json']; }],
  ['unknown entry field', m => { m.files['state.json'].extra = 1; }],
  ['invalid length', m => { m.files['state.json'].byteLength = 1.1; }],
  ['invalid hash', m => { m.files['state.json'].sha256 = 'bad'; }]
]) test(`manifest rejects ${name}`, async () => {
  const f = fixture(); mutate(f.manifest); f.sealManifest();
  const structural = ['unknown property', 'missing field', 'missing payload', 'extra payload', 'unknown entry field'].includes(name);
  await rejected(f, structural ? 'CONTRACT' : 'MANIFEST', {}, { calls: 2 });
});

for (const [name, bytes, code] of [
  ['duplicate', Buffer.from('{"a":1,"a":2}'), 'DUPLICATE_KEY'],
  ['escaped duplicate', Buffer.from('{"a":1,"\\u0061":2}'), 'DUPLICATE_KEY'],
  ['nested duplicate in array', Buffer.from('[{"a":1,"a":2}]'), 'DUPLICATE_KEY'],
  ['invalid UTF8', Buffer.from([0xc3, 0x28]), 'JSON'],
  ['BOM', Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), 'JSON'],
  ['comments', Buffer.from('{/*no*/"a":1}'), 'JSON'],
  ['trailing comma', Buffer.from('{"a":1,}'), 'JSON'],
  ['array trailing comma', Buffer.from('[1,]'), 'JSON'],
  ['truncated JSON', Buffer.from('{"a":'), 'JSON'],
  ['empty document', Buffer.from(''), 'JSON'],
  ['multiple roots', Buffer.from('{}{}'), 'JSON'],
  ['excess depth', Buffer.from('['.repeat(17) + '0' + ']'.repeat(17)), 'DEPTH']
]) test(`strict JSON rejects ${name}`, () => {
  assert.throws(() => strictJSON(bytes, 8192), { code });
});
test('strict JSON accepts independent keys, braces in strings and boundary nesting', () => {
  assert.deepEqual(strictJSON(Buffer.from('[{"a":"{[\\\""},{"a":2}]'), 8192), [{ a: '{["' }, { a: 2 }]);
  assert.doesNotThrow(() => strictJSON(Buffer.from('['.repeat(16) + '0' + ']'.repeat(16)), 8192));
  assert.throws(() => strictJSON(Buffer.alloc(8193), 8192), { code: 'SIZE' });
});

for (const name of ['archive.json', 'state.json', 'metadata.json', 'manifest.json']) {
  test(`exact-byte digest rejects modified ${name}`, async () => {
    const f = fixture(); const key = `state/${generation}/${name}`;
    f.objects.set(key, Buffer.concat([f.objects.get(key), Buffer.from(' ')]));
    const calls = name === 'manifest.json' ? 2 : 4 + PAYLOADS.indexOf(name);
    await rejected(f, name === 'manifest.json' ? 'INTEGRITY' : 'SIZE', {}, { calls });
  });
}
test('same-length hash corruption fails', async () => {
  const f = fixture(); const key = `state/${generation}/archive.json`;
  const bytes = Buffer.from(f.objects.get(key)); bytes[1] = 32; f.objects.set(key, bytes);
  await rejected(f, 'INTEGRITY', {}, { calls: 4 });
});
test('manifest wrong exact length fails', async () => {
  const f = fixture(); f.manifest.files['archive.json'].byteLength++; f.sealManifest(); await rejected(f, 'INTEGRITY', {}, { calls: 4 });
});
for (const change of ['missing', 'extra', 'duplicate']) test(`${change} generation object rejected`, async () => {
  const f = fixture();
  if (change === 'missing') f.objects.delete(`state/${generation}/state.json`);
  if (change === 'extra') f.objects.set(`state/${generation}/evil.json`, Buffer.from('{}'));
  if (change === 'duplicate') {
    const list = f.transport.listObjects;
    f.transport.listObjects = async (...args) => { const keys = await list(...args); return [...keys, keys[0]]; };
  }
  await rejected(f, 'OBJECT_SET', {}, { calls: 3 });
});
test('aggregate size rejected before payload fetching', async () => {
  const f = fixture(); await rejected(f, 'SIZE', { config: configuration({ limits: { aggregate: 100 } }) }, { calls: 2 });
  assert.equal(f.calls.filter(([, key]) => key.endsWith('/archive.json')).length, 0);
});

test('complete-generation production boundary includes actual manifest bytes without large allocations', () => {
  const f = fixture(); const config = validateConfig(configuration());
  const lengths = [LIMITS.payload, LIMITS.aggregate - LIMITS.manifest - LIMITS.payload - 1, 1];
  PAYLOADS.forEach((name, index) => { f.manifest.files[name].byteLength = lengths[index]; });
  const encoded = encode(f.manifest);
  const actualManifest = Buffer.concat([encoded, Buffer.alloc(LIMITS.manifest - encoded.length, 32)]);
  const manifest = strictJSON(actualManifest, LIMITS.manifest);
  assert.equal(actualManifest.length + lengths.reduce((sum, length) => sum + length, 0), LIMITS.aggregate);
  assert.doesNotThrow(() => validateManifest(manifest, f.pointer, config, actualManifest.length));
  manifest.files['metadata.json'].byteLength++;
  assert.throws(() => validateManifest(manifest, f.pointer, config, actualManifest.length), { code: 'SIZE' });
});

test('generation budget excludes pointer and accepts exact actual-byte boundary', async () => {
  const f = fixture();
  const aggregate = f.objects.get(`state/${generation}/manifest.json`).length +
    PAYLOADS.reduce((sum, name) => sum + f.objects.get(`state/${generation}/${name}`).length, 0);
  const result = await restore(f, { config: configuration({ limits: { aggregate } }) });
  assert.equal(result.ok, true);
  try { assert.ok(aggregate + f.objects.get('state/current.json').length > aggregate); }
  finally { await result.dispose(); }
});

test('one byte over complete-generation budget fails before listing or fetching payloads', async () => {
  const f = fixture();
  const aggregate = f.objects.get(`state/${generation}/manifest.json`).length +
    PAYLOADS.reduce((sum, name) => sum + f.manifest.files[name].byteLength, 0) - 1;
  await rejected(f, 'SIZE', { config: configuration({ limits: { aggregate } }) }, { calls: 2 });
});

test('oversized actual manifest is rejected independently of generation budget', async () => {
  const f = fixture(); const bytes = Buffer.alloc(LIMITS.manifest + 1, 32);
  f.objects.set(`state/${generation}/manifest.json`, bytes);
  f.pointer.manifestSha256 = sha256(bytes); f.objects.set('state/current.json', encode(f.pointer));
  await rejected(f, 'SIZE', {}, { calls: 2 });
});

test('manifest size accounting rejects missing, unsafe and out-of-range byte lengths', () => {
  const f = fixture(); const config = validateConfig(configuration());
  for (const length of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, LIMITS.manifest + 1]) {
    assert.throws(() => validateManifest(f.manifest, f.pointer, config, length), { code: 'SIZE' });
  }
  for (const length of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, LIMITS.payload + 1]) {
    f.manifest.files['archive.json'].byteLength = length;
    assert.throws(() => validateManifest(f.manifest, f.pointer, config, 1), { code: 'MANIFEST' });
  }
});

test('payload larger than its declared length is rejected before materialization', async () => {
  const f = fixture(); f.manifest.files['archive.json'].byteLength--; f.sealManifest();
  await rejected(f, 'SIZE', {}, { calls: 4 });
});

for (const field of ['generation', 'revision', 'etag']) test(`concurrent ${field} change fails BASE_CHANGED`, async () => {
  const f = fixture(); const get = f.transport.getObject;
  f.transport.getObject = async (...args) => {
    const response = await get(...args);
    if (args[0] === 'state/current.json' && f.pointerReads === 2) {
      if (field === 'etag') response.etag = '"different"';
      else {
        const changed = { ...f.pointer, [field]: field === 'generation' ? `generation-${revision}` : '33333333-3333-4333-8333-333333333333' };
        const bytes = encode(changed); response.body = Readable.from([bytes]); response.contentLength = bytes.length;
      }
    }
    return response;
  };
  await rejected(f, 'BASE_CHANGED', {}, { calls: 7 });
});

for (const [name, mutate] of [
  ['unknown state field', d => { d['state.json'].extra = 1; }],
  ['unknown metadata field', d => { d['metadata.json'].extra = 1; }],
  ['wrong metadata identity', d => { d['metadata.json'].channel.id = `UC${'X'.repeat(22)}`; }],
  ['wrong playlist', d => { d['metadata.json'].channel.uploadsPlaylistId = 'WRONG_PLAYLIST'; }],
  ['null checkpoint object', d => { d['metadata.json'].backfill = null; }],
  ['empty checkpoint', d => { d['metadata.json'].backfill.nextPageToken = ''; }],
  ['timestamp mismatch', d => { d['state.json'].lastSuccessfulCheckAt = '2026-10-18T04:00:00Z'; }],
  ['future timestamps', d => { d['state.json'].lastSuccessfulCheckAt = d['archive.json'].lastSuccessfulCheckAt = '2030-01-01T00:00:00Z'; }],
  ['future source checkpoint', d => { d['metadata.json'].sources.push({ videoId: 'TEST_ONLY01', classification: 'UPLOADED', observedAt: '2030-01-01T00:00:00Z' }); }],
  ['invalid LIVE', d => { d['state.json'].status = 'LIVE'; }],
  ['invalid STALE arithmetic', d => { d['state.json'] = { status: 'STALE', lastSuccessfulCheckAt: stamp, previousStatus: 'OFFLINE', reason: 'AGE_EXCEEDED', freshness: { evaluatedAt: now, ageSeconds: 1, policy: { maxAgeSeconds: 60 } } }; }]
]) test(`Step 3/4 rejects ${name}`, async () => {
  const f = fixture(); mutate(f.docs); f.rebuild();
  const codes = { 'unknown metadata field': 'CONTRACT', 'wrong metadata identity': 'IDENTITY',
    'wrong playlist': 'IDENTITY', 'null checkpoint object': 'CONTRACT',
    'timestamp mismatch': 'TIMESTAMP', 'future timestamps': 'TIMESTAMP', 'future source checkpoint': 'TIMESTAMP' };
  await rejected(f, codes[name] || 'SNAPSHOT', {}, { calls: 6 });
});
test('historical archive and candidate fields survive without freshness rewriting', async () => {
  const f = fixture();
  const entry = { videoId: 'TEST_ONLY01', title: 'Old preaching', thumbnailUrl: 'https://example.invalid/test.jpg',
    watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01', publishedAt: '2020-01-01T00:00:00Z', speaker: 'Test speaker' };
  f.docs['archive.json'].entries = [entry];
  f.docs['metadata.json'].sources = [{ videoId: entry.videoId, classification: 'UNAVAILABLE', observedAt: stamp, archiveApproved: true, metadata: entry }];
  f.rebuild(); const result = await restore(f); assert.equal(result.ok, true);
  try { assert.deepEqual(result.snapshot.archive.entries, [entry]); assert.equal(result.snapshot.state.status, 'OFFLINE'); }
  finally { await result.dispose(); }
});

test('failure cleans workspace and never writes local pointer or repository', async () => {
  const f = fixture(); f.objects.delete('state/current.json'); const writes = []; let workspace;
  const io = { ...fs, async mkdtemp(prefix) { workspace = await fs.mkdtemp(prefix); return workspace; },
    async open(path, ...args) { writes.push(path); return fs.open(path, ...args); } };
  await rejected(f, 'MISSING_OBJECT', { io }, { calls: 1 }); assert.deepEqual(writes, []);
  await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
});
test('partial materialization failure cleans workspace before pointer exists', async () => {
  const f = fixture(); let workspace; const opened = [];
  const io = { ...fs, async mkdtemp(prefix) { workspace = await fs.mkdtemp(prefix); return workspace; },
    async open(path, ...args) { opened.push(path); if (path.endsWith('state.json')) throw new Error('TEST_ONLY_SECRET'); return fs.open(path, ...args); } };
  const result = await rejected(f, 'RESTORE', { io }, { calls: 6, writes: 2 });
  assert.equal(opened.some(path => path.endsWith('current.json')), false);
  assert.equal(JSON.stringify(result).includes('TEST_ONLY_SECRET'), false);
  await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
});
test('junction escape in generation directory is rejected without touching external data', async () => {
  const f = fixture(); const outside = await fs.mkdtemp(join(tmpdir(), 'vca-r2-test-outside-'));
  await fs.writeFile(join(outside, 'sentinel'), 'untouched');
  const io = { ...fs, async mkdir(path) { await fs.symlink(outside, path, process.platform === 'win32' ? 'junction' : 'dir'); } };
  try {
    await rejected(f, 'WORKSPACE', { io }, { calls: 6 });
    assert.equal(await fs.readFile(join(outside, 'sentinel'), 'utf8'), 'untouched');
    assert.deepEqual(await fs.readdir(outside), ['sentinel']);
  } finally { await fs.rm(outside, { recursive: true }); }
});
test('abort before work, timeout and transport credential redaction', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  await rejected(f, 'ABORTED', { signal: controller.signal }, { calls: 0 }); assert.deepEqual(f.calls, []);
  f.transport.getObject = () => new Promise(() => {});
  await rejected(f, 'TIMEOUT', { config: configuration({ timeoutMs: 10 }) }, { calls: 0 });
  f.transport.getObject = async () => { throw new Error('TESTONLYNOTREAL'); };
  const result = await rejected(f, 'TRANSPORT', {}, { calls: 0 }); assert.equal(JSON.stringify(result).includes('TESTONLYNOTREAL'), false);
});
test('abort while streaming destroys body', async () => {
  const controller = new AbortController(); let destroyed = false;
  const body = new Readable({ read() {}, destroy(error, callback) { destroyed = true; callback(error); } });
  const transport = { async getObject() { setTimeout(() => controller.abort(), 10); return { contentLength: 10, body }; } };
  await assert.rejects(readObject(transport, 'state/current.json', 8192, validateConfig(configuration()), controller.signal), { code: 'ABORTED' });
  assert.equal(destroyed, true);
});
test('truncated stream rejected', async () => {
  const transport = { async getObject() { return { body: Readable.from([Buffer.from('{}')]), contentLength: 5 }; } };
  await assert.rejects(readObject(transport, 'state/current.json', 8192, validateConfig(configuration())), { code: 'TRUNCATED' });
});
test('retry budget is bounded and permanent failures are not retried', async () => {
  const config = validateConfig(configuration({ maxRetries: 2 })); let attempts = 0;
  await assert.rejects(boundedOperation(async () => { attempts++; throw Object.assign(new Error('secret'), { $metadata: { httpStatusCode: 503 } }); }, config), { code: 'TRANSPORT' });
  assert.equal(attempts, 3); attempts = 0;
  await assert.rejects(boundedOperation(async () => { attempts++; throw new Error('secret'); }, config), { code: 'TRANSPORT' });
  assert.equal(attempts, 1);
});
test('config rejects target substitution, missing credentials, endpoint override and enlarged limits', () => {
  for (const extra of [{ repository: 'production/repo' }, { ref: 'refs/heads/main' }, { commit: 'f'.repeat(40) },
    { accountId: 'b'.repeat(32) }, { credentials: undefined }, { endpoint: 'https://example.invalid' },
    { limits: { payload: LIMITS.payload + 1 } }, { jurisdiction: 'unknown' }, { maxRetries: 4 }]) {
    assert.throws(() => validateConfig(configuration(extra)), { code: 'CONFIG' });
  }
  assert.equal(JSON.stringify(validateConfig(configuration())).includes('TESTONLYNOTREAL'), false);
});
test('SDK transport exposes only reads and uses explicitly injected request handler', async () => {
  let calls = 0;
  const transport = createTransport(configuration(), { requestHandler: {
    async handle(request) { calls++; assert.equal(request.method, 'GET'); assert.ok(request.hostname.endsWith('.r2.cloudflarestorage.com')); throw new Error('mock only'); }, destroy() {}
  } });
  try {
    assert.deepEqual(Object.keys(transport).sort(), ['close', 'getObject', 'listObjects']);
    await assert.rejects(readObject(transport, 'state/current.json', 8192,
      validateConfig(configuration())), { code: 'TRANSPORT' }); assert.equal(calls, 1);
    await assert.rejects(transport.getObject('state/../../escape', {}), { code: 'KEY' }); assert.equal(calls, 1);
  } finally { transport.close(); }
});

test('SDK successful conditional GET sends the original opaque IfMatch header', async () => {
  const etag = '"Opaque+Case/=not-a-digest"'; const conditions = [];
  const config = validateConfig(configuration());
  const transport = createTransport(configuration(), { requestHandler: {
    async handle(request) {
      assert.equal(request.method, 'GET');
      conditions.push(request.headers['if-match']);
      return { response: { statusCode: 200, headers: { 'content-length': '2', etag },
        body: Readable.from([Buffer.from('{}')]) } };
    }, destroy() {}
  } });
  try {
    const initial = await readObject(transport, 'state/current.json', LIMITS.pointer, config);
    const final = await readObject(transport, 'state/current.json', LIMITS.pointer, config,
      undefined, { ifMatch: initial.etag });
    assert.deepEqual(conditions, [undefined, etag]);
    assert.equal(final.etag, etag); assert.deepEqual(final.bytes, initial.bytes);
  } finally { transport.close(); }
});

test('SDK HTTP 412 maps to BASE_CHANGED without retry or unconditional fallback', async () => {
  const etag = '"opaque-not-a-digest"'; const conditions = [];
  const transport = createTransport(configuration(), { requestHandler: {
    async handle(request) {
      conditions.push(request.headers['if-match']);
      return { response: { statusCode: 412, headers: { 'content-type': 'application/xml' },
        body: Readable.from([Buffer.from('<Error><Code>PreconditionFailed</Code></Error>')]) } };
    }, destroy() {}
  } });
  try {
    await assert.rejects(readObject(transport, 'state/current.json', LIMITS.pointer,
      validateConfig(configuration({ maxRetries: 2 })), undefined, { ifMatch: etag }), { code: 'BASE_CHANGED' });
    assert.deepEqual(conditions, [etag]);
  } finally { transport.close(); }
});

test('final pointer HTTP 412 cleans materialized workspace without fallback', async () => {
  const f = fixture(); const get = f.transport.getObject;
  f.transport.getObject = async (...args) => {
    const response = await get(...args);
    if (args[0] === 'state/current.json' && f.pointerReads === 2) {
      response.body.destroy();
      throw Object.assign(new Error('TEST ONLY precondition'), { $metadata: { httpStatusCode: 412 } });
    }
    return response;
  };
  await rejected(f, 'BASE_CHANGED', { config: configuration({ maxRetries: 2 }) }, { calls: 7 });
  assert.deepEqual(f.conditions.filter(({ ifMatch }) => ifMatch !== undefined),
    [{ key: 'state/current.json', ifMatch: '"opaque-not-a-digest"' }]);
});

for (const conditionApplied of [undefined, '"substituted"']) {
  test(`unacknowledged or substituted conditional read fails closed (${conditionApplied})`, async () => {
    const f = fixture(); const get = f.transport.getObject;
    f.transport.getObject = async (...args) => {
      const response = await get(...args);
      if (args[1]?.ifMatch !== undefined) response.conditionApplied = conditionApplied;
      return response;
    };
    await rejected(f, 'BASE_CHANGED', {}, { calls: 7 });
    assert.equal(f.pointerReads, 2, 'No silent unconditional fallback');
  });
}

test('unsupported final condition fails closed without unconditional fallback', async () => {
  const f = fixture(); const get = f.transport.getObject;
  f.transport.getObject = async (...args) => {
    const response = await get(...args);
    if (args[1]?.ifMatch !== undefined) {
      response.body.destroy();
      throw Object.assign(new Error('TEST ONLY unsupported'), { $metadata: { httpStatusCode: 501 } });
    }
    return response;
  };
  await rejected(f, 'TRANSPORT', { config: configuration({ maxRetries: 2 }) }, { calls: 7, writes: 4 });
  assert.equal(f.pointerReads, 2);
});

test('transient final read retries preserve the identical IfMatch condition', async () => {
  const f = fixture(); const get = f.transport.getObject;
  f.transport.getObject = async (...args) => {
    const response = await get(...args);
    if (args[0] === 'state/current.json' && f.pointerReads === 2) {
      response.body.destroy();
      throw Object.assign(new Error('TEST ONLY transient'), { $metadata: { httpStatusCode: 503 } });
    }
    return response;
  };
  const result = await restore(f, { config: configuration({ maxRetries: 1 }) });
  assert.equal(result.ok, true);
  try {
    assert.deepEqual(f.conditions.filter(({ ifMatch }) => ifMatch !== undefined),
      Array.from({ length: 2 }, () => ({ key: 'state/current.json', ifMatch: result.base.etag })));
    assert.equal(f.pointerReads, 3);
  } finally { await result.dispose(); }
});

for (const failure of ['TIMEOUT', 'ABORTED']) test(`conditional final read preserves ${failure} and cleanup`, async () => {
  const f = fixture(); const get = f.transport.getObject; const controller = new AbortController();
  f.transport.getObject = async (...args) => {
    const response = await get(...args);
    if (args[1]?.ifMatch !== undefined) {
      response.body.destroy();
      if (failure === 'ABORTED') controller.abort();
      return new Promise(() => {});
    }
    return response;
  };
  await rejected(f, failure, { signal: controller.signal,
    config: configuration({ timeoutMs: 100, maxRetries: 2 }) },
  { calls: 7, writes: 4, workspaceCreated: true });
  assert.equal(f.pointerReads, 2);
});
test('direct contract helpers reject null and prototype-looking field names', () => {
  assert.throws(() => validatePointer(null), { code: 'CONTRACT' });
  assert.throws(() => validateManifest(null, {}, validateConfig(configuration())), { code: 'CONTRACT' });
  assert.throws(() => validatePointer(strictJSON(Buffer.from('{"__proto__":{},"formatVersion":1}'), 8192)), { code: 'CONTRACT' });
});

test('imports perform no network operations when network entrypoints are forbidden', async t => {
  let calls = 0;
  const forbidden = () => { calls++; throw new Error('Unexpected side effect'); };
  t.mock.method(http, 'request', forbidden);
  t.mock.method(https, 'request', forbidden);
  t.mock.method(net, 'connect', forbidden);
  t.mock.method(globalThis, 'fetch', forbidden);
  for (const name of ['config', 'client', 'contracts', 'restore']) await import(`./${name}.mjs?import-safety`);
  assert.equal(calls, 0);
});
test('body timeout covers stalled stream and destroys it', async () => {
  const body = new Readable({ read() {} });
  const remote = { async getObject() { return { body, contentLength: 2 }; } };
  await assert.rejects(readObject(remote, 'state/current.json', 8192, validateConfig(configuration({ timeoutMs: 10 }))), { code: 'TIMEOUT' });
  assert.equal(body.destroyed, true);
});
test('streaming cap rejects untrusted content length and oversized incoming chunks', async () => {
  const config = validateConfig(configuration());
  for (const contentLength of [8193, undefined, -1, 0]) {
    const remote = { async getObject() { return { body: Readable.from([Buffer.alloc(8193)]), contentLength }; } };
    await assert.rejects(readObject(remote, 'state/current.json', 8192, config), { code: 'SIZE' });
  }
});
test('valid previous pointer is preserved without following or fetching it', async () => {
  const f = fixture(); f.pointer.previous = { generation: `generation-${revision}`, manifestSha256: 'a'.repeat(64) };
  f.objects.set('state/current.json', encode(f.pointer));
  const result = await restore(f); assert.equal(result.ok, true);
  try { assert.equal(f.calls.some(([, key]) => key.includes(`generation-${revision}`)), false); }
  finally { await result.dispose(); }
});
for (const status of ['LIVE', 'STALE']) test(`valid historical ${status} contract is preserved`, async () => {
  const f = fixture();
  const livestream = { videoId: 'TEST_ONLY01', title: 'TEST ONLY',
    thumbnailUrl: 'https://example.invalid/image.jpg', watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01', actualStartAt: '2026-10-19T03:00:00Z' };
  f.docs['state.json'] = status === 'LIVE' ? { status, lastSuccessfulCheckAt: stamp, livestream } : {
    status, lastSuccessfulCheckAt: stamp, previousStatus: 'LIVE', lastKnownLivestream: livestream,
    reason: 'AGE_EXCEEDED', freshness: { evaluatedAt: now,
      ageSeconds: (Date.parse(now) - Date.parse(stamp)) / 1000, policy: { maxAgeSeconds: 60 } }
  };
  f.rebuild(); const result = await restore(f); assert.equal(result.ok, true);
  try { assert.deepEqual(result.snapshot.state, f.docs['state.json']); }
  finally { await result.dispose(); }
});
test('execution target fails before any remote request for wrong expected commit', async () => {
  const f = fixture();
  await rejected(f, 'TARGET', { config: configuration({ commit: 'f'.repeat(40), expectedCommit: 'f'.repeat(40) }) }, { calls: 0 });
  assert.deepEqual(f.calls, []);
});
test('pointer deletion during restore fails BASE_CHANGED', async () => {
  const f = fixture(); const get = f.transport.getObject;
  f.transport.getObject = async (...args) => {
    if (args[0] === 'state/current.json' && f.pointerReads === 1) f.objects.delete(args[0]);
    return get(...args);
  };
  await rejected(f, 'BASE_CHANGED', {}, { calls: 7 });
});

test('readback substitution during store read cannot return an unverified checkpoint', async () => {
  const f = fixture(); let workspace; let swapped = false; let localPointerReads = 0;
  const alternate = 'generation-33333333-3333-4333-8333-333333333333';
  const io = { ...fs,
    async mkdtemp(prefix) { workspace = await fs.mkdtemp(prefix); return workspace; },
    async readFile(path, ...args) {
      // Before the fix the store read UTF-8 directly. The corrected reader
      // consumes exact bytes after one explicit pre-read pointer verification.
      if (path === join(workspace, 'current.json')) localPointerReads++;
      if (path === join(workspace, 'current.json') &&
          (args[0] === 'utf8' || localPointerReads === 2) && !swapped) {
        swapped = true;
        await fs.mkdir(join(workspace, alternate));
        for (const name of PAYLOADS) {
          const doc = structuredClone(f.docs[name]);
          if (name === 'metadata.json') doc.backfill.nextPageToken = 'UNVERIFIED_TOKEN';
          await fs.writeFile(join(workspace, alternate, name), encode(doc));
        }
        await fs.writeFile(path, encode({ ...f.pointer, generation: alternate }));
      }
      return fs.readFile(path, ...args);
    }
  };
  const result = await restore(f, { io });
  const returnedCheckpoint = result.snapshot?.backfill.nextPageToken;
  if (result.ok) await result.dispose();
  assert.equal(result.ok, false, `Unverified readback succeeded: ${returnedCheckpoint}`);
  assert.equal(result.error.code, 'LOCAL_INTEGRITY');
  assert.equal(swapped, true);
  assert.equal(f.pointerReads, 1, 'Local failure must precede final remote reread');
  await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
});

for (const phase of ['before', 'after']) test(`local pointer substitution ${phase} store read fails closed`, async () => {
  const f = fixture(); let workspace; let pointerReads = 0;
  const io = { ...fs,
    async mkdtemp(prefix) { workspace = await fs.mkdtemp(prefix); return workspace; },
    async readFile(path, ...args) {
      if (path === join(workspace, 'current.json') && ++pointerReads === (phase === 'before' ? 1 : 3)) {
        await fs.writeFile(path, encode({ ...f.pointer, generation: `generation-${revision}` }));
      }
      return fs.readFile(path, ...args);
    }
  };
  await rejected(f, 'LOCAL_INTEGRITY', { io }, { calls: 6, writes: 4 });
  assert.equal(pointerReads, phase === 'before' ? 1 : 3);
});

for (const kind of ['checkpoint', 'archive', 'metadata']) test(`changed selected ${kind} cannot escape verified readback`, async () => {
  const f = fixture(); let workspace; let changed = false;
  const name = kind === 'archive' ? 'archive.json' : 'metadata.json';
  const io = { ...fs,
    async mkdtemp(prefix) { workspace = await fs.mkdtemp(prefix); return workspace; },
    async readFile(path, ...args) {
      if (path === join(workspace, generation, name) && !changed) {
        changed = true;
        const doc = structuredClone(f.docs[name]);
        if (kind === 'checkpoint') doc.backfill.nextPageToken = 'UNVERIFIED_TOKEN';
        if (kind === 'metadata') doc.channel.title = 'UNVERIFIED TITLE';
        if (kind === 'archive') doc.entries.push({ videoId: 'TEST_ONLY01', title: 'UNVERIFIED archive',
          thumbnailUrl: 'https://example.invalid/image.jpg', watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01',
          publishedAt: '2020-01-01T00:00:00Z' });
        await fs.writeFile(path, encode(doc));
      }
      return fs.readFile(path, ...args);
    }
  };
  await rejected(f, 'LOCAL_INTEGRITY', { io }, { calls: 6, writes: 4 });
  assert.equal(changed, true);
});

function candidate() {
  return { videoId: 'TEST_ONLY01', title: 'TEST ONLY',
    thumbnailUrl: 'https://example.invalid/image.jpg', watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01',
    publishedAt: '2020-01-01T00:00:00Z', durationSeconds: 60 };
}
function source() {
  return { videoId: 'TEST_ONLY01', classification: 'UPLOADED', observedAt: stamp,
    actualEndAt: '2026-10-18T00:00:00Z', archiveApproved: true, metadata: candidate(),
    livestream: { videoId: 'TEST_ONLY01', title: 'TEST ONLY',
      thumbnailUrl: 'https://example.invalid/image.jpg', watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01' } };
}

const scalarCases = [
  ['channel id', (m, v) => { m.channel.id = v; }],
  ['channel title', (m, v) => { m.channel.title = v; }],
  ['uploads playlist', (m, v) => { m.channel.uploadsPlaylistId = v; }],
  ['handle', (m, v) => { m.channel.handle = v; }],
  ['source video ID', (m, v) => { m.sources[0].videoId = v; }],
  ['classification', (m, v) => { m.sources[0].classification = v; }],
  ['observed timestamp', (m, v) => { m.sources[0].observedAt = v; }],
  ['end timestamp', (m, v) => { m.sources[0].actualEndAt = v; }],
  ['candidate video ID', (m, v) => { m.sources[0].metadata.videoId = v; }],
  ['candidate title', (m, v) => { m.sources[0].metadata.title = v; }],
  ['candidate description', (m, v) => { m.sources[0].metadata.description = v; }],
  ['candidate thumbnail', (m, v) => { m.sources[0].metadata.thumbnailUrl = v; }],
  ['candidate watch URL', (m, v) => { m.sources[0].metadata.watchUrl = v; }],
  ['candidate publication', (m, v) => { m.sources[0].metadata.publishedAt = v; }],
  ['candidate speaker', (m, v) => { m.sources[0].metadata.speaker = v; }],
  ['candidate series', (m, v) => { m.sources[0].metadata.series = v; }],
  ['candidate category', (m, v) => { m.sources[0].metadata.category = v; }],
  ['livestream video ID', (m, v) => { m.sources[0].livestream.videoId = v; }],
  ['livestream scheduled timestamp', (m, v) => { m.sources[0].livestream.scheduledStartAt = v; }],
  ['livestream actual timestamp', (m, v) => { m.sources[0].livestream.actualStartAt = v; }]
];
for (const [name, mutate] of scalarCases) test(`metadata ${name} rejects non-string primitives and containers`, async () => {
  for (const invalid of [['@test-only'], { value: 'TEST_ONLY01' }, 1, true, null]) {
    const f = fixture(); f.docs['metadata.json'].sources = [source()];
    mutate(f.docs['metadata.json'], invalid); f.rebuild();
    await rejected(f, 'METADATA', {}, { calls: 6 });
  }
});
test('metadata checkpoint requires string or the established null sentinel', async () => {
  for (const invalid of [[], {}, 1, true]) {
    const f = fixture(); f.docs['metadata.json'].backfill.nextPageToken = invalid; f.rebuild();
    await rejected(f, 'METADATA', {}, { calls: 6 });
  }
  const f = fixture(); f.docs['metadata.json'].backfill.nextPageToken = null; f.rebuild();
  const result = await restore(f); assert.equal(result.ok, true);
  try { assert.equal(result.snapshot.backfill.nextPageToken, null); } finally { await result.dispose(); }
});
for (const name of ['archiveApproved', 'durationSeconds']) test(`metadata ${name} requires its approved primitive type`, async () => {
  const invalidValues = name === 'archiveApproved' ? [[], {}, 1, 'true', null] : [[], {}, true, '60', null, 1.5];
  for (const invalid of invalidValues) {
    const f = fixture(); const item = source();
    if (name === 'archiveApproved') item.archiveApproved = invalid;
    else item.metadata.durationSeconds = invalid;
    f.docs['metadata.json'].sources = [item]; f.rebuild();
    await rejected(f, 'METADATA', {}, { calls: 6 });
  }
});
for (const representation of ['separate arrays', 'strings']) test(`duplicate source IDs as ${representation} are rejected`, async () => {
  const f = fixture(); const first = source(); const second = source();
  if (representation === 'separate arrays') { first.videoId = ['TEST_ONLY01']; second.videoId = ['TEST_ONLY01']; }
  f.docs['metadata.json'].sources = [first, second]; f.rebuild();
  await rejected(f, 'METADATA', {}, { calls: 6 });
});
test('complete valid metadata including historical candidates survives unchanged', async () => {
  const f = fixture(); f.docs['metadata.json'].channel.handle = '@test-only';
  f.docs['metadata.json'].sources = [source()]; f.rebuild();
  const result = await restore(f); assert.equal(result.ok, true);
  try {
    const { archive, state, ...metadata } = result.snapshot;
    assert.deepEqual(metadata, f.docs['metadata.json']);
    assert.deepEqual(archive, f.docs['archive.json']); assert.deepEqual(state, f.docs['state.json']);
  } finally { await result.dispose(); }
});

for (const head of ['2'.repeat(40), 'e'.repeat(40)]) test(`unit restore accepts a different simulated HEAD ${head[0]}`, async () => {
  const f = fixture();
  const result = await restore(f, { config: configuration({ commit: head, expectedCommit: head }), targetIO: testGitIdentity({ head }) });
  assert.equal(result.ok, true);
  await result.dispose();
});
test('unit restore is independent of a simulated detached host checkout', async t => {
  let hostQueries = 0;
  // Mock construction of the default async Git runner before loading a fresh
  // module. This avoids execFile's custom-promisifier retaining a real runner.
  t.mock.method(util, 'promisify', () => async () => {
    hostQueries++; throw new Error('TEST ONLY detached host');
  });
  syncBuiltinESMExports();
  try {
    const isolated = await import('./restore.mjs?simulated-detached-host');
    const f = fixture();
    const result = await isolated.restoreSnapshot({ config: configuration(), transport: f.transport,
      clock: () => now, targetIO: testGitIdentity() });
    assert.equal(result.ok, true);
    await result.dispose(); assert.equal(hostQueries, 0);
    // Without test injection the production default still invokes real Git's
    // dependency boundary and rejects this simulated detached/unavailable host.
    const denied = await isolated.restoreSnapshot({ config: configuration(), transport: f.transport, clock: () => now });
    assert.deepEqual(denied.error, { code: 'TARGET' }); assert.equal(hostQueries, 1);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
test('production default target gate accepts matching Git command results', async t => {
  let queries = 0;
  const runner = testGitIdentity();
  t.mock.method(util, 'promisify', () => async (...args) => { queries++; return runner(...args); });
  syncBuiltinESMExports();
  try {
    const isolated = await import('./restore.mjs?matching-default-target-test');
    const f = fixture();
    const result = await isolated.restoreSnapshot({ config: configuration(), transport: f.transport, clock: () => now });
    assert.equal(result.ok, true);
    await result.dispose(); assert.equal(queries, 3);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
for (const [name, identity] of [
  ['wrong HEAD', { head: 'f'.repeat(40) }], ['wrong ref', { ref: 'refs/heads/main' }],
  ['detached target', { ref: null }], ['wrong remote', { remote: 'https://github.com/production/repo.git' }]
]) test(`production target comparison rejects ${name} before network or workspace creation`, async () => {
  const f = fixture();
  await rejected(f, 'TARGET', { targetIO: testGitIdentity(identity) }, { calls: 0 });
});
