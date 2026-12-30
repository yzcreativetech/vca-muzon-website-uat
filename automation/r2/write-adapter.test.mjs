
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validUploadKey,
  createWriteAdapter
} from './write-adapter.mjs';

const generation =
  'generation-11111111-1111-4111-8111-111111111111';

function fixture() {
  const calls = [];

  const reader = {
    async getObject(key) {
      calls.push(['get', key]);
      return null;
    },

    async listObjects(prefix) {
      calls.push(['list', prefix]);
      return [];
    }
  };

  return {
    calls,
    adapter: createWriteAdapter({ reader })
  };
}

test('accepts only approved generation paths', () => {
  for (const name of [
    'archive.json',
    'state.json',
    'metadata.json',
    'manifest.json'
  ]) {
    assert.equal(
      validUploadKey(`state/${generation}/${name}`),
      true
    );
  }

  for (const key of [
    'state/current.json',
    `state/${generation}/extra.json`,
    `state/${generation}/../current.json`,
    '../current.json',
    '',
    null
  ]) {
    assert.equal(validUploadKey(key), false);
  }
});

test('never exposes pointer or delete methods', () => {
  const { adapter } = fixture();

  assert.equal(Object.isFrozen(adapter), true);
  assert.equal('putPointer' in adapter, false);
  assert.equal('deleteObject' in adapter, false);
});

test('valid uploads remain disabled', async () => {
  const { adapter, calls } = fixture();

  await assert.rejects(
    adapter.putObject(
      `state/${generation}/archive.json`,
      { ifNoneMatch: '*', bytes: Buffer.from('{}') }
    ),
    { code: 'WRITE_DISABLED' }
  );

  assert.deepEqual(calls, []);
});

test('missing conditions are rejected', async () => {
  const { adapter, calls } = fixture();

  await assert.rejects(
    adapter.putObject(
      `state/${generation}/archive.json`,
      { bytes: Buffer.from('{}') }
    ),
    { code: 'CONDITION' }
  );

  assert.deepEqual(calls, []);
});

test('invalid paths are rejected before storage calls', async () => {
  const { adapter, calls } = fixture();

  await assert.rejects(
    adapter.putObject(
      'state/current.json',
      { ifNoneMatch: '*', bytes: Buffer.from('{}') }
    ),
    { code: 'KEY' }
  );

  assert.deepEqual(calls, []);
});

test('missing read adapter is rejected', () => {
  assert.throws(
    () => createWriteAdapter(),
    { code: 'STORAGE' }
  );
});
