
import { readFile, writeFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  preparePublicGeneration,
  stagePublicGeneration,
  publishInitialPointer,
  inspectExistingPublication,
  verifyPublicUpdate,
  withPublicationLock,
  publishUpdatedPointer
} from './publish.mjs';

import test from 'node:test';
import assert from 'node:assert/strict';

const generation = 'generation-00000001-1111-4111-8111-111111111111';

test('prepares only public preaching JSON files', async () => {
  const schema = JSON.parse(
    await readFile(
      new URL('../data-contracts/schemas/contracts.schema.json', import.meta.url),
      'utf8')
  );

  const snapshot = {
    channel: {
      id: `UC${'T'.repeat(22)}`,
      title: 'TEST ONLY',
      uploadsPlaylistId: `UU${'T'.repeat(22)}`
    },
    sources: [],
    backfill: { nextPageToken: null },
    archive: {
      entries: [],
      lastSuccessfulCheckAt: '2026-10-19T04:00:00.000Z'
    },
    state: {
      status: 'OFFLINE',
      lastSuccessfulCheckAt: '2026-10-19T04:00:00.000Z'
    }
  };

  const result = preparePublicGeneration({
    generation,
    snapshot,
    schema
  });

  assert.deepEqual(Object.keys(result.files).sort(), [
    `${generation}/archive.json`,
    `${generation}/state.json`
  ]);

  assert.equal(result.pointer.key, 'current.json');
  assert.equal(JSON.parse(result.pointer.bytes).generation, generation);

  assert.deepEqual(
    JSON.parse(result.files[`${generation}/state.json`]),
    snapshot.state
  );

  assert.deepEqual(
    JSON.parse(result.files[`${generation}/archive.json`]),
    snapshot.archive
  );

  assert.equal(
    Object.keys(result.files).some(name => name.includes('metadata')),
    false
  );


  const outputDir = await mkdtemp(join(tmpdir(), 'vca-public-test-'));

  try {
    const saved = await stagePublicGeneration({
      generation,
      snapshot,
      schema,
      outputDir
    });

    assert.equal(saved.verified, true);
    assert.equal(saved.pointerUpdated, false);

    assert.deepEqual(
      (await readdir(join(outputDir, generation))).sort(),
      ['archive.json', 'state.json']
    );

    for (const name of ['archive.json', 'state.json']) {
      const actual = await readFile(join(outputDir, generation, name));
      assert.deepEqual(actual, result.files[`${generation}/${name}`]);
    }

    await assert.rejects(
      stagePublicGeneration({ generation, snapshot, schema, outputDir }),
      { code: 'EEXIST' }
    );

    await assert.rejects(
      readFile(join(outputDir, 'current.json')),
      { code: 'ENOENT' }
    );


    // Test: damaged JSON must not be published.
    const damagedGeneration =
      'generation-00000002-1111-4111-8111-111111111111';

    await stagePublicGeneration({
      generation: damagedGeneration,
      snapshot,
      schema,
      outputDir
    });

    await writeFile(
      join(outputDir, damagedGeneration, 'state.json'),
      '{"status":"BROKEN"}'
    );

    await assert.rejects(
      publishInitialPointer({
        generation: damagedGeneration,
        snapshot,
        schema,
        outputDir
      }),
      /PUBLIC_VERIFICATION_FAILED/
    );

    // The failed attempt must not create current.json.
    await assert.rejects(
      readFile(join(outputDir, 'current.json')),
      { code: 'ENOENT' }
    );



    // Publish the first pointer only after the files are verified.
    const published = await publishInitialPointer({
      generation,
      snapshot,
      schema,
      outputDir
    });

    assert.equal(published.pointerUpdated, true);

    const current = await readFile(
      join(outputDir, 'current.json'),
      'utf8'
    );

    assert.equal(JSON.parse(current).generation, generation);

    // A second attempt must not overwrite the existing pointer.
    await assert.rejects(
      publishInitialPointer({
        generation,
        snapshot,
        schema,
        outputDir
      }),
      { code: 'EEXIST' }
    );

    const unchanged = await readFile(
      join(outputDir, 'current.json'),
      'utf8'
    );

    assert.equal(unchanged, current);


    // Check that existing public data is valid.
    const inspected = await inspectExistingPublication({
      outputDir,
      schema
    });

    assert.equal(inspected.generation, generation);
    assert.deepEqual(
      inspected.pointerBytes,
      Buffer.from(current, 'utf8')
    );


    // Verify a newer generation without changing current.json.
    const nextGeneration =
      'generation-00000003-1111-4111-8111-111111111111';

    const nextSnapshot = structuredClone(snapshot);

    nextSnapshot.state.lastSuccessfulCheckAt =
      '2026-10-20T04:00:00.000Z';

    nextSnapshot.archive.lastSuccessfulCheckAt =
      '2026-10-20T04:00:00.000Z';

    await stagePublicGeneration({
      generation: nextGeneration,
      snapshot: nextSnapshot,
      schema,
      outputDir
    });

    const checked = await verifyPublicUpdate({
      outputDir,
      schema,
      generation: nextGeneration,
      snapshot: nextSnapshot
    });

    assert.equal(checked.previousGeneration, generation);
    assert.equal(checked.nextGeneration, nextGeneration);

    // Verification must not update the current pointer.
    assert.equal(
      await readFile(join(outputDir, 'current.json'), 'utf8'),
      current
    );


    // Older preaching data must be rejected.
    const staleSnapshot = structuredClone(nextSnapshot);

    staleSnapshot.state.lastSuccessfulCheckAt =
      '2026-10-18T04:00:00.000Z';

    staleSnapshot.archive.lastSuccessfulCheckAt =
      '2026-10-18T04:00:00.000Z';

    await assert.rejects(
      verifyPublicUpdate({
        outputDir,
        schema,
        generation: nextGeneration,
        snapshot: staleSnapshot
      }),
      /PUBLIC_HISTORY_REGRESSION/
    );

    // The existing public pointer must stay unchanged.
    assert.equal(
      await readFile(join(outputDir, 'current.json'), 'utf8'),
      current
    );



    // Damage the published state file.
    await writeFile(
      join(outputDir, generation, 'state.json'),
      '{"status":"BROKEN"}'
    );

    // The inspector must reject damaged public data.
    await assert.rejects(
      inspectExistingPublication({
        outputDir,
        schema
      }),
      /INVALID_CURRENT_PUBLIC_DATA/
    );

    // The pointer must remain unchanged.
    assert.equal(
      await readFile(join(outputDir, 'current.json'), 'utf8'),
      current
    );


  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }

});

