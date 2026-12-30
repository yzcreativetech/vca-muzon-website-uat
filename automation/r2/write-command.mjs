
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { validateConfig } from './config.mjs';
import { prepareGenerationUpload } from './write-request.mjs';

// Prepares an AWS SDK command in memory only.
// Does not create a client, send requests, or contact Cloudflare.
export function prepareGenerationPutCommand({
  config: input,
  key,
  bytes
} = {}) {
  const config = validateConfig(input);
  const request = prepareGenerationUpload({ key, bytes });

  return new PutObjectCommand({
    Bucket: config.bucket,
    Key: request.key,
    Body: Buffer.from(request.bytes),
    IfNoneMatch: '*'
  });
}
