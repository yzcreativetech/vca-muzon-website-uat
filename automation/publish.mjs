
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { validate } from '../data-contracts/validate.mjs';
import { validateSnapshot } from '../collector/output.mjs';
import { generationValid } from './r2/contracts.mjs';

// Prepare public JSON files without writing anything to disk.
export function preparePublicGeneration({
  generation,
  snapshot,
  schema
} = {}) {
  // Check the generation name.
  if (!generationValid(generation)) {
    throw new Error('INVALID_GENERATION');
  }

  // Check that all preaching data follows the existing rules.
  validateSnapshot(snapshot, schema);

  // Only these two files are allowed on the public website.
  const publicData = {
    'state.json': snapshot.state,
    'archive.json': snapshot.archive
  };

  const files = {};

  for (const [name, data] of Object.entries(publicData)) {
    files[`${generation}/${name}`] = Buffer.from(
      JSON.stringify(data, null, 2) + '\n',
      'utf8'
    );
  }

  // Keep the pointer separate so it can be published last.
  const pointer = {
    key: 'current.json',
    bytes: Buffer.from(
      JSON.stringify({ generation }, null, 2) + '\n',
      'utf8'
    )
  };

  return { generation, files, pointer };
}


export async function stagePublicGeneration({
  generation,
  snapshot,
  schema,
  outputDir
} = {}) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('INVALID_OUTPUT');
  }

  // Validate and prepare the public files first.
  const prepared = preparePublicGeneration({
    generation,
    snapshot,
    schema
  });

  // Create a NEW generation folder.
  // Never overwrite an existing generation.
  const generationDir = join(outputDir, generation);
  await fs.mkdir(generationDir);

  // Save only the two approved public files.
  for (const name of ['state.json', 'archive.json']) {
    const expected = prepared.files[`${generation}/${name}`];
    const destination = join(generationDir, name);

    // 'wx' prevents overwriting an existing file.
    await fs.writeFile(destination, expected, { flag: 'wx' });

    // Read the file again to confirm its contents.
    const actual = await fs.readFile(destination);

    if (!actual.equals(expected)) {
      throw new Error('PUBLIC_VERIFICATION_FAILED');
    }
  }

  return {
    generation,
    verified: true,
    pointerUpdated: false
  };
}


export async function publishInitialPointer({
  generation,
  snapshot,
  schema,
  outputDir
} = {}) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('INVALID_OUTPUT');
  }

  const prepared = preparePublicGeneration({
    generation,
    snapshot,
    schema
  });

  const folder = join(outputDir, generation);

  // Confirm that only the two approved public files exist.
  const entries = await fs.readdir(folder, {
    withFileTypes: true
  });

  const names = entries.map(entry => entry.name).sort();

  if (
    names.join(',') !== 'archive.json,state.json' ||
    entries.some(entry => !entry.isFile())
  ) {
    throw new Error('INVALID_PUBLIC_FILES');
  }

  // Verify the exact bytes before publishing the pointer.
  for (const name of ['state.json', 'archive.json']) {
    const actual = await fs.readFile(join(folder, name));
    const expected = prepared.files[`${generation}/${name}`];

    if (!actual.equals(expected)) {
      throw new Error('PUBLIC_VERIFICATION_FAILED');
    }
  }

  // Use a unique temporary filename.
  const { randomUUID } = await import('node:crypto');
  const temporary = join(outputDir, `.current-${randomUUID()}.tmp`);
  const current = join(outputDir, 'current.json');

  await fs.writeFile(temporary, prepared.pointer.bytes, {
    flag: 'wx'
  });

  try {
    const saved = await fs.readFile(temporary);

    if (!saved.equals(prepared.pointer.bytes)) {
      throw new Error('POINTER_VERIFICATION_FAILED');
    }

    // Create current.json only if it does not already exist.
    // The complete temporary file is linked atomically.
    await fs.link(temporary, current);

    return {
      generation,
      pointerUpdated: true
    };
  } finally {
    // Removing the temporary name does not remove current.json.
    await fs.rm(temporary, { force: true });
  }
}


export async function inspectExistingPublication({
  outputDir,
  schema
} = {}) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('INVALID_OUTPUT');
  }

  // Read the existing public pointer.
  const pointerBytes = await fs.readFile(
    join(outputDir, 'current.json')
  );

  let pointer;

  try {
    pointer = JSON.parse(pointerBytes.toString('utf8'));
  } catch {
    throw new Error('INVALID_CURRENT_POINTER');
  }

  if (
    !pointer ||
    Array.isArray(pointer) ||
    typeof pointer !== 'object' ||
    Object.keys(pointer).length !== 1 ||
    !generationValid(pointer.generation)
  ) {
    throw new Error('INVALID_CURRENT_POINTER');
  }

  // Read the previous published files.
  const folder = join(outputDir, pointer.generation);

  let state;
  let archive;

  try {
    state = JSON.parse(
      await fs.readFile(join(folder, 'state.json'), 'utf8')
    );

    archive = JSON.parse(
      await fs.readFile(join(folder, 'archive.json'), 'utf8')
    );
  } catch {
    throw new Error('INVALID_CURRENT_PUBLIC_DATA');
  }

  // Both public files must follow the existing schemas.
  if (
    !validate('state', state, schema).valid ||
    !validate('archiveCollection', archive, schema).valid ||
    state.lastSuccessfulCheckAt !== archive.lastSuccessfulCheckAt
  ) {
    throw new Error('INVALID_CURRENT_PUBLIC_DATA');
  }

  return {
    generation: pointer.generation,
    pointerBytes
  };
}


