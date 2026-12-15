import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { persistGeneration } from './persist.mjs';
import { promoteGeneration, checkPromotion } from './promote.mjs';
import { REPOSITORY, REF } from './config.mjs';
import { sha256 } from './contracts.mjs';

const id = n => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const gen = n => `generation-${id(n)}`;
const key = 'state/current.json';
const channel = `UC${'T'.repeat(22)}`;
const stamp = '2026-10-19T04:00:00.000Z';
const now = Date.parse('2026-10-26T00:00:00Z');
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const httpError = status => Object.assign(new Error('TEST ONLY PRIVATE DETAIL'), { $metadata: { httpStatusCode: status } });
function config(extra = {}) {
  const target = { accountId: 'a'.repeat(32), bucket: 'test-only-private-uat', jurisdiction: 'default', channelId: channel };
  return { repository: REPOSITORY, ref: REF, commit: '1'.repeat(40), expectedCommit: '1'.repeat(40),
    ...target, approvedTarget: target, credentials: { accessKeyId: 'TESTONLYNOTREAL000', secretAccessKey: 'TESTONLYNOTREAL'.repeat(4) },
    timeoutMs: 100, maxRetries: 1, ...extra };
}
function docs(extra = {}) {
  return { 'archive.json': { entries: [], lastSuccessfulCheckAt: stamp },
    'state.json': { status: 'OFFLINE', lastSuccessfulCheckAt: stamp },
    'metadata.json': { channel: { id: channel, title: 'TEST ONLY', uploadsPlaylistId: `UU${channel.slice(2)}` },
      sources: [], backfill: { nextPageToken: 'TEST_ONLY_CHECKPOINT' } }, ...extra };
}
async function fixture({ bootstrap = false, targetDocs = docs(), baseDocs = docs() } = {}) {
  const objects = new Map(); let version = 0; const calls = [];
  const etag = () => `"opaque-version-${version}"`;
  const storage = {
    async putObject(k, { bytes, ifNoneMatch }) {
      assert.equal(ifNoneMatch, '*'); if (objects.has(k)) throw httpError(412);
      objects.set(k, Buffer.from(bytes)); return { conditionApplied: '*' };
    },
    async listObjects(prefix) { calls.push(['list', prefix]); return [...objects.keys()].filter(k => k.startsWith(prefix)); },
    async getObject(k, { ifMatch } = {}) {
      calls.push(['get', k, ifMatch]);
      if (!objects.has(k)) throw httpError(404);
      if (ifMatch !== undefined && ifMatch !== etag()) throw httpError(412);
      const b = Buffer.from(objects.get(k));
      return { body: Readable.from([b]), contentLength: b.length, etag: etag(), conditionApplied: ifMatch };
    },
    async putPointer({ bytes, ifMatch, ifNoneMatch, signal }) {
      calls.push(['put', ifMatch, ifNoneMatch]);
      if (signal.aborted) throw new Error('aborted');
      assert.notEqual(ifMatch !== undefined, ifNoneMatch !== undefined);
      if (ifNoneMatch === '*') { if (objects.has(key)) throw httpError(412); }
      else if (!objects.has(key) || ifMatch !== etag()) throw httpError(412);
      objects.set(key, Buffer.from(bytes)); version++;
      return { conditionApplied: ifMatch ?? ifNoneMatch };
    }
  };
  async function add(n, documents) {
    const result = await persistGeneration({ config: config(), generation: gen(n), storage,
      payloads: Object.fromEntries(Object.entries(documents).map(([k, d]) => [k, encode(d)])), clock: () => now });
    assert.equal(result.ok, true); return { generation: gen(n), manifestSha256: result.manifestSha256 };
  }
  const old = await add(1, baseDocs); const target = await add(2, targetDocs);
  const oldPointer = { formatVersion: 1, ...old, revision: id(11) };
  if (!bootstrap) objects.set(key, encode(oldPointer));
  const intent = { target, revision: id(12), base: bootstrap ? null : { ...old, revision: id(11), etag: etag() },
    ...(bootstrap ? { bootstrap: { approved: true, ...config().approvedTarget } } : {}) };
  const generations = new Map([...objects].filter(([k]) => k !== key).map(([k, b]) => [k, Buffer.from(b)]));
  calls.length = 0;
  return { objects, storage, intent, calls, generations, oldPointer, add,
    advance(value) { objects.set(key, encode(value)); version++; },
    version: () => version };
}
const options = (f, extra = {}) => ({ config: config(), storage: f.storage, intent: f.intent, clock: () => now, ...extra });
const promote = (f, extra) => promoteGeneration(options(f, extra));
const recover = (f, extra) => checkPromotion(options(f, extra));
const puts = f => f.calls.filter(([op]) => op === 'put');
function intact(f) { for (const [k, bytes] of f.generations) assert.deepEqual(f.objects.get(k), bytes); }
async function refused(f, code, extra) {
  const before = Buffer.from(f.objects.get(key) || []);
  const r = await promote(f, extra); assert.equal(r.ok, false); assert.equal(r.committed, false);
  assert.equal(r.error.code, code); assert.equal(puts(f).length, 0);
  assert.deepEqual(f.objects.get(key) || Buffer.alloc(0), before); return r;
}

