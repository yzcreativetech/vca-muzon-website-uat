import { Readable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPOSITORY, REF } from './config.mjs';
import { createUploadTransport } from './upload-transport.mjs';
import { createWriteAdapter } from './write-adapter.mjs';

const generation =
  'generation-11111111-1111-4111-8111-111111111111';

const archiveKey = `state/${generation}/archive.json`;

function config() {
  const target = {
    accountId: 'a'.repeat(32),
    bucket: 'test-only-private-uat',
    jurisdiction: 'default',
    channelId: `UC${'T'.repeat(22)}`
  };

  return {
    repository: REPOSITORY,
    ref: REF,
    commit: '1'.repeat(40),
    expectedCommit: '1'.repeat(40),
    ...target,
    approvedTarget: target,
    credentials: {
      accessKeyId: 'TESTONLYNOTREAL000',
      secretAccessKey: 'TESTONLYNOTREAL'.repeat(4)
    },
    timeoutMs: 100,
    maxRetries: 2
  };
}

function fakeHandler(handle) {
  return {
    handle,
    destroy() {}
  };
}

test('rejects missing request handler', () => {
  assert.throws(
    () => createUploadTransport(config()),
    { code: 'STORAGE' }
  );
});

test('upload transport stays disabled by default', async () => {
  let requests = 0;

  const transport = createUploadTransport(config(), {
    requestHandler: fakeHandler(async () => {
      requests++;
      throw new Error('UNEXPECTED_REQUEST');
    })
  });

  try {
    await assert.rejects(
      transport.putObject(archiveKey, {
        bytes: Buffer.from('{}'),
        ifNoneMatch: '*'
      }),
      { code: 'WRITE_DISABLED' }
    );

    assert.equal(requests, 0);
  } finally {
    transport.close();
  }
});

test('explicitly enabled fake transport sends conditional PUT', async () => {
  let request;

  const transport = createUploadTransport(config(), {
    enableWrites: true,
    requestHandler: fakeHandler(async captured => {
      request = captured;

      // Simulated success. No network request.
      return {
        response: {
          statusCode: 200,
          headers: {
            'content-length': '0'
          },
          body: Readable.from([])
        }
      };
    })
  });

  try {
    const result = await transport.putObject(archiveKey, {
      bytes: Buffer.from('{}'),
      ifNoneMatch: '*'
    });

    assert.deepEqual(result, { conditionApplied: '*' });
    assert.ok(request);
    assert.equal(request.method, 'PUT');

    const headers = Object.fromEntries(
      Object.entries(request.headers).map(
        ([name, value]) => [name.toLowerCase(), value]
      )
    );

    assert.equal(headers['if-none-match'], '*');
  } finally {
    transport.close();
  }
});

test('simulated HTTP 412 remains a conflict', async () => {
  const transport = createUploadTransport(config(), {
    enableWrites: true,
    requestHandler: fakeHandler(async () => ({
      response: {
        statusCode: 412,
        headers: {
          'content-type': 'application/xml'
        },
        body: '<Error><Code>PreconditionFailed</Code></Error>'
      }
    }))
  });

  try {
    await assert.rejects(
      transport.putObject(archiveKey, {
        bytes: Buffer.from('{}'),
        ifNoneMatch: '*'
      }),
      error =>
        error.message === 'TRANSPORT' &&
        error.$metadata?.httpStatusCode === 412
    );
  } finally {
    transport.close();
  }
});


test('guarded adapter connects to the fake upload transport', async () => {
  let requests = 0;

  const transport = createUploadTransport(config(), {
    enableWrites: true,
    requestHandler: fakeHandler(async request => {
      requests++;

      assert.equal(request.method, 'PUT');
      assert.equal(request.headers['if-none-match'], '*');

      return {
        response: {
          statusCode: 200,
          headers: { 'content-length': '0' },
          body: Readable.from([])
        }
      };
    })
  });

  const adapter = createWriteAdapter({
    reader: {
      async getObject() {
        return null;
      },
      async listObjects() {
        return [];
      }
    },
    uploader: transport,
    enableWrites: true
  });

  try {
    const result = await adapter.putObject(archiveKey, {
      bytes: Buffer.from('{}'),
      ifNoneMatch: '*'
    });

    assert.deepEqual(result, { conditionApplied: '*' });
    assert.equal(requests, 1);

    await assert.rejects(
      adapter.putObject('state/current.json', {
        bytes: Buffer.from('{}'),
        ifNoneMatch: '*'
      }),
      { code: 'KEY' }
    );

    assert.equal(requests, 1);
  } finally {
    transport.close();
  }
});
