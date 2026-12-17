import fs from 'node:fs';
import path from 'node:path';
import { validateAgainstSchema } from './schema-validator.mjs';
import { validateFormattingTokens } from './validation-rules.mjs';
import {
  appendJsonlChecked,
  loadIncrementalJsonl,
  sha256Upper,
  writeJsonAtomic,
} from './translation-storage.mjs';

export const SAFE_AUTO_REUSE_CATEGORIES = new Set([
  'ui_menu_settings',
  'gameplay_systems',
  'ui_credits',
  'items_equipment',
  'media_ui',
  'onscreen_active',
]);

// Counts newline-equivalent separators. Cyberpunk onscreen sources frequently
// store literal backslash-n sequences (a real backslash char followed by "n")
// instead of actual U+000A, and both forms are semantically identical in-game.
// Counting both prevents false "newline count mismatch" hits on those entries.
function countNewlines(s) {
  const str = String(s ?? '');
  const realNl = (str.match(/\n/g) ?? []).length;
  const literalNl = (str.match(/\\n/g) ?? []).length;
  return realNl + literalNl;
}

export function checkTier1TmIntegrity(sourceText, targetText) {
  const errors = [];
  if (typeof targetText !== 'string' || targetText.length === 0) {
    errors.push('targetText must be a non-empty string');
  }
  if (typeof targetText === 'string' && targetText.includes('\uFFFD') && !String(sourceText ?? '').includes('\uFFFD')) {
    errors.push('targetText contains UTF-8 replacement character U+FFFD');
  }
  const tok = validateFormattingTokens(sourceText, targetText);
  if (!tok.passed) {
    errors.push(...tok.errors);
  }
  const srcNl = countNewlines(sourceText);
  const candNl = countNewlines(targetText);
  if (srcNl !== candNl) {
    errors.push(`newline count mismatch (source=${srcNl}, candidate=${candNl})`);
  }
  return { passed: errors.length === 0, errors };
}

export function createTmStoreIndex(records = []) {
  const byEntryKeyField = new Map();
  const bySourceShaCategoryField = new Map();

  for (const rec of records) {
    const ekKey = `${rec.entryKey}::${rec.field ?? 'femaleVariant'}`;
    if (!byEntryKeyField.has(ekKey)) byEntryKeyField.set(ekKey, []);
    byEntryKeyField.get(ekKey).push(rec);

    const srcKey = `${rec.exactSourceSha256}::${rec.category}::${rec.field ?? 'femaleVariant'}`;
    if (!bySourceShaCategoryField.has(srcKey)) bySourceShaCategoryField.set(srcKey, []);
    bySourceShaCategoryField.get(srcKey).push(rec);
  }

  return {
    records,
    byEntryKeyField,
    bySourceShaCategoryField,
  };
}

function createTmState() {
  return {
    byEntry: new Map(),
    bySource: new Map(),
    order: [],
    count: 0,
  };
}

function tmRecordKeys(rec) {
  const field = rec.field ?? 'femaleVariant';
  return {
    ekKey: `${rec.entryKey}::${field}`,
    srcKey: `${rec.exactSourceSha256}::${rec.category}::${field}`,
  };
}

function addTmRecordOffset(state, rec, offset, length) {
  const { ekKey, srcKey } = tmRecordKeys(rec);
  let ekArr = state.byEntry.get(ekKey);
  if (!ekArr) {
    ekArr = [];
    state.byEntry.set(ekKey, ekArr);
  }
  ekArr.push(offset, length);
  let srcArr = state.bySource.get(srcKey);
  if (!srcArr) {
    srcArr = [];
    state.bySource.set(srcKey, srcArr);
  }
  srcArr.push(offset, length);
  state.order.push(offset, length);
  state.count++;
}

function serializeTmState(state) {
  return {
    count: state.count,
    byEntry: [...state.byEntry.entries()],
    bySource: [...state.bySource.entries()],
    order: state.order,
  };
}

function deserializeTmState(raw) {
  const state = createTmState();
  state.count = raw?.count ?? 0;
  for (const [k, arr] of raw?.byEntry ?? []) state.byEntry.set(k, arr);
  for (const [k, arr] of raw?.bySource ?? []) state.bySource.set(k, arr);
  state.order = raw?.order ?? [];
  return state;
}

