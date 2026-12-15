import { createHash } from 'node:crypto';
import { visit } from 'jsonc-parser';
import { validateSnapshot } from '../../collector/output.mjs';
import { validate } from '../../data-contracts/validate.mjs';
import { VIDEO_ID } from '../../collector/config.mjs';
import { utc } from '../../collector/classify.mjs';
import { LIMITS, fail } from './config.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
export const PAYLOADS = Object.freeze(['archive.json', 'state.json', 'metadata.json']);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function generationValid(value) {
  return typeof value === 'string' && value.startsWith('generation-') && uuid.test(value.slice(11));
}
export function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      required.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail('CONTRACT');
}

export function strictJSON(bytes, maximum, maxDepth = LIMITS.depth) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > maximum) fail('SIZE');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) fail('JSON');
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { fail('JSON'); }
  // Bound nesting before the parser's recursive descent. Ignore delimiters in strings.
  let inString = false; let escape = false; let depth = 0;
  for (const char of source) {
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') { if (++depth > maxDepth) fail('DEPTH'); }
    else if (char === '}' || char === ']') depth--;
  }
  const stack = [];
  visit(source, {
    onObjectBegin() { stack.push(new Set()); },
    onObjectProperty(name) {
      const keys = stack.at(-1);
      if (keys.has(name)) fail('DUPLICATE_KEY');
      keys.add(name);
    },
    onObjectEnd() { stack.pop(); },
    onError() { fail('JSON'); }
  }, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false });
  try { return JSON.parse(source); } catch { fail('JSON'); }
}

export function validatePointer(value) {
  fields(value, ['formatVersion', 'generation', 'manifestSha256', 'revision'], ['previous']);
  if (value.formatVersion !== 1 || !generationValid(value.generation) ||
      !matches(uuid, value.revision) || !matches(digest, value.manifestSha256)) fail('POINTER');
  if (Object.hasOwn(value, 'previous')) {
    fields(value.previous, ['generation', 'manifestSha256']);
    if (!generationValid(value.previous.generation) || !matches(digest, value.previous.manifestSha256) ||
        value.previous.generation === value.generation) fail('POINTER');
  }
  return value;
}

// Manifest v1: {formatVersion,generation,channelId,files:{name:{byteLength,sha256}}}.
export function validateManifest(value, pointer, config, manifestByteLength) {
  fields(value, ['formatVersion', 'generation', 'channelId', 'files']);
  if (value.formatVersion !== 1 || value.generation !== pointer.generation ||
      value.channelId !== config.channelId) fail('MANIFEST');
  fields(value.files, PAYLOADS);
  if (!Number.isSafeInteger(manifestByteLength) || manifestByteLength < 1 ||
      manifestByteLength > config.limits.manifest || manifestByteLength > config.limits.aggregate) fail('SIZE');
  // The pointer is a separate reference; the generation includes its manifest.
  let total = manifestByteLength;
  for (const name of PAYLOADS) {
    const entry = value.files[name];
    fields(entry, ['byteLength', 'sha256']);
    if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 1 ||
        entry.byteLength > config.limits.payload || !matches(digest, entry.sha256)) fail('MANIFEST');
    if (entry.byteLength > config.limits.aggregate - total) fail('SIZE');
    total += entry.byteLength;
  }
  if (total > config.limits.aggregate) fail('SIZE');
  return value;
}

export function verifyBytes(bytes, entry) {
  if (bytes.length !== entry.byteLength || sha256(bytes) !== entry.sha256) fail('INTEGRITY');
}

export function validatePayloads({ archive, state, metadata }, schema, config, now) {
  fields(metadata, ['channel', 'sources', 'backfill']);
  fields(metadata.channel, ['id', 'title', 'uploadsPlaylistId'], ['handle']);
  fields(metadata.backfill, ['nextPageToken']);
  function string(value) { if (typeof value !== 'string') fail('METADATA'); }
  for (const key of ['id', 'title', 'uploadsPlaylistId']) string(metadata.channel[key]);
  if (Object.hasOwn(metadata.channel, 'handle')) string(metadata.channel.handle);
  if (metadata.backfill.nextPageToken !== null) string(metadata.backfill.nextPageToken);
  if (!Array.isArray(metadata.sources)) fail('METADATA');
  const ids = new Set();
  for (const source of metadata.sources) {
    fields(source, ['videoId', 'classification', 'observedAt'],
      ['archiveApproved', 'actualEndAt', 'metadata', 'livestream']);
    for (const key of ['videoId', 'classification', 'observedAt']) string(source[key]);
    if (!VIDEO_ID.test(source.videoId) || !utc(source.observedAt)) fail('METADATA');
    if (ids.has(source.videoId)) fail('METADATA');
    ids.add(source.videoId);
    if (Object.hasOwn(source, 'archiveApproved') && typeof source.archiveApproved !== 'boolean') fail('METADATA');
    if (Object.hasOwn(source, 'actualEndAt')) {
      string(source.actualEndAt);
      if (!utc(source.actualEndAt)) fail('METADATA');
    }
    // Shared Step 3 schemas enforce nested strings, numbers and their formats;
    // no alternate candidate/video schema or coercion is introduced here.
    if (Object.hasOwn(source, 'metadata') &&
        !validate('archiveEntry', source.metadata, schema).valid) fail('METADATA');
    if (Object.hasOwn(source, 'livestream') &&
        !validate('live', { status: 'LIVE', lastSuccessfulCheckAt: source.observedAt,
          livestream: source.livestream }, schema).valid) fail('METADATA');
  }
  if (metadata.channel.id !== config.channelId ||
      metadata.channel.uploadsPlaylistId !== `UU${config.channelId.slice(2)}` ||
      (metadata.channel.handle !== undefined && !/^@[A-Za-z0-9_.-]{3,30}$/u.test(metadata.channel.handle))) fail('IDENTITY');
  const snapshot = { ...metadata, archive, state };
  try { validateSnapshot(snapshot, schema); } catch { fail('SNAPSHOT'); }
  if (!Number.isFinite(now) || archive.lastSuccessfulCheckAt !== state.lastSuccessfulCheckAt ||
      Date.parse(state.lastSuccessfulCheckAt) > now ||
      (state.status === 'STALE' && Date.parse(state.freshness.evaluatedAt) > now)) fail('TIMESTAMP');
  const checkpointTime = Date.parse(state.lastSuccessfulCheckAt);
  for (const source of metadata.sources) {
    if (Date.parse(source.observedAt) > checkpointTime ||
        (source.actualEndAt && Date.parse(source.actualEndAt) > Date.parse(source.observedAt))) fail('TIMESTAMP');
  }
  return snapshot;
}