test('verified promotion uses original ETag and retains compatible previous reference', async () => {
  const f = await fixture(); const r = await promote(f);
  assert.deepEqual(r, { ok: true, status: 'COMMITTED', committed: true });
  const p = JSON.parse(f.objects.get(key));
  assert.equal(p.generation, gen(2)); assert.equal(p.revision, id(12));
  assert.deepEqual(p.previous, { generation: gen(1), manifestSha256: f.intent.base.manifestSha256 });
  assert.deepEqual(puts(f), [['put', '"opaque-version-0"', undefined]]); intact(f);
});
test('same intent retry and read-only recovery are idempotent', async () => {
  const f = await fixture(); assert.equal((await promote(f)).ok, true);
  assert.equal((await promote(f)).ok, true); assert.equal((await recover(f)).ok, true);
  assert.equal(puts(f).length, 1); intact(f);
});

test('HTTP 412 after same-intent success is reconciled', async () => {
  const f = await fixture();
  const original = f.storage.putPointer;
  let raced = false;

  f.storage.putPointer = async args => {
    if (!raced) {
      raced = true;
      await original(args);
    }
    return original(args);
  };

  const r = await promote(f);

  assert.deepEqual(r, {
    ok: true,
    status: 'COMMITTED',
    committed: true
  });

  assert.equal(puts(f).length, 2);
  intact(f);
});

