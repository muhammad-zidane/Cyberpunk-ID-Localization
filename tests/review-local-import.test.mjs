import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { enqueueLocalCandidates } from '../scripts/lib/review-queue.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reviewSchema = JSON.parse(
  fs.readFileSync(path.join(PROJECT_ROOT, 'schemas', 'review-queue-item.schema.json'), 'utf8')
);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-local-import-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function writeRows(name, rows) {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  return filePath;
}

function passRow(entryKey, text) {
  return {
    entryKey,
    field: 'femaleVariant',
    category: 'quest_main',
    sourceText: `source ${text}`,
    sanitizedOutput: `hasil ${text}`,
    validation: { status: 'pass', flags: [] },
    terms: [{ termId: 'lore_net' }],
  };
}

describe('local candidate import', () => {
  it('imports only pass rows, skips duplicates, and validates the schema', () => {
    const inputPath = writeRows('candidates.jsonl', [
      passRow('ep1::a::1', 'a'),
      passRow('ep1::b::2', 'b'),
      { ...passRow('ep1::c::3', 'c'), validation: { status: 'fail', flags: ['tag'] } },
      { ...passRow('ep1::d::4', 'd'), sanitizedOutput: '' },
    ]);
    const queuePath = path.join(tmpDir, 'queue.jsonl');
    const queue = {
      queuePath,
      items: [{ entryKey: 'ep1::a::1', field: 'femaleVariant' }],
    };

    const dry = enqueueLocalCandidates({
      queue,
      reviewSchema,
      inputPath,
      dryRun: true,
    });
    assert.equal(dry.imported, 1);
    assert.equal(dry.skippedExisting, 1);
    assert.equal(dry.skippedNotPass, 1);
    assert.equal(dry.skippedInvalid, 1);
    assert.equal(fs.existsSync(queuePath), false);

    const written = enqueueLocalCandidates({
      queue,
      reviewSchema,
      inputPath,
    });
    assert.equal(written.imported, 1);
    assert.equal(queue.items.length, 2);
    const persisted = JSON.parse(fs.readFileSync(queuePath, 'utf8').trim());
    assert.equal(persisted.entryKey, 'ep1::b::2');
    assert.equal(persisted.candidateTranslation, 'hasil b');
    assert.equal(persisted.status, 'pending');
    assert.deepEqual(persisted.glossaryHits, ['lore_net']);
  });

  it('skips slots already present after a previous import', () => {
    const inputPath = writeRows('again.jsonl', [passRow('ep1::b::2', 'b')]);
    const queuePath = path.join(tmpDir, 'queue2.jsonl');
    const queue = { queuePath, items: [] };

    const first = enqueueLocalCandidates({ queue, reviewSchema, inputPath });
    const second = enqueueLocalCandidates({ queue, reviewSchema, inputPath });

    assert.equal(first.imported, 1);
    assert.equal(second.imported, 0);
    assert.equal(second.skippedExisting, 1);
  });
});