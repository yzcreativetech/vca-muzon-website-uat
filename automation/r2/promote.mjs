import { readFile } from 'node:fs/promises';
import { RestoreError, fail, validateConfig } from './config.mjs';
import { boundedOperation, readObject } from './client.mjs';
import { PAYLOADS, fields, strictJSON, sha256, validatePointer,
  validateManifest, validatePayloads, verifyBytes } from './contracts.mjs';

const key = 'state/current.json';
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const etagValid = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 1024 && !/[\r\n]/u.test(value);
const errorCode = error => error instanceof RestoreError ? error.code : 'PROMOTION';
const result = (status, committed, code) => ({ ok: status === 'COMMITTED', status, committed,
  ...(code ? { error: { code } } : {}) });

// Trusted injected adapter only; no live client is constructed. putPointer must
// atomically replace ONLY current.json under ifMatch, or create under
// ifNoneMatch:'*', returning {conditionApplied: <the exact condition>}; HTTP 412
// means no write. It must never reuse version ETags (including deletion/ABA).
// Retain the same intent/revision across retries and recovery. Immutable objects
// must remain immutable; no deletion or generation rewriting occurs here.
async function context({ config: input, storage, intent, signal, clock = Date.now }, writing) {
  const config = validateConfig(input);
  if (!storage || ['getObject', 'listObjects', ...(writing ? ['putPointer'] : [])]
    .some(name => typeof storage[name] !== 'function')) fail('STORAGE');
  fields(intent, ['target', 'revision', 'base'], ['bootstrap']);
  fields(intent.target, ['generation', 'manifestSha256']);
  const target = { ...intent.target };
  validatePointer({ formatVersion: 1, ...target, revision: intent.revision });
  let base = null;
  if (intent.base === null) {
    fields(intent.bootstrap, ['approved', 'accountId', 'bucket', 'jurisdiction', 'channelId']);
    if (intent.bootstrap.approved !== true || ['accountId', 'bucket', 'jurisdiction', 'channelId']
      .some(name => intent.bootstrap[name] !== config[name])) fail('BOOTSTRAP');
  } else {
    if (Object.hasOwn(intent, 'bootstrap')) fail('BOOTSTRAP');
    fields(intent.base, ['generation', 'manifestSha256', 'revision', 'etag']);
    base = { ...intent.base };
    validatePointer({ formatVersion: 1, generation: base.generation,
      manifestSha256: base.manifestSha256, revision: base.revision });
    if (!etagValid(base.etag)) fail('ETAG');
    if (target.generation === base.generation || intent.revision === base.revision) fail('HISTORY');
  }
  const desired = { formatVersion: 1, ...target, revision: intent.revision,
    ...(base ? { previous: { generation: base.generation, manifestSha256: base.manifestSha256 } } : {}) };
  const bytes = encode(desired);
  if (bytes.length > config.limits.pointer) fail('SIZE');
  if (signal?.aborted) fail('ABORTED');
  const now = new Date(clock()).getTime();
  if (!Number.isFinite(now)) fail('CONFIG');
  const schema = JSON.parse(await readFile(new URL('../../data-contracts/schemas/contracts.schema.json', import.meta.url), 'utf8'));
  return { config, storage, signal, base, target, desired, bytes, schema, now };
}

