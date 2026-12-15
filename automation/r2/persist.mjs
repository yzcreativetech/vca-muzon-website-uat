import { readFile } from 'node:fs/promises';
import { validateConfig, RestoreError, fail } from './config.mjs';
import { boundedOperation, readObject } from './client.mjs';
import { PAYLOADS, fields, generationValid, strictJSON, sha256,
  validateManifest, validatePayloads, verifyBytes } from './contracts.mjs';

// Storage is a trusted injected adapter, never created here. Its putObject(key,
// { bytes, ifNoneMatch: '*', signal }) MUST atomically create or return HTTP 412,
// and acknowledge the condition as { conditionApplied: '*' }. getObject and
// listObjects use the Patch A interface. No pointer writes or deletes are exposed.
// Callers retain the generation ID and original bytes after an uncertain outcome;
// a later invocation rejects any occupied prefix rather than repairing it.
export async function persistGeneration({ config: input, generation, payloads,
  storage, signal, clock = Date.now } = {}) {
  try {
    const config = validateConfig(input);
    if (!generationValid(generation)) fail('GENERATION');
    if (!storage || ['putObject', 'getObject', 'listObjects'].some(name =>
      typeof storage[name] !== 'function')) fail('STORAGE');
    if (signal?.aborted) fail('ABORTED');
    fields(payloads, PAYLOADS);
    const bytes = {}; const parsed = {}; const entries = {}; let aggregate = 0;
    // Snapshot caller-owned buffers before the first await. Invalid input causes
    // no storage operations; strictJSON also rejects duplicate JSON properties.
    for (const name of PAYLOADS) {
      if (!(payloads[name] instanceof Uint8Array) || payloads[name].byteLength < 1 ||
          payloads[name].byteLength > config.limits.payload ||
          payloads[name].byteLength > config.limits.aggregate - aggregate) fail('SIZE');
      aggregate += payloads[name].byteLength;
      bytes[name] = Buffer.from(payloads[name]);
      parsed[name.slice(0, -5)] = strictJSON(bytes[name], config.limits.payload, config.limits.depth);
      entries[name] = { byteLength: bytes[name].length, sha256: sha256(bytes[name]) };
    }
    const manifest = { formatVersion: 1, generation, channelId: config.channelId, files: entries };
    bytes['manifest.json'] = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    validateManifest(manifest, { generation }, config, bytes['manifest.json'].length);
    const schema = JSON.parse(await readFile(new URL('../../data-contracts/schemas/contracts.schema.json', import.meta.url), 'utf8'));
    validatePayloads(parsed, schema, config, new Date(clock()).getTime());
    const prefix = `state/${generation}/`;
    const names = [...PAYLOADS, 'manifest.json'];
    const expectedKeys = names.map(name => prefix + name).sort();
    async function inventory(empty = false) {
      const keys = await boundedOperation(s => storage.listObjects(prefix, { signal: s }), config, signal);
      if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) fail('OBJECT_SET');
      if (empty) { if (keys.length) fail('GENERATION_EXISTS'); }
      else if (keys.length !== expectedKeys.length ||
          JSON.stringify([...keys].sort()) !== JSON.stringify(expectedKeys)) fail('OBJECT_SET');
    }
    async function verify(name) {
      const expected = bytes[name];
      const actual = await readObject(storage, prefix + name, expected.length, config, signal);
      verifyBytes(actual.bytes, { byteLength: expected.length, sha256: sha256(expected) });
    }
    async function create(name) {
      let uncertain = false;
      await boundedOperation(async attemptSignal => {
        if (attemptSignal.aborted) fail('ABORTED');
        try {
          const result = await storage.putObject(prefix + name, {
            bytes: Buffer.from(bytes[name]), ifNoneMatch: '*', signal: attemptSignal
          });
          if (result?.conditionApplied !== '*') fail('CONDITION');
        } catch (error) {
          if (error?.$metadata?.httpStatusCode === 412) {
            if (!uncertain) fail('IMMUTABLE_CONFLICT');
            // An earlier request may have succeeded despite a lost response.
            // Never overwrite: accept this retry only after exact readback.
            await verify(name);
            return;
          }
          if (!(error instanceof RestoreError) &&
              ([429, 500, 502, 503, 504].includes(error?.$metadata?.httpStatusCode) ||
               ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.code))) uncertain = true;
          throw error;
        }
      }, config, signal);
      await verify(name);
    }
    await inventory(true);
    for (const name of names) await create(name); // Manifest last, after verified payloads.
    await inventory();
    for (const name of names) await verify(name);
    if (signal?.aborted) fail('ABORTED');
    return { ok: true, generation, manifestSha256: sha256(bytes['manifest.json']),
      byteLength: names.reduce((sum, name) => sum + bytes[name].length, 0), committed: false };
  } catch (error) {
    // Partial objects are intentionally retained. Nothing selects this generation
    // for readers: promotion and orphan recovery are separate future operations.
    return { ok: false, error: { code: error instanceof RestoreError ? error.code : 'PERSIST' }, committed: false };
  }
}