test('rejects invalid generation names', () => {
  assert.throws(
    () => preparePublicGeneration({ generation: '../invalid' }),
    /INVALID_GENERATION/
  );
});


test('rejects an update that removes an existing preaching', async () => {
  const schema = JSON.parse(
    await readFile(
      new URL('../data-contracts/schemas/contracts.schema.json', import.meta.url),
      'utf8'
    )
  );

  // Create one valid test preaching.
  const preaching = {
    videoId: 'TEST_ONLY01',
    title: 'Sample Sunday Preaching',
    thumbnailUrl: 'https://example.invalid/thumbnail.jpg',
    watchUrl: 'https://www.youtube.com/watch?v=TEST_ONLY01',
    publishedAt: '2026-10-18T00:00:00.000Z'
  };

  const oldSnapshot = {
    channel: {
      id: `UC${'T'.repeat(22)}`,
      title: 'TEST ONLY',
      uploadsPlaylistId: `UU${'T'.repeat(22)}`
    },
    sources: [],
    backfill: { nextPageToken: null },
    archive: {
      entries: [preaching],
      lastSuccessfulCheckAt: '2026-10-19T04:00:00.000Z'
    },
    state: {
      status: 'OFFLINE',
      lastSuccessfulCheckAt: '2026-10-19T04:00:00.000Z'
    }
  };

  // Simulate a newer update that accidentally loses the preaching.
  const nextSnapshot = structuredClone(oldSnapshot);
  nextSnapshot.archive.entries = [];
  nextSnapshot.archive.lastSuccessfulCheckAt =
    '2026-10-20T04:00:00.000Z';
  nextSnapshot.state.lastSuccessfulCheckAt =
    '2026-10-20T04:00:00.000Z';

  const nextGeneration =
    'generation-00000004-1111-4111-8111-111111111111';

  const outputDir = await mkdtemp(join(tmpdir(), 'vca-history-test-'));

  try {
    // Publish the old, valid generation.
    await stagePublicGeneration({
      generation,
      snapshot: oldSnapshot,
      schema,
      outputDir
    });

    await publishInitialPointer({
      generation,
      snapshot: oldSnapshot,
      schema,
      outputDir
    });

    const originalPointer = await readFile(
      join(outputDir, 'current.json'),
      'utf8'
    );

    // Prepare the new generation with the preaching missing.
    await stagePublicGeneration({
      generation: nextGeneration,
      snapshot: nextSnapshot,
      schema,
      outputDir
    });

    // The update must be rejected.
    await assert.rejects(
      verifyPublicUpdate({
        outputDir,
        schema,
        generation: nextGeneration,
        snapshot: nextSnapshot
      }),
      /PUBLIC_HISTORY_LOSS/
    );

    // The original published version must remain selected.
    assert.equal(
      await readFile(join(outputDir, 'current.json'), 'utf8'),
      originalPointer
    );


    // Create a valid newer generation that keeps the old preaching.
    const validGeneration =
      'generation-00000005-1111-4111-8111-111111111111';

    const validSnapshot = structuredClone(oldSnapshot);

    validSnapshot.state.lastSuccessfulCheckAt =
      '2026-10-20T04:00:00.000Z';

    validSnapshot.archive.lastSuccessfulCheckAt =
      '2026-10-20T04:00:00.000Z';

    await stagePublicGeneration({
      generation: validGeneration,
      snapshot: validSnapshot,
      schema,
      outputDir
    });

    // Switch the public pointer to the new generation.
    const updated = await publishUpdatedPointer({
      outputDir,
      schema,
      generation: validGeneration,
      snapshot: validSnapshot
    });

    assert.equal(updated.pointerUpdated, true);
    assert.equal(updated.previousGeneration, generation);

    // The pointer now selects the new generation.
    const currentPointer = JSON.parse(
      await readFile(join(outputDir, 'current.json'), 'utf8')
    );

    assert.equal(currentPointer.generation, validGeneration);

    // The older preaching generation still exists.
    const previousArchive = JSON.parse(
      await readFile(
        join(outputDir, generation, 'archive.json'),
        'utf8'
      )
    );

    assert.equal(previousArchive.entries[0].videoId, 'TEST_ONLY01');

    // Publication must release the local lock.
    assert.equal(
      (await readdir(outputDir)).includes('.publish.lock'),
      false
    );


    // A damaged new generation must not replace valid public data.
    const pointerBeforeFailure = await readFile(
      join(outputDir, 'current.json')
    );

    const rejectedGeneration =
      'generation-00000006-1111-4111-8111-111111111111';

    const rejectedSnapshot = structuredClone(validSnapshot);

    rejectedSnapshot.state.lastSuccessfulCheckAt =
      '2026-10-21T04:00:00.000Z';

    rejectedSnapshot.archive.lastSuccessfulCheckAt =
      '2026-10-21T04:00:00.000Z';

    await stagePublicGeneration({
      generation: rejectedGeneration,
      snapshot: rejectedSnapshot,
      schema,
      outputDir
    });

    // Simulate damage to the new public JSON.
    await writeFile(
      join(outputDir, rejectedGeneration, 'state.json'),
      '{"status":"BROKEN"}'
    );

    await assert.rejects(
      publishUpdatedPointer({
        outputDir,
        schema,
        generation: rejectedGeneration,
        snapshot: rejectedSnapshot
      }),
      /PUBLIC_VERIFICATION_FAILED/
    );

    // Previously published data must remain selected.
    assert.deepEqual(
      await readFile(join(outputDir, 'current.json')),
      pointerBeforeFailure
    );

    // A failed update must also release the lock.
    assert.equal(
      (await readdir(outputDir)).includes('.publish.lock'),
      false
    );



  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});


test('publication lock prevents overlapping updates', async () => {
  const outputDir = await mkdtemp(
    join(tmpdir(), 'vca-lock-test-')
  );

  try {
    // First publisher gets the lock.
    const first = await withPublicationLock(
      outputDir,
      async () => {

        // A second publisher must be blocked.
        await assert.rejects(
          withPublicationLock(
            outputDir,
            async () => 'SHOULD_NOT_RUN'
          ),
          /PUBLICATION_BUSY/
        );

        return 'FIRST_FINISHED';
      }
    );

    assert.equal(first, 'FIRST_FINISHED');

    // A failed operation must also release the lock.
    await assert.rejects(
      withPublicationLock(outputDir, async () => {
        throw new Error('SIMULATED_FAILURE');
      }),
      /SIMULATED_FAILURE/
    );

    // Once released, another publisher may continue.
    const second = await withPublicationLock(
      outputDir,
      async () => 'SECOND_FINISHED'
    );

    assert.equal(second, 'SECOND_FINISHED');

    // No lock file should remain.
    assert.deepEqual(await readdir(outputDir), []);

  } finally {
    await rm(outputDir, {
      recursive: true,
      force: true
    });
  }
});