function createOffsetRecordReader(ledgerPath) {
  let fd = null;
  const cache = new Map();
  return {
    read(offset, length) {
      const key = `${offset}:${length}`;
      if (cache.has(key)) return cache.get(key);
      if (fd === null) fd = fs.openSync(ledgerPath, 'r');
      const buf = Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const n = fs.readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) throw new Error(`Short read in TM ledger at offset ${offset}`);
        got += n;
      }
      const rec = JSON.parse(buf.toString('utf8'));
      cache.set(key, rec);
      return rec;
    },
  };
}

function createLazyRecordsMap(stateMap, reader) {
  const keyCache = new Map();
  return {
    get(key) {
      const flat = stateMap.get(key);
      if (!flat) return undefined;
      let cached = keyCache.get(key);
      if (!cached || cached.len !== flat.length) {
        const arr = [];
        for (let i = 0; i < flat.length; i += 2) {
          arr.push(reader.read(flat[i], flat[i + 1]));
        }
        cached = { len: flat.length, arr };
        keyCache.set(key, cached);
      }
      return cached.arr;
    },
    has(key) {
      return stateMap.has(key);
    },
    get size() {
      return stateMap.size;
    },
    *keys() {
      yield* stateMap.keys();
    },
    *entries() {
      for (const key of stateMap.keys()) yield [key, this.get(key)];
    },
    [Symbol.iterator]() {
      return this.entries();
    },
  };
}

function materializeTmRecords(state, reader) {
  const records = [];
  for (let i = 0; i < state.order.length; i += 2) {
    records.push(reader.read(state.order[i], state.order[i + 1]));
  }
  return records;
}

export function loadTmStore({ ledgerPath, quarantineDir = null, tmSchema = null, sidecarPath = null } = {}) {
  const res = loadIncrementalJsonl({
    filePath: ledgerPath,
    sidecarPath: sidecarPath ?? `${ledgerPath}.cache.gz`,
    quarantineDir,
    initState: createTmState,
    applyRecord: (state, rec, meta) => addTmRecordOffset(state, rec, meta.offset, meta.length),
    serializeState: serializeTmState,
    deserializeState: deserializeTmState,
    validateRecord: tmSchema
      ? (r) => {
          const val = validateAgainstSchema(tmSchema, r);
          if (!val.passed) {
            throw new Error(`Invalid TM record ${r.tmId}: ${val.errors.join('; ')}`);
          }
        }
      : null,
  });
  const tmState = res.state;
  const reader = createOffsetRecordReader(ledgerPath);
  const index = {
    byEntryKeyField: createLazyRecordsMap(tmState.byEntry, reader),
    bySourceShaCategoryField: createLazyRecordsMap(tmState.bySource, reader),
    get count() {
      return tmState.count;
    },
    get records() {
      return materializeTmRecords(tmState, reader);
    },
  };
  return {
    ledgerPath,
    recoveredTornTrailingLine: res.recoveredTornTrailingLine,
    quarantinePath: res.quarantinePath,
    index,
    _tmState: tmState,
  };
}

