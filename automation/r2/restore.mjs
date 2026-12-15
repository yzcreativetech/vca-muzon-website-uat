import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { createStore } from '../../collector/output.mjs';
import { validateConfig, RestoreError, fail } from './config.mjs';
import { createTransport, boundedOperation, readObject } from './client.mjs';
import { PAYLOADS, strictJSON, sha256, validatePointer, validateManifest,
  verifyBytes, validatePayloads } from './contracts.mjs';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const git = promisify(execFile);
async function executionTarget(config, targetIO) {
  const options = { cwd: repositoryRoot, windowsHide: true, timeout: 5000, maxBuffer: 4096 };
  for (const [args, expected] of [
    [['rev-parse', 'HEAD'], config.commit],
    [['symbolic-ref', 'HEAD'], config.ref],
    [['remote', 'get-url', 'origin'], `https://github.com/${config.repository}.git`]
  ]) {
    let result;
    try { result = await targetIO('git', args, options); } catch { fail('TARGET'); }
    if (result.stdout.trim() !== expected) fail('TARGET');
  }
}
function within(root, target) {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

// io and targetIO are trusted dependency-injection boundaries. targetIO is a Git
// command runner for deterministic tests; production defaults to real execFile.
// Neither configuration nor environment variables can select a bypass.
export async function restoreSnapshot({ config: input, transport, clock = Date.now, io = fs,
  targetIO = git, signal } = {}) {
  let workspace; let workspaceIdentity; let parent; let ownedTransport;
  async function checkDirectory(path) {
    const stat = await io.lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory() || await io.realpath(path) !== path) fail('WORKSPACE');
    return stat;
  }
  async function checkWorkspace() {
    const stat = await checkDirectory(workspace);
    if (stat.dev !== workspaceIdentity.dev || stat.ino !== workspaceIdentity.ino) fail('WORKSPACE');
  }
  async function cleanup() {
    if (!workspace) return;
    await checkWorkspace();
    // rm never follows child directory links. The root identity is checked first.
    await io.rm(workspace, { recursive: true, force: false });
    workspace = undefined;
  }
  try {
    const config = validateConfig(input);
    if (signal?.aborted) fail('ABORTED');
    await executionTarget(config, targetIO);
    const now = new Date(clock()).getTime();
    if (!Number.isFinite(now)) fail('CONFIG');
    const root = await io.realpath(repositoryRoot);
    parent = await io.realpath(tmpdir());
    if (within(root, parent) || within(parent, root)) fail('WORKSPACE');
    await checkDirectory(parent);
    workspace = await io.mkdtemp(join(parent, 'vca-r2-restore-'));
    if (!within(parent, workspace) || within(root, workspace)) { workspace = undefined; fail('WORKSPACE'); }
    workspaceIdentity = await checkDirectory(workspace);
    await io.chmod(workspace, 0o700);
    const schema = JSON.parse(await fs.readFile(new URL('../../data-contracts/schemas/contracts.schema.json', import.meta.url), 'utf8'));
    const remote = transport || (ownedTransport = createTransport(config));
    const first = await readObject(remote, 'state/current.json', config.limits.pointer, config, signal);
    if (typeof first.etag !== 'string' || !first.etag || first.etag.length > 1024 || /[\r\n]/u.test(first.etag)) fail('ETAG');
    const pointer = validatePointer(strictJSON(first.bytes, config.limits.pointer, config.limits.depth));
    const prefix = `state/${pointer.generation}/`;
    const manifestObject = await readObject(remote, `${prefix}manifest.json`, config.limits.manifest, config, signal);
    if (sha256(manifestObject.bytes) !== pointer.manifestSha256) fail('INTEGRITY');
    const manifest = validateManifest(strictJSON(manifestObject.bytes, config.limits.manifest, config.limits.depth),
      pointer, config, manifestObject.bytes.length);
    const expectedKeys = [...PAYLOADS, 'manifest.json'].map(name => `${prefix}${name}`).sort();
    const keys = await boundedOperation(async attemptSignal => {
      const result = await remote.listObjects(prefix, { signal: attemptSignal });
      if (!Array.isArray(result) || result.length !== 4 || result.some(key => typeof key !== 'string') ||
          JSON.stringify([...result].sort()) !== JSON.stringify(expectedKeys)) fail('OBJECT_SET');
      return result;
    }, config, signal);
    if (keys.length !== 4) fail('OBJECT_SET');
    const bytes = {}; const parsed = {}; let total = manifestObject.bytes.length;
    for (const name of PAYLOADS) {
      const entry = manifest.files[name];
      const object = await readObject(remote, `${prefix}${name}`,
        Math.min(entry.byteLength, config.limits.aggregate - total), config, signal);
      if (object.bytes.length > config.limits.aggregate - total) fail('SIZE');
      total += object.bytes.length;
      verifyBytes(object.bytes, entry);
      bytes[name] = object.bytes;
      parsed[name.slice(0, -5)] = strictJSON(object.bytes, config.limits.payload, config.limits.depth);
    }
    const verifiedSnapshot = validatePayloads(parsed, schema, config, now);
    const generationDir = join(workspace, pointer.generation);
    await checkWorkspace();
    await io.mkdir(generationDir, { mode: 0o700 });
    await checkDirectory(generationDir);
    async function write(path, content) {
      if (signal?.aborted) fail('ABORTED');
      await checkWorkspace();
      await checkDirectory(generationDir);
      if (!within(workspace, path)) fail('WORKSPACE');
      const handle = await io.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
        (constants.O_NOFOLLOW || 0), 0o600);
      try { await handle.writeFile(content); } finally { await handle.close(); }
      const stat = await io.lstat(path);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 ||
          await io.realpath(path) !== path) fail('WORKSPACE');
    }
    for (const name of PAYLOADS) await write(join(generationDir, name), bytes[name]);
    // Pointer is deliberately last. Bind every byte consumed by the existing
    // store reader to the remote verification, including its selected pointer.
    await write(join(workspace, 'current.json'), first.bytes);
    const localPointerPath = join(workspace, 'current.json');
    const expectedFiles = new Map([[localPointerPath, first.bytes],
      ...PAYLOADS.map(name => [join(generationDir, name), bytes[name]])]);
    const consumedFiles = new Set();
    async function readVerified(path, encoding) {
      if (!expectedFiles.has(path)) fail('LOCAL_INTEGRITY');
      let content;
      try { content = await io.readFile(path); } catch { fail('LOCAL_INTEGRITY'); }
      if (!(content instanceof Uint8Array) ||
          !Buffer.from(content).equals(expectedFiles.get(path))) fail('LOCAL_INTEGRITY');
      consumedFiles.add(path);
      return encoding === 'utf8' ? Buffer.from(content).toString('utf8') : content;
    }
    async function verifyLocalPointer() {
      try {
        const local = validatePointer(strictJSON(await readVerified(localPointerPath),
          config.limits.pointer, config.limits.depth));
        if (local.generation !== pointer.generation || local.revision !== pointer.revision ||
            local.manifestSha256 !== pointer.manifestSha256) fail('LOCAL_INTEGRITY');
      } catch { fail('LOCAL_INTEGRITY'); }
    }
    let snapshot;
    try {
      await verifyLocalPointer();
      consumedFiles.clear();
      snapshot = await createStore(workspace, schema, { io: { ...io, readFile: readVerified } }).read();
      if (consumedFiles.size !== expectedFiles.size ||
          !isDeepStrictEqual(snapshot, verifiedSnapshot)) fail('LOCAL_INTEGRITY');
      await verifyLocalPointer();
    } catch { fail('LOCAL_INTEGRITY'); }
    let final;
    try { final = await readObject(remote, 'state/current.json', config.limits.pointer, config, signal,
      { ifMatch: first.etag }); }
    catch (error) {
      if (error instanceof RestoreError && error.code === 'MISSING_OBJECT') fail('BASE_CHANGED');
      throw error;
    }
    if (final.etag !== first.etag || !final.bytes.equals(first.bytes)) fail('BASE_CHANGED');
    const latest = validatePointer(strictJSON(final.bytes, config.limits.pointer, config.limits.depth));
    if (latest.generation !== pointer.generation || latest.revision !== pointer.revision) fail('BASE_CHANGED');
    await checkWorkspace();
    await verifyLocalPointer();
    for (const name of PAYLOADS) await readVerified(join(generationDir, name));
    if (signal?.aborted) fail('ABORTED');
    const result = { ok: true, snapshot, workspace,
      base: { generation: pointer.generation, revision: pointer.revision,
        etag: first.etag, manifestSha256: pointer.manifestSha256 },
      async dispose() { try { await cleanup(); } catch { fail('CLEANUP'); } } };
    return result;
  } catch (error) {
    let cleanupFailed = false;
    try { await cleanup(); } catch { cleanupFailed = true; }
    return { ok: false, error: { code: error instanceof RestoreError ? error.code : 'RESTORE' },
      ...(cleanupFailed ? { cleanupError: { code: 'CLEANUP' } } : {}) };
  } finally { ownedTransport?.close(); }
}
