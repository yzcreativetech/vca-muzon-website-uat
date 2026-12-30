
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


const mockReader = {
  async getObject() {
    return null;
  },
  async listObjects() {
    return [];
  }
};

const archiveKey = `state/${generation}/archive.json`;

test('supplied uploader stays disabled by default', async () => {
  let writes = 0;

  const adapter = createWriteAdapter({
    reader: mockReader,
    uploader: {
      async putObject() {
        writes++;
        return { conditionApplied: '*' };
      }
    }
  });

  await assert.rejects(
    adapter.putObject(archiveKey, {
      bytes: Buffer.from('{}'),
      ifNoneMatch: '*'
    }),
    { code: 'WRITE_DISABLED' }
  );

  assert.equal(writes, 0);
});

test('explicitly enabled mock uploader receives safe upload', async () => {
  const calls = [];

  const adapter = createWriteAdapter({
    reader: mockReader,
    enableWrites: true,
    uploader: {
      async putObject(key, options) {
        calls.push({ key, options });
        return { conditionApplied: '*' };
      }
    }
  });

  const original = Uint8Array.from([1, 2, 3]);
  const signal = new AbortController().signal;

  const result = await adapter.putObject(archiveKey, {
    bytes: original,
    ifNoneMatch: '*',
    signal
  });

  original[0] = 99;

  assert.deepEqual(result, { conditionApplied: '*' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, archiveKey);
  assert.equal(calls[0].options.ifNoneMatch, '*');
  assert.equal(calls[0].options.signal, signal);
  assert.deepEqual(
    calls[0].options.bytes,
    Buffer.from([1, 2, 3])
  );
});

test('enabled adapter rejects missing uploader and invalid bytes', async () => {
  const missingUploader = createWriteAdapter({
    reader: mockReader,
    enableWrites: true
  });

  await assert.rejects(
    missingUploader.putObject(archiveKey, {
      bytes: Buffer.from('{}'),
      ifNoneMatch: '*'
    }),
    { code: 'STORAGE' }
  );

  let writes = 0;

  const adapter = createWriteAdapter({
    reader: mockReader,
    enableWrites: true,
    uploader: {
      async putObject() {
        writes++;
        return { conditionApplied: '*' };
      }
    }
  });

  await assert.rejects(
    adapter.putObject(archiveKey, {
      bytes: Buffer.alloc(0),
      ifNoneMatch: '*'
    }),
    { code: 'SIZE' }
  );

  assert.equal(writes, 0);
});

test('enabled adapter refuses unconfirmed uploads and HTTP 412', async () => {
  for (const response of [
    undefined,
    {},
    { conditionApplied: 'wrong' }
  ]) {
    const adapter = createWriteAdapter({
      reader: mockReader,
      enableWrites: true,
      uploader: {
        async putObject() {
          return response;
        }
      }
    });

    await assert.rejects(
      adapter.putObject(archiveKey, {
        bytes: Buffer.from('{}'),
        ifNoneMatch: '*'
      }),
      { code: 'CONDITION' }
    );
  }

  const conflict = Object.assign(
    new Error('SIMULATED_CONFLICT'),
    { $metadata: { httpStatusCode: 412 } }
  );

  const adapter = createWriteAdapter({
    reader: mockReader,
    enableWrites: true,
    uploader: {
      async putObject() {
        throw conflict;
      }
    }
  });

  await assert.rejects(
    adapter.putObject(archiveKey, {
      bytes: Buffer.from('{}'),
      ifNoneMatch: '*'
    }),
    error => error === conflict
  );
});
