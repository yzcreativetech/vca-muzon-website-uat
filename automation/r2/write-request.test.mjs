
import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from './config.mjs';
import { prepareGenerationUpload } from './write-request.mjs';

const generation =
  'generation-11111111-1111-4111-8111-111111111111';

const path = name => `state/${generation}/${name}`;

test('prepares approved generation uploads', () => {
  for (const name of [
    'archive.json',
    'state.json',
    'metadata.json',
    'manifest.json'
  ]) {
    const request = prepareGenerationUpload({
      key: path(name),
      bytes: Buffer.from('{}')
    });

    assert.equal(request.key, path(name));
    assert.equal(request.ifNoneMatch, '*');
    assert.deepEqual(request.bytes, Buffer.from('{}'));
  }
});

test('rejects unsafe paths and the active pointer', () => {
  for (const key of [
    'state/current.json',
    path('extra.json'),
    `state/${generation}/../current.json`,
    '../current.json',
    ''
  ]) {
    assert.throws(
      () => prepareGenerationUpload({
        key,
        bytes: Buffer.from('{}')
      }),
      { code: 'KEY' }
    );
  }
});

test('rejects invalid byte inputs', () => {
  for (const bytes of [undefined, null, '{}', 123, {}]) {
    assert.throws(
      () => prepareGenerationUpload({
        key: path('archive.json'),
        bytes
      }),
      { code: 'SIZE' }
    );
  }
});

test('rejects empty files', () => {
  assert.throws(
    () => prepareGenerationUpload({
      key: path('archive.json'),
      bytes: Buffer.alloc(0)
    }),
    { code: 'SIZE' }
  );
});

test('enforces manifest size limits', () => {
  assert.throws(
    () => prepareGenerationUpload({
      key: path('manifest.json'),
      bytes: Buffer.alloc(LIMITS.manifest + 1)
    }),
    { code: 'SIZE' }
  );

  assert.doesNotThrow(
    () => prepareGenerationUpload({
      key: path('manifest.json'),
      bytes: Buffer.alloc(LIMITS.manifest)
    })
  );
});

test('copies bytes independently from the original', () => {
  const original = Uint8Array.from([1, 2, 3]);

  const request = prepareGenerationUpload({
    key: path('state.json'),
    bytes: original
  });

  original[0] = 99;

  assert.deepEqual(
    request.bytes,
    Buffer.from([1, 2, 3])
  );
});

test('copies only the supplied byte range', () => {
  const original = Uint8Array.from([99, 1, 2, 3, 99]);
  const selected = original.subarray(1, 4);

  const request = prepareGenerationUpload({
    key: path('metadata.json'),
    bytes: selected
  });

  assert.deepEqual(
    request.bytes,
    Buffer.from([1, 2, 3])
  );
});
