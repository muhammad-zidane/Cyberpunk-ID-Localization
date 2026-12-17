import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendJsonlChecked,
  CorruptedJsonlMidFileError,
  loadIncrementalJsonl,
} from '../scripts/lib/translation-storage.mjs';
import { loadTmStore, lookupTmMatch, recordTmEntry } from '../scripts/lib/tm-store.mjs';
import {
  hashFileSha256Cached,
  isForcedFullHashVerify,
} from '../scripts/lib/baseline-freshness.mjs';

const VALID_SHA = 'A'.repeat(64);

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'incremental-storage-'));
}

test('incremental loader reuses sidecar, applies appended tail, and recovers torn tail', () => {
  const dir = makeTempDir();
  const logPath = path.join(dir, 'state.jsonl');
  const quarantineDir = path.join(dir, 'quarantine');

  const load = () =>
    loadIncrementalJsonl({
      filePath: logPath,
      sidecarPath: `${logPath}.cache.gz`,
      quarantineDir,
      initState: () => [],
      applyRecord: (items, rec) => items.push(rec.id),
      serializeState: (s) => s,
      deserializeState: (s) => s,
    });

  appendJsonlChecked(logPath, { id: 1 });
  appendJsonlChecked(logPath, { id: 2 });

  const first = load();
  assert.equal(first.cacheUsed, false);
  assert.deepEqual(first.state, [1, 2]);
  assert.ok(fs.existsSync(`${logPath}.cache.gz`));

  appendJsonlChecked(logPath, { id: 3 });
  const second = load();
  assert.equal(second.cacheUsed, true);
  assert.deepEqual(second.state, [1, 2, 3]);

  // Torn tail is quarantined, truncated, and reported without losing prior state.
  fs.appendFileSync(logPath, '{"id":4,"torn', 'utf8');
  const third = load();
  assert.equal(third.cacheUsed, true);
  assert.equal(third.recoveredTornTrailingLine, true);
  assert.ok(third.quarantinePath && fs.existsSync(third.quarantinePath));
  assert.deepEqual(third.state, [1, 2, 3]);
  assert.equal(fs.readFileSync(logPath, 'utf8').endsWith('\n'), true);

  appendJsonlChecked(logPath, { id: 4 });
  const fourth = load();
  assert.equal(fourth.cacheUsed, true);
  assert.deepEqual(fourth.state, [1, 2, 3, 4]);
});

test('incremental loader falls back and fails closed when sidecar boundary is invalidated mid-file', () => {
  const dir = makeTempDir();
  const logPath = path.join(dir, 'state.jsonl');

  const load = () =>
    loadIncrementalJsonl({
      filePath: logPath,
      sidecarPath: `${logPath}.cache.gz`,
      initState: () => [],
      applyRecord: (items, rec) => items.push(rec.id),
      serializeState: (s) => s,
      deserializeState: (s) => s,
    });

  const r1 = appendJsonlChecked(logPath, { id: 1 });
  const r2 = appendJsonlChecked(logPath, { id: 2 });
  assert.deepEqual(load().state, [1, 2]);

  // Tamper with an interior record and grow the file so the sidecar boundary no longer matches.
  const tampered = JSON.stringify({ ...r1, id: 999 });
  fs.writeFileSync(logPath, [tampered, JSON.stringify(r2)].join('\n') + '\n', 'utf8');
  fs.appendFileSync(logPath, 'garbage\n', 'utf8');

  assert.throws(() => load(), CorruptedJsonlMidFileError);
});