export async function verifyPublicUpdate({
  outputDir,
  schema,
  generation,
  snapshot
} = {}) {
  // Check the currently published data.
  const previous = await inspectExistingPublication({
    outputDir,
    schema
  });

  // Check and prepare the new data.
  const next = preparePublicGeneration({
    generation,
    snapshot,
    schema
  });

  if (previous.generation === generation) {
    throw new Error('SAME_GENERATION');
  }

  // Read the previous preaching information.
  const previousFolder = join(outputDir, previous.generation);

  const oldState = JSON.parse(
    await fs.readFile(join(previousFolder, 'state.json'), 'utf8')
  );

  const oldArchive = JSON.parse(
    await fs.readFile(join(previousFolder, 'archive.json'), 'utf8')
  );

  // Do not replace newer data with older data.
  if (
    Date.parse(snapshot.state.lastSuccessfulCheckAt) <
    Date.parse(oldState.lastSuccessfulCheckAt)
  ) {
    throw new Error('PUBLIC_HISTORY_REGRESSION');
  }

  // Do not accidentally remove previously published preachings.
  const newIds = new Set(
    snapshot.archive.entries.map(entry => entry.videoId)
  );

  if (oldArchive.entries.some(entry => !newIds.has(entry.videoId))) {
    throw new Error('PUBLIC_HISTORY_LOSS');
  }

  // Check that the new generation contains exactly two files.
  const folder = join(outputDir, generation);
  const entries = await fs.readdir(folder, { withFileTypes: true });

  if (
    entries.map(entry => entry.name).sort().join(',') !==
      'archive.json,state.json' ||
    entries.some(entry => !entry.isFile())
  ) {
    throw new Error('INVALID_PUBLIC_FILES');
  }

  // Verify both new files before allowing a pointer update.
  for (const name of ['state.json', 'archive.json']) {
    const actual = await fs.readFile(join(folder, name));
    const expected = next.files[`${generation}/${name}`];

    if (!actual.equals(expected)) {
      throw new Error('PUBLIC_VERIFICATION_FAILED');
    }
  }

  return {
    previousGeneration: previous.generation,
    nextGeneration: generation,
    expectedPointerBytes: previous.pointerBytes,
    newPointerBytes: next.pointer.bytes
  };
}


export async function withPublicationLock(outputDir, action) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) {
    throw new Error('INVALID_OUTPUT');
  }

  if (typeof action !== 'function') {
    throw new Error('INVALID_ACTION');
  }

  const lockPath = join(outputDir, '.publish.lock');
  let lock;

  // Only one cooperating publisher can create this file.
  try {
    lock = await fs.open(lockPath, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error('PUBLICATION_BUSY');
    }
    throw error;
  }

  try {
    return await action();
  } finally {
    // Never remove the lock if closing it fails.
    await lock.close();
    await fs.unlink(lockPath);
  }
}


export async function publishUpdatedPointer({
  outputDir,
  schema,
  generation,
  snapshot
} = {}) {
  return withPublicationLock(outputDir, async () => {
    // Check the old and new generations while holding the lock.
    const checked = await verifyPublicUpdate({
      outputDir,
      schema,
      generation,
      snapshot
    });

    const currentPath = join(outputDir, 'current.json');

    async function confirmOriginalPointer() {
      const actual = await fs.readFile(currentPath);

      if (!actual.equals(checked.expectedPointerBytes)) {
        throw new Error('PUBLIC_POINTER_CHANGED');
      }
    }

    await confirmOriginalPointer();

    const { randomUUID } = await import('node:crypto');
    const temporary = join(
      outputDir,
      `.current-${randomUUID()}.tmp`
    );

    let temporaryCreated = false;

    try {
      // Prepare the replacement without changing current.json.
      await fs.writeFile(temporary, checked.newPointerBytes, {
        flag: 'wx'
      });
      temporaryCreated = true;

      const saved = await fs.readFile(temporary);

      if (!saved.equals(checked.newPointerBytes)) {
        throw new Error('POINTER_VERIFICATION_FAILED');
      }

      // Check the old pointer again immediately before switching.
      await confirmOriginalPointer();

      // Replace the pointer using a same-directory rename.
      await fs.rename(temporary, currentPath);
      temporaryCreated = false;

      // Confirm which generation is now selected.
      const published = await fs.readFile(currentPath);

      if (!published.equals(checked.newPointerBytes)) {
        throw new Error('PUBLIC_POINTER_UNCERTAIN');
      }

      return {
        previousGeneration: checked.previousGeneration,
        generation,
        pointerUpdated: true
      };
    } finally {
      if (temporaryCreated) {
        await fs.rm(temporary, { force: true });
      }
    }
  });
}