test('explicit bound bootstrap creates only when pointer is absent', async () => {
  const f = await fixture({ bootstrap: true }); assert.equal((await promote(f)).ok, true);
  assert.deepEqual(puts(f), [['put', undefined, '*']]);
  assert.equal(Object.hasOwn(JSON.parse(f.objects.get(key)), 'previous'), false); intact(f);
});
for (const change of [i => delete i.bootstrap, i => { i.bootstrap.approved = false; },
  i => { i.bootstrap.bucket = 'wrong-bucket'; }]) test('invalid bootstrap approval cannot write', async () => {
  const f = await fixture({ bootstrap: true }); change(f.intent);
  const r = await promote(f); assert.equal(r.committed, false); assert.equal(puts(f).length, 0);
  assert.equal(f.objects.has(key), false);
});
test('bootstrap cannot replace existing history', async () => {
  const f = await fixture({ bootstrap: true }); f.advance(f.oldPointer);
  await refused(f, 'BASE_CHANGED');
});
test('missing current pointer is not implicit bootstrap', async () => {
  const f = await fixture(); f.objects.delete(key); await refused(f, 'BASE_CHANGED');
});
for (const field of ['generation', 'revision', 'manifestSha256', 'etag']) test(`stale base ${field} refuses promotion`, async () => {
  const f = await fixture(); f.intent.base[field] = field === 'etag' ? '"stale"' :
    field === 'manifestSha256' ? 'f'.repeat(64) : field === 'generation' ? gen(9) : id(99);
  await refused(f, 'BASE_CHANGED');
});
for (const kind of ['payload', 'manifest', 'missing', 'extra', 'duplicate']) test(`invalid target ${kind} cannot become authoritative`, async () => {
  const f = await fixture(); const prefix = `state/${gen(2)}/`;
  if (kind === 'payload') f.objects.set(prefix + 'state.json', Buffer.from('{}'));
  if (kind === 'manifest') f.objects.set(prefix + 'manifest.json', Buffer.from('{}'));
  if (kind === 'missing') f.objects.delete(prefix + 'metadata.json');
  if (kind === 'extra') f.objects.set(prefix + 'extra.json', Buffer.from('x'));
  if (kind === 'duplicate') { const list = f.storage.listObjects; f.storage.listObjects = async p => { const k = await list(p); return [...k, k[0]]; }; }
  const before = Buffer.from(f.objects.get(key)); const r = await promote(f);
  assert.equal(r.committed, false); assert.equal(puts(f).length, 0); assert.deepEqual(f.objects.get(key), before);
});
test('rehashed malformed schema and mismatched channel still fail semantic verification', async () => {
  for (const kind of ['schema', 'channel']) {
    const f = await fixture(); const prefix = `state/${gen(2)}/`;
    const name = kind === 'schema' ? 'state.json' : 'metadata.json';
    const doc = JSON.parse(f.objects.get(prefix + name));
    if (kind === 'schema') doc.status = 'BOGUS'; else doc.channel.id = `UC${'X'.repeat(22)}`;
    const b = encode(doc); f.objects.set(prefix + name, b);
    const m = JSON.parse(f.objects.get(prefix + 'manifest.json'));
    m.files[name] = { byteLength: b.length, sha256: sha256(b) };
    const mb = encode(m); f.objects.set(prefix + 'manifest.json', mb); f.intent.target.manifestSha256 = sha256(mb);
    const r = await promote(f); assert.equal(r.committed, false); assert.equal(puts(f).length, 0);
  }
});
test('corrupt prior generation cannot be silently replaced', async () => {
  const f = await fixture(); f.objects.delete(`state/${gen(1)}/archive.json`);
  await refused(f, 'OBJECT_SET');
});
test('older snapshots and dropped candidate approvals cannot replace history', async () => {
  const older = docs(); older['state.json'].lastSuccessfulCheckAt = older['archive.json'].lastSuccessfulCheckAt = '2026-10-18T00:00:00Z';
  await refused(await fixture({ targetDocs: older }), 'HISTORY_REGRESSION');
  const base = docs(); base['metadata.json'].sources = [{ videoId: 'TEST_ONLY01', classification: 'UPLOADED', observedAt: stamp, archiveApproved: true }];
  await refused(await fixture({ baseDocs: base }), 'HISTORY_LOSS');
});
test('race immediately before CAS cannot overwrite a newer pointer', async () => {
  const f = await fixture(); const put = f.storage.putPointer;
  f.storage.putPointer = async args => { f.advance({ ...f.oldPointer, revision: id(99) }); return put(args); };
  const r = await promote(f); assert.equal(r.status, 'CONFLICT'); assert.equal(r.committed, false);
  assert.equal(JSON.parse(f.objects.get(key)).revision, id(99)); intact(f);
});
test('two writers from the same base cannot silently replace each other', async () => {
  const f = await fixture(); const other = structuredClone(f.intent); other.revision = id(13);
  const results = await Promise.all([promote(f), promote(f, { intent: other })]);
  assert.equal(results.filter(r => r.ok).length, 1); assert.equal(results.filter(r => r.status === 'CONFLICT').length, 1);
  intact(f);
});
test('lost successful acknowledgement is reconciled without another write', async () => {
  const f = await fixture(); const put = f.storage.putPointer;
  f.storage.putPointer = async args => { await put(args); throw httpError(503); };
  assert.equal((await promote(f)).ok, true); assert.equal(puts(f).length, 1); intact(f);
});
test('transient rejection retries the exact original condition and bytes', async () => {
  const f = await fixture(); const put = f.storage.putPointer; const attempts = []; let first = true;
  f.storage.putPointer = async args => { attempts.push({ bytes: Buffer.from(args.bytes), ifMatch: args.ifMatch });
    if (first) { first = false; throw httpError(503); } return put(args); };
  assert.equal((await promote(f)).ok, true); assert.equal(attempts.length, 2); assert.deepEqual(attempts[0], attempts[1]);
});
test('retry exhaustion never reports rollback from unchanged readback', async () => {
  const f = await fixture(); let n = 0; f.storage.putPointer = async () => { n++; throw httpError(503); };
  const r = await promote(f); assert.equal(r.status, 'INDETERMINATE'); assert.equal(r.committed, null); assert.equal(n, 2);
  assert.equal((await recover(f)).committed, null); assert.equal(n, 2); intact(f);
});
test('newer pointer after uncertain write reports conflict with unknown prior commitment', async () => {
  const f = await fixture(); const put = f.storage.putPointer;
  f.storage.putPointer = async args => { await put(args); f.advance({ ...f.oldPointer, revision: id(99) }); throw httpError(503); };
  const r = await promote(f); assert.equal(r.status, 'CONFLICT'); assert.equal(r.committed, null);
  assert.equal(JSON.parse(f.objects.get(key)).revision, id(99)); assert.equal(puts(f).length, 1);
});
test('readback failure after possible success remains indeterminate', async () => {
  const f = await fixture(); const put = f.storage.putPointer; const get = f.storage.getObject; let submitted = false;
  f.storage.putPointer = async args => { const r = await put(args); submitted = true; return r; };
  f.storage.getObject = async (...args) => { if (submitted) throw httpError(403); return get(...args); };
  assert.equal((await promote(f)).status, 'INDETERMINATE');
  f.storage.getObject = get; assert.equal((await recover(f)).ok, true); assert.equal(puts(f).length, 1);
});
test('timeout with late completion is indeterminate, then read-only recovery confirms it', async () => {
  const f = await fixture(); const put = f.storage.putPointer; let finish;
  f.storage.putPointer = args => new Promise(resolve => { finish = () => put({ ...args, signal: { aborted: false } }).then(resolve); });
  const r = await promote(f, { config: config({ timeoutMs: 10, maxRetries: 0 }) });
  assert.equal(r.committed, null); assert.equal(r.status, 'INDETERMINATE');
  await finish(); assert.equal((await recover(f)).ok, true); assert.equal(puts(f).length, 1);
});
test('abort before submission does not write; abort after submission cannot claim rollback', async () => {
  const f = await fixture(); const controller = new AbortController(); controller.abort();
  await refused(f, 'ABORTED', { signal: controller.signal });
  const after = new AbortController(); const put = f.storage.putPointer;
  f.storage.putPointer = async args => { await put(args); after.abort(); throw httpError(503); };
  const r = await promote(f, { signal: after.signal }); assert.equal(r.committed, null);
  assert.equal((await recover(f)).ok, true);
});
test('same-generation reuse and same-revision reuse are rejected before writing', async () => {
  for (const kind of ['generation', 'revision']) {
    const f = await fixture(); if (kind === 'generation') f.intent.target = { generation: f.intent.base.generation, manifestSha256: f.intent.base.manifestSha256 };
    else f.intent.revision = f.intent.base.revision;
    await refused(f, 'HISTORY');
  }
});
test('read-only recovery never overwrites a newer valid pointer', async () => {
  const f = await fixture(); f.advance({ ...f.oldPointer, revision: id(99) });
  const before = Buffer.from(f.objects.get(key)); const r = await recover(f);
  assert.equal(r.status, 'CONFLICT'); assert.equal(r.committed, null); assert.equal(puts(f).length, 0);
  assert.deepEqual(f.objects.get(key), before); intact(f);
});
test('recovery rejects a selected generation corrupted after a write', async () => {
  const f = await fixture(); assert.equal((await promote(f)).ok, true);
  f.objects.set(`state/${gen(2)}/state.json`, Buffer.from('{}'));
  const r = await recover(f); assert.equal(r.status, 'INDETERMINATE'); assert.equal(r.committed, null);
  assert.equal(puts(f).length, 1);
});