export function recordTmEntry({ store, tmSchema, entry }) {
  const tier1 = checkTier1TmIntegrity(entry.sourceText, entry.targetText);
  if (!tier1.passed) {
    throw new Error(`Refusing TM entry failing Tier 1 structural gate: ${tier1.errors.join('; ')}`);
  }

  const record = {
    schemaVersion: '4b.1.0',
    tmId:
      entry.tmId ??
      `tm_${sha256Upper(`${entry.entryKey}|${entry.field}|${Date.now()}|${store._tmState ? store._tmState.count : store.index.records.length}`).slice(0, 16)}`,
    entryKey: entry.entryKey,
    field: entry.field ?? 'femaleVariant',
    exactSourceSha256: sha256Upper(entry.sourceText),
    expectedOldSha256: sha256Upper(entry.sourceText),
    scopeKey: entry.scopeKey ?? null,
    sourceText: entry.sourceText,
    targetText: entry.targetText,
    category: entry.category,
    reusePolicy: entry.reusePolicy,
    origin: entry.origin,
    humanApproved: Boolean(entry.humanApproved),
    sourceBaselineSha256: entry.sourceBaselineSha256 ?? null,
    speakerActorName: entry.speakerActorName ?? null,
    addresseeActorName: entry.addresseeActorName ?? null,
    sceneFamily: entry.sceneFamily ?? null,
    playerGenderTarget: entry.playerGenderTarget ?? null,
    glossaryVersion: entry.glossaryVersion ?? null,
    entryFingerprint: entry.entryFingerprint ?? null,
    supersedesTmId: entry.supersedesTmId ?? null,
    contextHash: entry.contextHash ?? null,
    updatedAt: entry.updatedAt ?? new Date().toISOString(),
  };

  if (tmSchema) {
    const val = validateAgainstSchema(tmSchema, record);
    if (!val.passed) {
      throw new Error(`TM schema validation failed: ${val.errors.join('; ')}`);
    }
  }

  const persisted = appendJsonlChecked(store.ledgerPath, record);
  if (store._tmState) {
    const lineBytes = Buffer.byteLength(JSON.stringify(persisted) + '\n', 'utf8');
    const endSize = fs.statSync(store.ledgerPath).size;
    addTmRecordOffset(store._tmState, persisted, endSize - lineBytes, lineBytes);
  } else {
    store.index.records.push(persisted);
    const ekKey = `${persisted.entryKey}::${persisted.field}`;
    if (!store.index.byEntryKeyField.has(ekKey)) store.index.byEntryKeyField.set(ekKey, []);
    store.index.byEntryKeyField.get(ekKey).push(persisted);

    const srcKey = `${persisted.exactSourceSha256}::${persisted.category}::${persisted.field}`;
    if (!store.index.bySourceShaCategoryField.has(srcKey)) {
      store.index.bySourceShaCategoryField.set(srcKey, []);
    }
    store.index.bySourceShaCategoryField.get(srcKey).push(persisted);
  }

  return persisted;
}

export function writeTmSnapshot(snapshotDir, store) {
  const byCategory = {};
  for (const r of store.index.records) {
    if (!byCategory[r.category]) byCategory[r.category] = [];
    byCategory[r.category].push(r);
  }
  for (const [cat, list] of Object.entries(byCategory)) {
    writeJsonAtomic(path.join(snapshotDir, `${cat}.tm.json`), {
      schemaVersion: '4b.1.0',
      category: cat,
      count: list.length,
      records: list,
    });
  }
}

/**
 * Looks up TM match with strict precedence & staleness rejection:
 *   1. human_override on identical entryKey + field + sourceSha256 + baseline (never silently skipped; flags glossary drift).
 *   2. safe_exact_auto_reuse for non-dialogue UI/system categories with matching baseline + glossary.
 *   3. dialogue_context_scoped: auto-reuse ONLY when speaker, addressee, sceneFamily, playerGenderTarget match identically;
 *      otherwise returns referenceHints only.
 */
