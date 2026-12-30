
import test from 'node:test';
import assert from 'node:assert/strict';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { REPOSITORY, REF } from './config.mjs';
import { prepareGenerationPutCommand } from './write-command.mjs';

const generation =
  'generation-11111111-1111-4111-8111-111111111111';

const key = name => `state/${generation}/${name}`;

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

test('creates an AWS SDK PutObjectCommand', () => {
  const command = prepareGenerationPutCommand({
    config: config(),
    key: key('archive.json'),
    bytes: Buffer.from('{}')
  });

  assert.ok(command instanceof PutObjectCommand);
  assert.equal(command.input.Bucket, 'test-only-private-uat');
  assert.equal(command.input.Key, key('archive.json'));
  assert.deepEqual(command.input.Body, Buffer.from('{}'));
  assert.equal(command.input.IfNoneMatch, '*');
});

test('all approved generation files use create-only condition', () => {
  for (const name of [
    'archive.json',
    'state.json',
    'metadata.json',
    'manifest.json'
  ]) {
    const command = prepareGenerationPutCommand({
      config: config(),
      key: key(name),
      bytes: Buffer.from('{}')
    });

    assert.equal(command.input.IfNoneMatch, '*');
  }
});

test('cannot prepare an active-pointer upload', () => {
  assert.throws(
    () => prepareGenerationPutCommand({
      config: config(),
      key: 'state/current.json',
      bytes: Buffer.from('{}')
    }),
    { code: 'KEY' }
  );
});

test('rejects unapproved destination paths', () => {
  assert.throws(
    () => prepareGenerationPutCommand({
      config: config(),
      key: key('extra.json'),
      bytes: Buffer.from('{}')
    }),
    { code: 'KEY' }
  );
});

test('rejects invalid configuration', () => {
  const invalid = config();
  invalid.repository = 'wrong/repository';

  assert.throws(
    () => prepareGenerationPutCommand({
      config: invalid,
      key: key('archive.json'),
      bytes: Buffer.from('{}')
    }),
    { code: 'CONFIG' }
  );
});

test('rejects empty upload content', () => {
  assert.throws(
    () => prepareGenerationPutCommand({
      config: config(),
      key: key('archive.json'),
      bytes: Buffer.alloc(0)
    }),
    { code: 'SIZE' }
  );
});

test('copies original content before creating command', () => {
  const original = Uint8Array.from([1, 2, 3]);

  const command = prepareGenerationPutCommand({
    config: config(),
    key: key('state.json'),
    bytes: original
  });

  original[0] = 99;

  assert.deepEqual(command.input.Body, Buffer.from([1, 2, 3]));
});

test('does not include credentials in command input', () => {
  const command = prepareGenerationPutCommand({
    config: config(),
    key: key('metadata.json'),
    bytes: Buffer.from('{}')
  });

  assert.equal('credentials' in command.input, false);
  assert.equal('accessKeyId' in command.input, false);
  assert.equal('secretAccessKey' in command.input, false);
});


test('SDK sends create-only header to an offline request handler', async () => {
  let capturedRequest;

  const client = new S3Client({
    region: 'auto',
    endpoint: 'https://offline.invalid',
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'TEST_ONLY_ACCESS',
      secretAccessKey: 'TEST_ONLY_SECRET'
    },
    maxAttempts: 1,
    requestHandler: {
      async handle(request) {
        capturedRequest = request;
        // Stop here. No actual network request is made.
        throw new Error('OFFLINE_CAPTURE');
      },
      destroy() {}
    }
  });

  try {
    const command = prepareGenerationPutCommand({
      config: config(),
      key: key('archive.json'),
      bytes: Buffer.from('{}')
    });

    await assert.rejects(
      client.send(command),
      /OFFLINE_CAPTURE/
    );

    assert.ok(capturedRequest);
    assert.equal(capturedRequest.method, 'PUT');
    assert.equal(capturedRequest.hostname, 'offline.invalid');

    const headers = Object.fromEntries(
      Object.entries(capturedRequest.headers).map(
        ([name, value]) => [name.toLowerCase(), value]
      )
    );

    assert.equal(headers['if-none-match'], '*');
  } finally {
    client.destroy();
  }
});
