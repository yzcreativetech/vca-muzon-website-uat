
import { S3Client } from '@aws-sdk/client-s3';
import {
  RestoreError,
  fail,
  validateConfig
} from './config.mjs';
import { prepareGenerationPutCommand } from './write-command.mjs';

// A request handler must be explicitly supplied.
// No default network transport is created.
export function createUploadTransport(
  input,
  { requestHandler, enableWrites = false } = {}
) {
  if (!requestHandler ||
      typeof requestHandler.handle !== 'function' ||
      typeof requestHandler.destroy !== 'function') {
    fail('STORAGE');
  }

  const config = validateConfig(input);

  const client = new S3Client({
    endpoint: config.endpoint,
    region: 'auto',
    credentials: { ...config.credentials },
    maxAttempts: 1,
    forcePathStyle: true,
    followRegionRedirects: false,
    requestHandler
  });

  return Object.freeze({
    async putObject(key, {
      bytes,
      ifNoneMatch,
      signal
    } = {}) {
      if (ifNoneMatch !== '*') fail('CONDITION');
      if (enableWrites !== true) fail('WRITE_DISABLED');
      if (signal?.aborted) fail('ABORTED');

      const command = prepareGenerationPutCommand({
        config: input,
        key,
        bytes
      });

      try {
        await client.send(command, {
          abortSignal: signal
        });

        // The SDK accepted a successful conditional request.
        // Real R2 enforcement still requires separate testing.
        return { conditionApplied: '*' };
      } catch (error) {
        if (error instanceof RestoreError) throw error;

        const safe = new Error('TRANSPORT');

        if ([412, 429, 500, 502, 503, 504].includes(
          error?.$metadata?.httpStatusCode
        )) {
          safe.$metadata = {
            httpStatusCode: error.$metadata.httpStatusCode
          };
        }

        if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(
          error?.code
        )) {
          safe.code = error.code;
        }

        throw safe;
      }
    },

    close() {
      client.destroy();
    }
  });
}