async function pointer(c) {
  let object;
  try { object = await readObject(c.storage, key, c.config.limits.pointer, c.config, c.signal); }
  catch (error) { if (error instanceof RestoreError && error.code === 'MISSING_OBJECT') return null; throw error; }
  if (!etagValid(object.etag)) fail('ETAG');
  return { ...object, value: validatePointer(strictJSON(object.bytes, c.config.limits.pointer, c.config.limits.depth)) };
}
function isBase(c, object) {
  return c.base === null ? object === null : object !== null &&
    object.etag === c.base.etag && ['generation', 'manifestSha256', 'revision']
      .every(name => object.value[name] === c.base[name]);
}
async function stable(c, object) {
  const again = await readObject(c.storage, key, c.config.limits.pointer, c.config, c.signal,
    { ifMatch: object.etag });
  if (again.etag !== object.etag || !again.bytes.equals(object.bytes)) fail('BASE_CHANGED');
}
async function generation(c, reference) {
  const prefix = `state/${reference.generation}/`;
  const manifestObject = await readObject(c.storage, prefix + 'manifest.json', c.config.limits.manifest, c.config, c.signal);
  if (sha256(manifestObject.bytes) !== reference.manifestSha256) fail('INTEGRITY');
  const manifest = validateManifest(strictJSON(manifestObject.bytes, c.config.limits.manifest, c.config.limits.depth),
    reference, c.config, manifestObject.bytes.length);
  const keys = await boundedOperation(s => c.storage.listObjects(prefix, { signal: s }), c.config, c.signal);
  const expected = [...PAYLOADS, 'manifest.json'].map(name => prefix + name).sort();
  if (!Array.isArray(keys) || keys.length !== 4 || keys.some(value => typeof value !== 'string') ||
      JSON.stringify([...keys].sort()) !== JSON.stringify(expected)) fail('OBJECT_SET');
  const parsed = {};
  for (const name of PAYLOADS) {
    const object = await readObject(c.storage, prefix + name, manifest.files[name].byteLength, c.config, c.signal);
    verifyBytes(object.bytes, manifest.files[name]);
    parsed[name.slice(0, -5)] = strictJSON(object.bytes, c.config.limits.payload, c.config.limits.depth);
  }
  return validatePayloads(parsed, c.schema, c.config, c.now);
}
function history(previous, next) {
  if (Date.parse(next.state.lastSuccessfulCheckAt) < Date.parse(previous.state.lastSuccessfulCheckAt)) fail('HISTORY_REGRESSION');
  const sources = new Map(next.sources.map(source => [source.videoId, source]));
  const archive = new Set(next.archive.entries.map(entry => entry.videoId));
  for (const source of previous.sources) {
    const retained = sources.get(source.videoId);
    if (!retained || source.archiveApproved === true && retained.archiveApproved !== true) fail('HISTORY_LOSS');
  }
  for (const entry of previous.archive.entries) {
    const retained = sources.get(entry.videoId);
    if (!archive.has(entry.videoId) && !(retained?.archiveApproved === true &&
        ['LIVE', 'UPCOMING'].includes(retained.classification) && retained.livestream)) fail('HISTORY_LOSS');
  }
}

async function observe(c) {
  const current = await pointer(c);
  if (current?.bytes.equals(c.bytes)) {
    await generation(c, c.target);
    await stable(c, current);
    return result('COMMITTED', true);
  }
  if (isBase(c, current)) return result('INDETERMINATE', null, 'BASE_UNCHANGED');
  return result('CONFLICT', null, 'BASE_CHANGED');
}

// Read-only bounded recovery. BASE_UNCHANGED is not proof of rollback: an earlier
// request could still be in flight. A different pointer does not prove whether
// this intent ever committed before being superseded. Recovery never writes.
export async function checkPromotion(options = {}) {
  try { return await observe(await context(options, false)); }
  catch (error) { return result('INDETERMINATE', null, errorCode(error)); }
}

export async function promoteGeneration(options = {}) {
  let submitted = false;
  try {
    const c = await context(options, true);
    const current = await pointer(c);
    if (current?.bytes.equals(c.bytes)) return await observe(c);
    if (!isBase(c, current)) return result('CONFLICT', false, 'BASE_CHANGED');
    const target = await generation(c, c.target);
    if (current) {
      history(await generation(c, current.value), target);
      await stable(c, current);
    }
    const condition = c.base ? { ifMatch: c.base.etag } : { ifNoneMatch: '*' };
    // Never let a generic retry helper replay pointer writes without readback.
    for (let attempt = 0; attempt <= c.config.maxRetries; attempt++) {
      let definiteConflict = false;
      try {
        await boundedOperation(async s => {
          if (s.aborted) fail('ABORTED');
          submitted = true;
          try {
            const response = await c.storage.putPointer({ bytes: Buffer.from(c.bytes), ...condition, signal: s });
            if (response?.conditionApplied !== (c.base ? c.base.etag : '*')) fail('CONDITION');
          } catch (error) {
            if (error?.$metadata?.httpStatusCode === 412) definiteConflict = true;
            throw error;
          }
        }, { ...c.config, maxRetries: 0 }, c.signal);
      } catch (error) {
        // An explicit initial 412 is a definite refusal. Later 412s may mean an
        // earlier identical request succeeded; reconcile instead of assuming.

		if (definiteConflict && attempt === 0) {
		  try {
			const observed = await observe(c);
			if (observed.status === 'COMMITTED') return observed;
			if (observed.status === 'CONFLICT')
			  return result('CONFLICT', false, 'BASE_CHANGED');
			return observed;
		  } catch (readError) {
			return result('INDETERMINATE', null, errorCode(readError));
		  }
		}

        if (!submitted) throw error;
      }
      let observed;
      try { observed = await observe(c); }
      catch (error) { return result('INDETERMINATE', null, errorCode(error)); }
      if (observed.status !== 'INDETERMINATE' || observed.error.code !== 'BASE_UNCHANGED') return observed;
      if (c.signal?.aborted || attempt === c.config.maxRetries) return observed;
      // All replays retain the ORIGINAL version and exact intent bytes. A newer
      // version, deletion, or another bootstrap writer must fail atomically.
    }
  } catch (error) {
    return result(submitted ? 'INDETERMINATE' : 'NOT_COMMITTED', submitted ? null : false, errorCode(error));
  }
}
