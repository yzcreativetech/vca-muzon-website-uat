import { S3Client, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { RestoreError, fail, validateConfig } from './config.mjs';
import { generationValid } from './contracts.mjs';

function keyValid(key) {
  if (key === 'state/current.json') return true;
  const parts = key.split('/');
  return parts.length === 3 && parts[0] === 'state' && generationValid(parts[1]) &&
    ['manifest.json', 'archive.json', 'state.json', 'metadata.json'].includes(parts[2]);
}

// Exposes no SDK client or generic send method to callers.
export function createTransport(input, { requestHandler } = {}) {
  const config = validateConfig(input);
  const client = new S3Client({ endpoint: config.endpoint, region: 'auto',
    // SDK credential middleware annotates its private copy with feature metadata.
    credentials: { ...config.credentials }, maxAttempts: 1, forcePathStyle: true,
    followRegionRedirects: false, ...(requestHandler ? { requestHandler } : {
      requestHandler: { connectionTimeout: config.timeoutMs, requestTimeout: config.timeoutMs }
    }) });
  async function send(command, signal) {
    try { return await client.send(command, { abortSignal: signal }); }
    catch (error) {
      const safe = new Error('TRANSPORT');
      if (error?.name === 'NoSuchKey') safe.name = 'NoSuchKey';
      if ([404, 412, 429, 500, 502, 503, 504].includes(error?.$metadata?.httpStatusCode)) {
        safe.$metadata = { httpStatusCode: error.$metadata.httpStatusCode };
      }
      if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.code)) safe.code = error.code;
      throw safe;
    }
  }
  return Object.freeze({
    async getObject(key, { signal, ifMatch }) {
      if (!keyValid(key)) fail('KEY');
      if (ifMatch !== undefined && (typeof ifMatch !== 'string' || !ifMatch ||
          ifMatch.length > 1024 || /[\r\n]/u.test(ifMatch))) fail('ETAG');
      const response = await send(new GetObjectCommand({ Bucket: config.bucket, Key: key,
        ...(ifMatch === undefined ? {} : { IfMatch: ifMatch }) }), signal);
      // A successful conditional response acknowledges the exact condition sent.
      return { body: response.Body, contentLength: response.ContentLength, etag: response.ETag,
        conditionApplied: ifMatch };
    },
    async listObjects(prefix, { signal }) {
      const parts = prefix.split('/');
      if (parts.length !== 3 || parts[0] !== 'state' || !generationValid(parts[1]) || parts[2] !== '') fail('KEY');
      const response = await send(new ListObjectsV2Command({ Bucket: config.bucket,
        Prefix: prefix, MaxKeys: 5 }), signal);
      if (response.IsTruncated) fail('OBJECT_SET');
      return (response.Contents || []).map(item => item.Key);
    },
    close() { client.destroy(); }
  });
}

function transient(error) {
  return [429, 500, 502, 503, 504].includes(error?.$metadata?.httpStatusCode) ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.code);
}

// Timeout spans both response headers and the entire streamed body, even for mocks
// that ignore AbortSignal. No raw transport error ever crosses this boundary.
export async function boundedOperation(action, config, signal) {
  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    if (signal?.aborted) fail('ABORTED');
    const controller = new AbortController();
    let timer; let rejectStop;
    const stopped = new Promise((_, reject) => { rejectStop = reject; });
    function abort() { controller.abort(); rejectStop(new RestoreError('ABORTED')); }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { controller.abort(); rejectStop(new RestoreError('TIMEOUT')); }, config.timeoutMs);
    try {
      return await Promise.race([Promise.resolve().then(() => action(controller.signal)), stopped]);
    } catch (error) {
      if (signal?.aborted) fail('ABORTED');
      if (error instanceof RestoreError) throw error;
      if (error?.$metadata?.httpStatusCode === 412) fail('BASE_CHANGED');
      if (attempt < config.maxRetries && transient(error)) continue;
      fail(error?.$metadata?.httpStatusCode === 404 || error?.name === 'NoSuchKey' ? 'MISSING_OBJECT' : 'TRANSPORT');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  }
}

export async function readObject(transport, key, maximum, config, signal, { ifMatch } = {}) {
  if (!keyValid(key)) fail('KEY');
  if (ifMatch !== undefined && (typeof ifMatch !== 'string' || !ifMatch ||
      ifMatch.length > 1024 || /[\r\n]/u.test(ifMatch))) fail('ETAG');
  return boundedOperation(async attemptSignal => {
    const response = await transport.getObject(key, { signal: attemptSignal,
      ...(ifMatch === undefined ? {} : { ifMatch }) });
    const body = response?.body;
    function stopBody() { body?.destroy?.(); }
    attemptSignal.addEventListener('abort', stopBody, { once: true });
    try {
      if (attemptSignal.aborted) fail('ABORTED');
      if (ifMatch !== undefined && response?.conditionApplied !== ifMatch) fail('BASE_CHANGED');
      if (!Number.isSafeInteger(response.contentLength) || response.contentLength < 0 ||
          response.contentLength > maximum) fail('SIZE');
      if (!body || typeof body[Symbol.asyncIterator] !== 'function') fail('STREAM');
      const chunks = []; let size = 0;
      for await (const chunk of body) {
        if (attemptSignal.aborted) fail('ABORTED');
        if (!(chunk instanceof Uint8Array)) fail('STREAM');
        size += chunk.byteLength;
        if (size > maximum || size > response.contentLength) fail('SIZE');
        chunks.push(Buffer.from(chunk));
      }
      if (size !== response.contentLength) fail('TRUNCATED');
      return { bytes: Buffer.concat(chunks, size), etag: response.etag };
    } finally { attemptSignal.removeEventListener('abort', stopBody); stopBody(); }
  }, config, signal);
}
