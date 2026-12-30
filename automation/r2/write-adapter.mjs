
import { fail } from './config.mjs';
import { generationValid } from './contracts.mjs';
import { prepareGenerationUpload } from './write-request.mjs';

const ALLOWED_FILES = new Set([
  'archive.json',
  'state.json',
  'metadata.json',
  'manifest.json'
]);

export function validUploadKey(key) {
  if (typeof key !== 'string') return false;

  const parts = key.split('/');

  return parts.length === 3 &&
    parts[0] === 'state' &&
    generationValid(parts[1]) &&
    ALLOWED_FILES.has(parts[2]);
}

// Writes are disabled by default.
// Enabled uploads require an explicitly supplied uploader.

export function createWriteAdapter({
  reader,
  uploader,
  enableWrites = false
} = {}) {
  if (!reader ||
      typeof reader.getObject !== 'function' ||
      typeof reader.listObjects !== 'function') {
    fail('STORAGE');
  }

  return Object.freeze({
    getObject: (key, options) =>
      reader.getObject(key, options),

    listObjects: (prefix, options) =>
      reader.listObjects(prefix, options),

    async putObject(key, {
      bytes,
      ifNoneMatch,
      signal
    } = {}) {
      if (!validUploadKey(key)) fail('KEY');
      if (ifNoneMatch !== '*') fail('CONDITION');

      // Writes remain disabled unless explicitly enabled
      // and a trusted uploader is provided.
      if (enableWrites !== true) fail('WRITE_DISABLED');

      if (!uploader ||
          typeof uploader.putObject !== 'function') {
        fail('STORAGE');
      }

      const request = prepareGenerationUpload({ key, bytes });

      const result = await uploader.putObject(
        request.key,
        {
          bytes: request.bytes,
          ifNoneMatch: request.ifNoneMatch,
          signal
        }
      );

      // Never claim a successful conditional upload
      // without an explicit acknowledgement.
      if (result?.conditionApplied !== '*') {
        fail('CONDITION');
      }

      return { conditionApplied: '*' };
    }
  });
}