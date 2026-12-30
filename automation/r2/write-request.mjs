
import { LIMITS, fail } from './config.mjs';
import { validUploadKey } from './write-adapter.mjs';

// Builds upload information only.
// Does not create an SDK client or contact Cloudflare.
export function prepareGenerationUpload({ key, bytes } = {}) {
  if (!validUploadKey(key)) fail('KEY');

  if (!(bytes instanceof Uint8Array)) fail('SIZE');

  const maxBytes = key.endsWith('/manifest.json')
    ? LIMITS.manifest
    : LIMITS.payload;

  if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) {
    fail('SIZE');
  }

  // Take a separate copy so later changes to the original
  // buffer cannot change the prepared upload.
  return {
    key,
    bytes: Buffer.from(bytes),
    ifNoneMatch: '*'
  };
}