export function lookupTmMatch(
  store,
  {
    entryKey,
    field = 'femaleVariant',
    sourceText,
    category,
    kind,
    contextBundle,
    expectedBaselineSha256,
    glossaryVersion = null,
    entryFingerprint = null,
    rejectedHashes = null,
  }
) {
  const exactSourceSha256 = sha256Upper(sourceText);
  const ekKey = `${entryKey}::${field}`;
  const exactEntryRecs = store.index.byEntryKeyField.get(ekKey) ?? [];

  let staleRejectedCount = 0;

  const isBlockedByRejection = (rec) =>
    Boolean(rejectedHashes && rejectedHashes.has(sha256Upper(rec.targetText)));

  const isFreshForBaselineAndSource = (rec) => {
    if (rec.exactSourceSha256 !== exactSourceSha256) return false;
    if (expectedBaselineSha256 && rec.sourceBaselineSha256 && rec.sourceBaselineSha256 !== expectedBaselineSha256) {
      return false;
    }
    return true;
  };

  // 1. Human override (latest valid record wins)
  for (let i = exactEntryRecs.length - 1; i >= 0; i--) {
    const rec = exactEntryRecs[i];
    if (rec.origin === 'human_override' && rec.humanApproved) {
      if (!isFreshForBaselineAndSource(rec) || isBlockedByRejection(rec)) {
        staleRejectedCount++;
        continue;
      }
      const tier1 = checkTier1TmIntegrity(sourceText, rec.targetText);
      if (!tier1.passed) {
        staleRejectedCount++;
        continue;
      }
      const staleGlossaryDrift = Boolean(
        glossaryVersion && rec.glossaryVersion && rec.glossaryVersion !== glossaryVersion
      );
      return {
        hit: true,
        matchType: 'human_override',
        record: rec,
        staleGlossaryDrift,
        staleRejectedCount,
        referenceHints: [],
      };
    }
  }

  // Exact entryKey AI match (must match entryFingerprint to avoid stale reuse)
  if (entryFingerprint) {
    for (let i = exactEntryRecs.length - 1; i >= 0; i--) {
      const rec = exactEntryRecs[i];
      if (rec.origin === 'ai_qa_passed' && rec.entryFingerprint === entryFingerprint && isFreshForBaselineAndSource(rec) && !isBlockedByRejection(rec)) {
        const tier1 = checkTier1TmIntegrity(sourceText, rec.targetText);
        if (tier1.passed) {
          return {
            hit: true,
            matchType: 'exact_fingerprint',
            record: rec,
            staleGlossaryDrift: false,
            staleRejectedCount,
            referenceHints: [],
          };
        }
      } else if (rec.origin === 'ai_qa_passed') {
        staleRejectedCount++;
      }
    }
  }

  // 2. Scoped text match across entries
  const srcKey = `${exactSourceSha256}::${category}::${field}`;
  const candidates = store.index.bySourceShaCategoryField.get(srcKey) ?? [];
  const referenceHints = [];

  const conf = contextBundle?.contextConfidence ?? 'insufficient_context';
  if (conf === 'ambiguous' || conf === 'insufficient_context' || conf === 'inferred_vo_only') {
    for (const c of candidates) {
      if (isFreshForBaselineAndSource(c)) referenceHints.push(c);
      else staleRejectedCount++;
    }
    return {
      hit: false,
      matchType: null,
      record: null,
      staleGlossaryDrift: false,
      staleRejectedCount,
      referenceHints: referenceHints.slice(0, 3),
    };
  }

  if (kind === 'onscreen' && SAFE_AUTO_REUSE_CATEGORIES.has(category)) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const rec = candidates[i];
      if (!isFreshForBaselineAndSource(rec)) {
        staleRejectedCount++;
        continue;
      }
      if (rec.reusePolicy !== 'safe_exact_auto_reuse') continue;
      if (glossaryVersion && rec.glossaryVersion && rec.glossaryVersion !== glossaryVersion) {
        staleRejectedCount++;
        continue;
      }
      if (isBlockedByRejection(rec)) {
        staleRejectedCount++;
        continue;
      }
      if (checkTier1TmIntegrity(sourceText, rec.targetText).passed) {
        return {
          hit: true,
          matchType: 'safe_exact_auto_reuse',
          record: rec,
          staleGlossaryDrift: false,
          staleRejectedCount,
          referenceHints: [],
        };
      }
    }
  }

  if (kind === 'subtitle' && conf === 'direct_verified_scene') {
    const sc = contextBundle?.sceneContext;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const rec = candidates[i];
      if (!isFreshForBaselineAndSource(rec)) {
        staleRejectedCount++;
        continue;
      }
      if (glossaryVersion && rec.glossaryVersion && rec.glossaryVersion !== glossaryVersion) {
        staleRejectedCount++;
        continue;
      }
      const sameDialogueContext =
        rec.speakerActorName === (sc?.speakerActorName ?? null) &&
        rec.addresseeActorName === (sc?.addresseeActorName ?? null) &&
        rec.sceneFamily === (sc?.selectedSceneFamily ?? null) &&
        rec.playerGenderTarget === (sc?.playerGenderTarget ?? null);

      if (sameDialogueContext && rec.reusePolicy !== 'never_auto_reuse' && !isBlockedByRejection(rec)) {
        if (checkTier1TmIntegrity(sourceText, rec.targetText).passed) {
          return {
            hit: true,
            matchType: 'dialogue_context_scoped',
            record: rec,
            staleGlossaryDrift: false,
            staleRejectedCount,
            referenceHints: [],
          };
        }
      } else {
        referenceHints.push(rec);
      }
    }
  }

  return {
    hit: false,
    matchType: null,
    record: null,
    staleGlossaryDrift: false,
    staleRejectedCount,
    referenceHints: referenceHints.slice(0, 3),
  };
}
