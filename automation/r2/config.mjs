// Trusted caller inputs only; importing this module never reads credentials or connects.
export const REPOSITORY = 'yzcreativetech/vca-muzon-website-uat';
export const REF = 'refs/heads/feature/youtube-live-archive';
export const LIMITS = Object.freeze({ pointer: 8192, manifest: 32768,
  payload: 134217728, aggregate: 268435456, depth: 16 });

export class RestoreError extends Error {
  constructor(code) { super(code); this.name = 'RestoreError'; this.code = code; }
}
export function fail(code) { throw new RestoreError(code); }

export function validateConfig(input) {
  if (!input || input.repository !== REPOSITORY || input.ref !== REF ||
      ['expectedCommit', 'commit', 'accountId', 'bucket', 'jurisdiction', 'channelId'].some(key => typeof input[key] !== 'string') ||
      !/^[a-f0-9]{40}$/u.test(input.expectedCommit) || input.commit !== input.expectedCommit ||
      !/^[a-f0-9]{32}$/u.test(input.accountId) ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(input.bucket) ||
      input.bucket.startsWith('xn--') ||
      !['default', 'eu', 'fedramp'].includes(input.jurisdiction) ||
      !/^UC[A-Za-z0-9_-]{22}$/u.test(input.channelId)) fail('CONFIG');
  // Approval binding must come from trusted operator configuration, never remote objects.
  const binding = input.approvedTarget;
  if (!binding || ['accountId', 'bucket', 'jurisdiction', 'channelId'].some(key =>
    binding[key] !== input[key])) fail('CONFIG');
  const suffix = input.jurisdiction === 'default' ? '' : `.${input.jurisdiction}`;
  const endpoint = `https://${input.accountId}${suffix}.r2.cloudflarestorage.com`;
  if (input.endpoint !== undefined && input.endpoint !== endpoint) fail('CONFIG');
  const credentials = input.credentials;
  if (!credentials || typeof credentials.accessKeyId !== 'string' ||
      !/^[A-Za-z0-9]{16,128}$/u.test(credentials.accessKeyId) ||
      typeof credentials.secretAccessKey !== 'string' ||
      !/^[A-Za-z0-9/+=_-]{32,256}$/u.test(credentials.secretAccessKey) ||
      Object.keys(credentials).some(key => !['accessKeyId', 'secretAccessKey'].includes(key))) fail('CONFIG');
  const limits = { ...LIMITS, ...input.limits };
  if (Object.keys(limits).some(key => !Object.hasOwn(LIMITS, key) ||
      !Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > LIMITS[key])) fail('CONFIG');
  const timeoutMs = input.timeoutMs ?? 15000;
  const maxRetries = input.maxRetries ?? 2;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) fail('CONFIG');
  const result = { repository: REPOSITORY, ref: REF, commit: input.commit,
    expectedCommit: input.expectedCommit, accountId: input.accountId, bucket: input.bucket,
    jurisdiction: input.jurisdiction, channelId: input.channelId, endpoint,
    approvedTarget: Object.freeze({ ...binding }), limits: Object.freeze(limits), timeoutMs, maxRetries };
  Object.defineProperty(result, 'credentials', { value: Object.freeze({ ...credentials }) });
  return Object.freeze(result);
}
