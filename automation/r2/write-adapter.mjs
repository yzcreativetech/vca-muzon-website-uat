
import { fail } from './config.mjs';
import { generationValid } from './contracts.mjs';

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

// Offline-only adapter. All remote writes are disabled.
export function createWriteAdapter({ reader } = {}) {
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

    async putObject(key, { ifNoneMatch } = {}) {
      if (!validUploadKey(key)) fail('KEY');
      if (ifNoneMatch !== '*') fail('CONDITION');

      // No network writes until separately approved.
      fail('WRITE_DISABLED');
    }
  });
}