test('TM store reloads from sidecar and serves lookups and new appends', () => {
  const dir = makeTempDir();
  const ledgerPath = path.join(dir, 'tm-ledger.jsonl');

  const store1 = loadTmStore({ ledgerPath });
  recordTmEntry({
    store: store1,
    entry: {
      entryKey: 'base::sub1::10::0',
      field: 'femaleVariant',
      sourceText: 'Continue',
      targetText: 'Lanjutkan',
      category: 'ui_menu_settings',
      reusePolicy: 'safe_exact_auto_reuse',
      origin: 'ai_qa_passed',
      humanApproved: false,
      sourceBaselineSha256: VALID_SHA,
      glossaryVersion: 'G1',
    },
  });

  const store2 = loadTmStore({ ledgerPath });
  const hit = lookupTmMatch(store2, {
    entryKey: 'base::onscreens::101::1',
    field: 'femaleVariant',
    sourceText: 'Continue',
    category: 'ui_menu_settings',
    kind: 'onscreen',
    contextBundle: { contextConfidence: 'secondary_key_only' },
    expectedBaselineSha256: VALID_SHA,
    glossaryVersion: 'G1',
  });
  assert.equal(hit.hit, true);
  assert.equal(hit.matchType, 'safe_exact_auto_reuse');

  recordTmEntry({
    store: store2,
    entry: {
      entryKey: 'base::sub2::20::0',
      field: 'femaleVariant',
      sourceText: 'Sure.',
      targetText: 'Tentu.',
      category: 'quest_main',
      reusePolicy: 'reference_hint_only',
      origin: 'ai_qa_passed',
      humanApproved: false,
      sourceBaselineSha256: VALID_SHA,
      glossaryVersion: 'G1',
    },
  });

  const store3 = loadTmStore({ ledgerPath });
  const hit2 = lookupTmMatch(store3, {
    entryKey: 'base::sub2::20::0',
    field: 'femaleVariant',
    sourceText: 'Sure.',
    category: 'quest_main',
    kind: 'subtitle',
    contextBundle: { contextConfidence: 'insufficient_context' },
    expectedBaselineSha256: VALID_SHA,
    glossaryVersion: 'G1',
  });
  assert.equal(hit2.hit, false);
  assert.equal(hit2.referenceHints.length, 1);
});

test('archive hash cache warns on stale entries and forceRehash bypasses metadata-only trust', async () => {
  assert.equal(isForcedFullHashVerify({ FORCE_FULL_HASH_VERIFY: '1' }), true);
  assert.equal(isForcedFullHashVerify({ FORCE_FULL_HASH_VERIFY: 'true' }), true);
  assert.equal(isForcedFullHashVerify({}), false);

  const dir = makeTempDir();
  const filePath = path.join(dir, 'archive.bin');
  const cachePath = path.join(dir, 'archive-hash-cache.json');
  const fixedTime = new Date('2026-01-01T00:00:00.000Z');

  fs.writeFileSync(filePath, 'AAAA');
  fs.utimesSync(filePath, fixedTime, fixedTime);

  const warnings1 = [];
  const sha1 = await hashFileSha256Cached(filePath, { cachePath, warnings: warnings1, maxAgeDays: 7 });
  assert.equal(warnings1.length, 0);
  assert.equal(typeof sha1, 'string');

  // Same-size content edit with preserved mtime: stat-keyed cache intentionally misses it.
  fs.writeFileSync(filePath, 'BBBB');
  fs.utimesSync(filePath, fixedTime, fixedTime);
  const cached = await hashFileSha256Cached(filePath, { cachePath, warnings: [], maxAgeDays: 7 });
  assert.equal(cached, sha1);

  // Old verifiedAt emits a warning even on a cache hit.
  const cacheDoc = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const cacheKey = Object.keys(cacheDoc.entries)[0];
  cacheDoc.entries[cacheKey].verifiedAt = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(cachePath, JSON.stringify(cacheDoc), 'utf8');
  const warnings2 = [];
  const cachedOld = await hashFileSha256Cached(filePath, { cachePath, warnings: warnings2, maxAgeDays: 7 });
  assert.equal(cachedOld, sha1);
  assert.equal(warnings2.length, 1);
  assert.match(warnings2[0], /last fully verified/);

  // Force rehash reads the file again and refreshes verifiedAt.
  const warnings3 = [];
  const fresh = await hashFileSha256Cached(filePath, {
    cachePath,
    forceRehash: true,
    warnings: warnings3,
    maxAgeDays: 7,
  });
  assert.notEqual(fresh, sha1);
  assert.equal(warnings3.length, 0);
  assert.equal(await hashFileSha256Cached(filePath, { cachePath }), fresh);
});
