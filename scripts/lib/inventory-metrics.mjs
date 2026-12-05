import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeBracketStructure } from './validation-rules.mjs';
import {
  COMPLEXITY_RUBRIC,
  classifyFile,
  classifyOnScreenEntry,
  scoreCategoryComplexity,
} from './inventory-classifier.mjs';

export const METRIC_DEFINITIONS = {
  activeVsAllFiles:
    'Active metrics exclude duplicate/unused OnScreen files not referenced by locdatamap.json (onscreens_final.json in base and ep1) so entries are not double-counted.',
  uniqueTexts:
    'Strict exact UTF-8 string match deduplicated via SHA-256 over all non-empty femaleVariant and maleVariant values across active entries (no case, whitespace, newline, or punctuation normalization).',
  normalizedUniqueTexts:
    'Secondary metric deduplicated after: trim() -> CRLF to LF -> collapse consecutive [ \\t]+ to single space -> toLowerCase(). Punctuation and LF newlines are preserved.',
  translatableSlots:
    'Count of non-empty variant strings (femaleVariant !== "" plus maleVariant !== "") across active entries.',
  textLengthStats:
    'Measured in UTF-16 code units (.length) per non-empty variant slot; entry longEntryOver150Count uses max(femaleVariant.length, maleVariant.length) > 150.',
};

export const REPRODUCIBILITY_SPEC = {
  excludedJsonPaths: ['$.generatedAt'],
  excludedMarkdownLinePrefixes: ['- **Generated At:**'],
  note: 'All file ordering, category keys, schema maps, hash audits, and metric accumulators are deterministically sorted.',
};

function sha256Text(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

export function normalizeTextForSecondaryMetric(str) {
  return String(str)
    .trim()
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .toLowerCase();
}

function createLengthAccumulator() {
  return {
    buckets: {
      '1_20': 0,
      '21_60': 0,
      '61_150': 0,
      '151_400': 0,
      '401_1000': 0,
      '1001_plus': 0,
    },
    values: [],
    wordEstimateTotal: 0,
  };
}

function recordLength(lenAcc, text) {
  const len = text.length;
  lenAcc.values.push(len);
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  lenAcc.wordEstimateTotal += words;
  if (len <= 20) lenAcc.buckets['1_20']++;
  else if (len <= 60) lenAcc.buckets['21_60']++;
  else if (len <= 150) lenAcc.buckets['61_150']++;
  else if (len <= 400) lenAcc.buckets['151_400']++;
  else if (len <= 1000) lenAcc.buckets['401_1000']++;
  else lenAcc.buckets['1001_plus']++;
}

function summarizeLengths(lenAcc) {
  if (lenAcc.values.length === 0) {
    return {
      slotCount: 0,
      wordEstimateTotal: 0,
      min: 0,
      p50: 0,
      p90: 0,
      p99: 0,
      max: 0,
      buckets: { ...lenAcc.buckets },
    };
  }
  const sorted = [...lenAcc.values].sort((a, b) => a - b);
  const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    slotCount: sorted.length,
    wordEstimateTotal: lenAcc.wordEstimateTotal,
    min: sorted[0],
    p50: pct(0.5),
    p90: pct(0.9),
    p99: pct(0.99),
    max: sorted[sorted.length - 1],
    buckets: { ...lenAcc.buckets },
  };
}

function createCounterBucket(extra = {}) {
  return {
    ...extra,
    fileCount: 0,
    multiEntryFileCount: 0,
    entryCount: 0,
    nonEmptyEntryCount: 0,
    emptyEntryCount: 0,
    translatableSlotCount: 0,
    hasMaleVariantCount: 0,
    hasRichCount: 0,
    hasPlaceholderCount: 0,
    hasBracketCount: 0,
    unbalancedOrNestedBracketCount: 0,
    multiCueBracketCount: 0,
    hasNewlineCount: 0,
    hasNonAsciiCount: 0,
    longOver150Count: 0,
    unkeyedCount: 0,
    uniqueTextSet: new Set(),
    normalizedUniqueTextSet: new Set(),
    lengths: createLengthAccumulator(),
    entriesPerFile: [],
  };
}

function inspectEntrySignals(entry) {
  const fv = typeof entry.femaleVariant === 'string' ? entry.femaleVariant : '';
  const mv = typeof entry.maleVariant === 'string' ? entry.maleVariant : '';
  const nonEmpty = fv.length > 0 || mv.length > 0;
  const hasMale = mv.length > 0;

  const hasRich = /<Rich\b|<\/Rich>/i.test(fv) || /<Rich\b|<\/Rich>/i.test(mv);
  const hasPlaceholder = /\{[a-zA-Z0-9_]+\}/.test(fv) || /\{[a-zA-Z0-9_]+\}/.test(mv);
  const hasBracket = fv.includes('[') || fv.includes(']') || mv.includes('[') || mv.includes(']');
  let unbalancedOrNested = false;
  let multiCue = false;
  if (hasBracket) {
    const bF = fv.includes('[') || fv.includes(']') ? analyzeBracketStructure(fv) : null;
    const bM = mv.includes('[') || mv.includes(']') ? analyzeBracketStructure(mv) : null;
    unbalancedOrNested = Boolean(
      bF?.unbalanced || (bF && bF.maxDepth > 1) || bM?.unbalanced || (bM && bM.maxDepth > 1)
    );
    multiCue = Boolean((bF && bF.spans.length > 1) || (bM && bM.spans.length > 1));
  }
  const hasNewline = fv.includes('\n') || mv.includes('\n');
  const hasNonAscii = /[^\x00-\x7F]/.test(fv) || /[^\x00-\x7F]/.test(mv);
  const maxLen = Math.max(fv.length, mv.length);

  return {
    fv,
    mv,
    nonEmpty,
    hasMale,
    hasRich,
    hasPlaceholder,
    hasBracket,
    unbalancedOrNested,
    multiCue,
    hasNewline,
    hasNonAscii,
    longOver150: maxLen > 150,
  };
}

function applyEntryToBucket(bucket, sig, uniqueGlobalSet, normGlobalSet) {
  bucket.entryCount++;
  if (!sig.nonEmpty) {
    bucket.emptyEntryCount++;
    return;
  }
  bucket.nonEmptyEntryCount++;
  if (sig.hasMale) bucket.hasMaleVariantCount++;
  if (sig.hasRich) bucket.hasRichCount++;
  if (sig.hasPlaceholder) bucket.hasPlaceholderCount++;
  if (sig.hasBracket) bucket.hasBracketCount++;
  if (sig.unbalancedOrNested) bucket.unbalancedOrNestedBracketCount++;
  if (sig.multiCue) bucket.multiCueBracketCount++;
  if (sig.hasNewline) bucket.hasNewlineCount++;
  if (sig.hasNonAscii) bucket.hasNonAsciiCount++;
  if (sig.longOver150) bucket.longOver150Count++;

  for (const val of [sig.fv, sig.mv]) {
    if (val.length === 0) continue;
    bucket.translatableSlotCount++;
    const exactHash = sha256Text(val);
    const normHash = sha256Text(normalizeTextForSecondaryMetric(val));
    bucket.uniqueTextSet.add(exactHash);
    bucket.normalizedUniqueTextSet.add(normHash);
    if (uniqueGlobalSet) uniqueGlobalSet.add(exactHash);
    if (normGlobalSet) normGlobalSet.add(normHash);
    recordLength(bucket.lengths, val);
  }
}

export function createInventoryAccumulator({
  wolvenkitVersion,
  sourceArchives,
  baselineCapturedAt,
}) {
  return {
    wolvenkitVersion,
    sourceArchives,
    baselineCapturedAt,
    totalFiles: 0,
    byArchive: {},
    byRootType: {},
    fileCategories: new Map(),
    onscreenEntryCategories: new Map(),
    onscreenSecondaryKeyPrefixes: new Map(),
    files: [],
    rawShaGroups: new Map(),
    schemas: {
      headerKeys: new Map(),
      rootChunkTypes: new Map(),
      rootDataTypes: new Map(),
      entryKeySchemas: new Map(),
      unusualFiles: [],
    },
    activeOnscreenBucket: createCounterBucket({ scope: 'onscreen_active_total' }),
    activeSubtitleBucket: createCounterBucket({ scope: 'subtitle_active_total' }),
    combinedActiveUniqueTexts: new Set(),
    combinedActiveNormalizedUniqueTexts: new Set(),
    zeroEntryContentFiles: [],
    allEmptyTextFiles: [],
    hashResolutionAudit: {
      wolvenkitResolvedCount: 0,
      subtitleMapResolvedCount: 0,
      unresolvedCount: 0,
      fnv1a64VerifiedCount: 0,
      fnv1a64MismatchCount: 0,
      resolvedDetails: [],
      unresolvedHashes: [],
    },
  };
}

/**
 * Ingests a single parsed CR2W JSON file into the single canonical accumulator.
 */
export function ingestFileIntoAccumulator(acc, fileMeta, parsedJson) {
  acc.totalFiles++;

  const archStats = (acc.byArchive[fileMeta.archive] ??= {
    totalFiles: 0,
    activeFiles: 0,
    inactiveDuplicateFiles: 0,
    subtitleMapFiles: 0,
    allFileEntries: 0,
    activeEntries: 0,
  });
  archStats.totalFiles++;

  const headerKeys = Object.keys(parsedJson?.Header ?? {}).sort().join(',');
  acc.schemas.headerKeys.set(headerKeys, (acc.schemas.headerKeys.get(headerKeys) ?? 0) + 1);

  const rootChunkType = parsedJson?.Data?.RootChunk?.$type ?? 'MISSING';
  acc.schemas.rootChunkTypes.set(
    rootChunkType,
    (acc.schemas.rootChunkTypes.get(rootChunkType) ?? 0) + 1
  );

  const rootData = parsedJson?.Data?.RootChunk?.root?.Data;
  const rootType = rootData?.$type ?? 'MISSING';
  acc.schemas.rootDataTypes.set(rootType, (acc.schemas.rootDataTypes.get(rootType) ?? 0) + 1);
  acc.byRootType[rootType] = (acc.byRootType[rootType] ?? 0) + 1;

  const entries = rootData?.entries;
  if (!Array.isArray(entries)) {
    acc.schemas.unusualFiles.push({
      archive: fileMeta.archive,
      resolvedPath: fileMeta.resolvedPath,
      reason: 'Data.RootChunk.root.Data.entries is not an array',
    });
  }
  const safeEntries = Array.isArray(entries) ? entries : [];

  const classification = classifyFile({
    archive: fileMeta.archive,
    resolvedPath: fileMeta.resolvedPath,
    rootType,
    subtitleGroup: fileMeta.subtitleGroup,
    activeInRuntime: fileMeta.activeInRuntime,
  });

  if (fileMeta.rawSha256) {
    if (!acc.rawShaGroups.has(fileMeta.rawSha256)) {
      acc.rawShaGroups.set(fileMeta.rawSha256, []);
    }
    acc.rawShaGroups.get(fileMeta.rawSha256).push({
      archive: fileMeta.archive,
      hashDecimal: fileMeta.hashDecimal,
      hashHex: fileMeta.hashHex,
      resolvedPath: fileMeta.resolvedPath,
      rawBytes: fileMeta.rawBytes,
      entryCount: safeEntries.length,
    });
  }

  // Record entry schema shape across all files
  const fileKeyShapes = new Set();
  for (const e of safeEntries) {
    const ks = `${rootType}:${Object.keys(e ?? {}).sort().join(',')}`;
    fileKeyShapes.add(ks);
    acc.schemas.entryKeySchemas.set(ks, (acc.schemas.entryKeySchemas.get(ks) ?? 0) + 1);
  }

  const isMap = rootType === 'localizationPersistenceSubtitleMap';
  const isOnscreen = rootType === 'localizationPersistenceOnScreenEntries';
  const isSubtitle = rootType === 'localizationPersistenceSubtitleEntries';
  const isActiveContent = Boolean(fileMeta.activeInRuntime) && !isMap;

  if (!isMap && safeEntries.length === 0) {
    acc.zeroEntryContentFiles.push({
      archive: fileMeta.archive,
      resolvedPath: fileMeta.resolvedPath,
      rootType,
    });
  }

  archStats.allFileEntries += safeEntries.length;
  if (isMap) archStats.subtitleMapFiles++;
  else if (isActiveContent) {
    archStats.activeFiles++;
    archStats.activeEntries += safeEntries.length;
  } else {
    archStats.inactiveDuplicateFiles++;
  }

  if (!acc.fileCategories.has(classification.category)) {
    acc.fileCategories.set(
      classification.category,
      createCounterBucket({
        category: classification.category,
        kind: isOnscreen ? 'onscreen' : isSubtitle ? 'subtitle' : 'map',
        classificationSource: classification.classificationSource,
      })
    );
  }
  const catBucket = acc.fileCategories.get(classification.category);
  catBucket.fileCount++;
  if (safeEntries.length > 1) catBucket.multiEntryFileCount++;
  catBucket.entriesPerFile.push(safeEntries.length);

  const fileLocalBucket = createCounterBucket();
  for (const e of safeEntries) {
    if (isMap) {
      catBucket.entryCount++;
      fileLocalBucket.entryCount++;
      continue;
    }

    const sig = inspectEntrySignals(e);
    if (isActiveContent) {
      applyEntryToBucket(
        catBucket,
        sig,
        acc.combinedActiveUniqueTexts,
        acc.combinedActiveNormalizedUniqueTexts
      );
      applyEntryToBucket(fileLocalBucket, sig, null, null);

      if (isOnscreen) {
        const sk = String(e.secondaryKey ?? '').trim();
        if (!sk) {
          catBucket.unkeyedCount++;
          acc.activeOnscreenBucket.unkeyedCount++;
          fileLocalBucket.unkeyedCount++;
        }
        applyEntryToBucket(acc.activeOnscreenBucket, sig, null, null);
        const prefix = sk ? sk.split('-').slice(0, 2).join('-') : '(empty)';
        acc.onscreenSecondaryKeyPrefixes.set(
          prefix,
          (acc.onscreenSecondaryKeyPrefixes.get(prefix) ?? 0) + 1
        );

        const entryCat = classifyOnScreenEntry(sk);
        if (!acc.onscreenEntryCategories.has(entryCat.category)) {
          acc.onscreenEntryCategories.set(
            entryCat.category,
            createCounterBucket({
              category: entryCat.category,
              classificationSource: entryCat.classificationSource,
            })
          );
        }
        const osBucket = acc.onscreenEntryCategories.get(entryCat.category);
        if (!sk) osBucket.unkeyedCount++;
        applyEntryToBucket(osBucket, sig, null, null);
      } else if (isSubtitle) {
        applyEntryToBucket(acc.activeSubtitleBucket, sig, null, null);
      }
    } else {
      // Inactive duplicate file: record counts inside inactive category ONLY (no global uniqueTexts/active)
      if (isOnscreen && !String(e.secondaryKey ?? '').trim()) {
        catBucket.unkeyedCount++;
        fileLocalBucket.unkeyedCount++;
      }
      applyEntryToBucket(catBucket, sig, null, null);
      applyEntryToBucket(fileLocalBucket, sig, null, null);
    }
  }

  const isAllEmptyText =
    !isMap && safeEntries.length > 0 && fileLocalBucket.nonEmptyEntryCount === 0;
  if (isAllEmptyText) {
    acc.allEmptyTextFiles.push({
      archive: fileMeta.archive,
      resolvedPath: fileMeta.resolvedPath,
      entryCount: safeEntries.length,
    });
  }

  acc.files.push({
    archive: fileMeta.archive,
    hashDecimal: fileMeta.hashDecimal,
    hashHex: fileMeta.hashHex,
    resolvedPath: fileMeta.resolvedPath,
    pathResolutionSource: fileMeta.pathResolutionSource,
    rawBytes: fileMeta.rawBytes,
    rawSha256: fileMeta.rawSha256,
    jsonBytes: fileMeta.jsonBytes,
    rootType,
    activeInRuntime: Boolean(fileMeta.activeInRuntime),
    excludedFromActiveMetrics: !isActiveContent,
    entryCount: safeEntries.length,
    nonEmptyEntryCount: fileLocalBucket.nonEmptyEntryCount,
    emptyEntryCount: fileLocalBucket.emptyEntryCount,
    textEmptyFile: isAllEmptyText,
    category: classification.category,
    subCategory: classification.subCategory,
    classificationSource: classification.classificationSource,
    directMetadata: classification.directMetadata,
    inferredMetadata: classification.inferredMetadata,
    unavailableMetadata: isSubtitle
      ? ['speakerPerLine', 'dialogueTurnOrder', 'branchingContext']
      : isOnscreen
        ? ['uiWidgetBinding']
        : [],
    formattingSummary: {
      translatableSlotCount: fileLocalBucket.translatableSlotCount,
      hasMaleVariantCount: fileLocalBucket.hasMaleVariantCount,
      hasRichCount: fileLocalBucket.hasRichCount,
      hasPlaceholderCount: fileLocalBucket.hasPlaceholderCount,
      hasBracketCount: fileLocalBucket.hasBracketCount,
      unbalancedOrNestedBracketCount: fileLocalBucket.unbalancedOrNestedBracketCount,
      hasNewlineCount: fileLocalBucket.hasNewlineCount,
      hasNonAsciiCount: fileLocalBucket.hasNonAsciiCount,
      uniqueTexts: fileLocalBucket.uniqueTextSet.size,
    },
    entryKeySchemas: [...fileKeyShapes].sort(),
  });
}

function finalizeBucketMetrics(bucket, includePerFileMedian = true) {
  const lengthStats = summarizeLengths(bucket.lengths);
  let entriesPerFileMedian = null;
  if (includePerFileMedian && bucket.entriesPerFile.length > 0) {
    const s = [...bucket.entriesPerFile].sort((a, b) => a - b);
    entriesPerFileMedian = s[Math.floor((s.length - 1) / 2)];
  }
  return {
    fileCount: bucket.fileCount,
    multiEntryFileCount: bucket.multiEntryFileCount,
    entriesPerFileMedian,
    entryCount: bucket.entryCount,
    nonEmptyEntryCount: bucket.nonEmptyEntryCount,
    emptyEntryCount: bucket.emptyEntryCount,
    translatableSlotCount: bucket.translatableSlotCount,
    uniqueTexts: bucket.uniqueTextSet.size,
    normalizedUniqueTexts: bucket.normalizedUniqueTextSet.size,
    hasMaleVariantCount: bucket.hasMaleVariantCount,
    hasRichCount: bucket.hasRichCount,
    hasPlaceholderCount: bucket.hasPlaceholderCount,
    hasBracketCount: bucket.hasBracketCount,
    unbalancedOrNestedBracketCount: bucket.unbalancedOrNestedBracketCount,
    multiCueBracketCount: bucket.multiCueBracketCount,
    hasNewlineCount: bucket.hasNewlineCount,
    hasNonAsciiCount: bucket.hasNonAsciiCount,
    longOver150Count: bucket.longOver150Count,
    unkeyedCount: bucket.unkeyedCount,
    lengthStats,
  };
}

function medianOfSorted(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

function mapToSortedObject(map) {
  const obj = {};
  for (const key of [...map.keys()].sort()) {
    obj[key] = map.get(key);
  }
  return obj;
}

/**
 * Finalizes the ONE canonical InventoryModel and verifies strict cross-invariants
 * before any report is projected.
 */
export function finalizeInventoryModel(acc, { generatedAt, subtitleMapAudits }) {
  // Build deterministic duplicate group IDs
  const duplicateGroups = [];
  let dupIdx = 1;
  const pathToDupGroup = new Map();
  for (const sha of [...acc.rawShaGroups.keys()].sort()) {
    const members = acc.rawShaGroups.get(sha);
    if (members.length > 1) {
      const groupId = `dup_${String(dupIdx++).padStart(3, '0')}`;
      for (const m of members) {
        pathToDupGroup.set(`${m.archive}::${m.hashDecimal}`, groupId);
      }
      duplicateGroups.push({
        groupId,
        rawSha256: sha,
        fileCount: members.length,
        rawBytes: members[0].rawBytes,
        entryCount: members[0].entryCount,
        members,
      });
    }
  }

  for (const f of acc.files) {
    f.duplicateGroupId = pathToDupGroup.get(`${f.archive}::${f.hashDecimal}`) ?? null;
  }

  const fileCategoryRows = [];
  for (const key of [...acc.fileCategories.keys()].sort()) {
    const rawBucket = acc.fileCategories.get(key);
    const finalized = finalizeBucketMetrics(rawBucket, true);
    if (rawBucket.kind !== 'onscreen') {
      finalized.unkeyedCount = null;
    }
    fileCategoryRows.push({
      category: rawBucket.category,
      kind: rawBucket.kind,
      classificationSource: rawBucket.classificationSource,
      ...finalized,
    });
  }

  const onscreenEntryCategoryRows = [];
  for (const key of [...acc.onscreenEntryCategories.keys()].sort()) {
    const rawBucket = acc.onscreenEntryCategories.get(key);
    const finalized = finalizeBucketMetrics(rawBucket, false);
    delete finalized.fileCount;
    delete finalized.multiEntryFileCount;
    delete finalized.entriesPerFileMedian;
    onscreenEntryCategoryRows.push({
      category: rawBucket.category,
      classificationSource: rawBucket.classificationSource,
      ...finalized,
    });
  }

  const fileCategoryComplexity = fileCategoryRows
    .filter((r) => r.kind === 'subtitle' || r.category === 'onscreen_active')
    .map((r) =>
      scoreCategoryComplexity(r, {
        scope: 'file_category',
        category: r.category,
        kind: r.kind,
      })
    );

  const onscreenEntryComplexity = onscreenEntryCategoryRows.map((r) =>
    scoreCategoryComplexity(r, {
      scope: 'onscreen_entry',
      category: r.category,
      kind: 'onscreen',
    })
  );

  const activeOnscreen = finalizeBucketMetrics(acc.activeOnscreenBucket, false);
  const activeSubtitles = finalizeBucketMetrics(acc.activeSubtitleBucket, false);
  activeSubtitles.unkeyedCount = null;

  // Cross-invariant assertions on single canonical accumulator
  const sumFileCategories = fileCategoryRows.reduce((s, r) => s + r.fileCount, 0);
  if (sumFileCategories !== acc.totalFiles) {
    throw new Error(
      `Inventory invariant failed: sum(fileCategories)=${sumFileCategories} !== totalFiles=${acc.totalFiles}`
    );
  }
  const sumOnscreenEntryCategories = onscreenEntryCategoryRows.reduce(
    (s, r) => s + r.entryCount,
    0
  );
  if (sumOnscreenEntryCategories !== activeOnscreen.entryCount) {
    throw new Error(
      `Inventory invariant failed: sum(onscreenEntryCategories)=${sumOnscreenEntryCategories} !== activeOnscreenEntries=${activeOnscreen.entryCount}`
    );
  }
  const sumOnscreenUnkeyed = onscreenEntryCategoryRows.reduce(
    (s, r) => s + (r.unkeyedCount ?? 0),
    0
  );
  if (sumOnscreenUnkeyed !== activeOnscreen.unkeyedCount) {
    throw new Error(
      `Inventory invariant failed: sum(onscreenEntryCategories.unkeyedCount)=${sumOnscreenUnkeyed} !== activeOnscreen.unkeyedCount=${activeOnscreen.unkeyedCount}`
    );
  }

  const totalAllFileEntries = Object.values(acc.byArchive).reduce(
    (s, a) => s + a.allFileEntries,
    0
  );
  const totalActiveEntries = activeOnscreen.entryCount + activeSubtitles.entryCount;

  return {
    generatedAt,
    wolvenkitVersion: acc.wolvenkitVersion,
    baselineCapturedAt: acc.baselineCapturedAt,
    sourceArchives: acc.sourceArchives,
    metricDefinitions: METRIC_DEFINITIONS,
    reproducibility: REPRODUCIBILITY_SPEC,
    coverage: {
      totalFiles: acc.totalFiles,
      byArchive: acc.byArchive,
      byRootType: acc.byRootType,
      zeroEntryContentFiles: acc.zeroEntryContentFiles,
      allEmptyTextFiles: acc.allEmptyTextFiles,
      duplicateGroupCount: duplicateGroups.length,
      duplicateFileCount: duplicateGroups.reduce((s, g) => s + g.fileCount, 0),
      duplicateGroups,
    },
    hashResolutionAudit: {
      ...acc.hashResolutionAudit,
      subtitleMapAudits,
    },
    totals: {
      allFilesEntryCount: totalAllFileEntries,
      activeContentEntryCount: totalActiveEntries,
      activeOnscreen,
      activeSubtitles,
      combinedActive: {
        entryCount: totalActiveEntries,
        nonEmptyEntryCount: activeOnscreen.nonEmptyEntryCount + activeSubtitles.nonEmptyEntryCount,
        emptyEntryCount: activeOnscreen.emptyEntryCount + activeSubtitles.emptyEntryCount,
        translatableSlotCount:
          activeOnscreen.translatableSlotCount + activeSubtitles.translatableSlotCount,
        uniqueTexts: acc.combinedActiveUniqueTexts.size,
        normalizedUniqueTexts: acc.combinedActiveNormalizedUniqueTexts.size,
      },
    },
    schemas: {
      headerKeyVariants: mapToSortedObject(acc.schemas.headerKeys),
      rootChunkTypes: mapToSortedObject(acc.schemas.rootChunkTypes),
      rootDataTypes: mapToSortedObject(acc.schemas.rootDataTypes),
      entryKeySchemas: mapToSortedObject(acc.schemas.entryKeySchemas),
      unusualFiles: acc.schemas.unusualFiles,
      onscreenSecondaryKeyTopPrefixes: [...acc.onscreenSecondaryKeyPrefixes.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 40)
        .map(([prefix, count]) => ({ prefix, count })),
      metadataAvailabilityMatrix: {
        onscreen_entries: {
          direct: ['primaryKey', 'secondaryKey', 'femaleVariant', 'maleVariant', 'locdatamap_active_path'],
          inferred: ['secondaryKey_prefix_category'],
          unavailable: ['uiWidgetBinding'],
        },
        subtitle_entries: {
          direct: ['stringId', 'femaleVariant', 'maleVariant', 'subtitleGroup_from_SubtitleMap'],
          inferred: ['directory_category', 'questId_or_gigId_or_voicesetHint'],
          unavailable: ['speakerPerLine', 'dialogueTurnOrder', 'branchingContext'],
        },
      },
    },
    categories: {
      fileCategories: fileCategoryRows,
      onscreenEntryCategories: onscreenEntryCategoryRows,
    },
    complexity: {
      rubric: COMPLEXITY_RUBRIC,
      fileCategories: fileCategoryComplexity,
      onscreenEntryCategories: onscreenEntryComplexity,
    },
    files: acc.files,
  };
}

/**
 * Pure projection of all 6 reports from the single canonical InventoryModel.
 */
export function projectInventoryReports(model) {
  const inventorySummary = {
    generatedAt: model.generatedAt,
    wolvenkitVersion: model.wolvenkitVersion,
    baselineCapturedAt: model.baselineCapturedAt,
    sourceArchives: model.sourceArchives,
    metricDefinitions: model.metricDefinitions,
    reproducibility: model.reproducibility,
    coverage: {
      totalFiles: model.coverage.totalFiles,
      byArchive: model.coverage.byArchive,
      byRootType: model.coverage.byRootType,
      zeroEntryContentFileCount: model.coverage.zeroEntryContentFiles.length,
      allEmptyTextFileCount: model.coverage.allEmptyTextFiles.length,
      duplicateGroupCount: model.coverage.duplicateGroupCount,
      duplicateFileCount: model.coverage.duplicateFileCount,
    },
    hashResolutionAudit: {
      wolvenkitResolvedCount: model.hashResolutionAudit.wolvenkitResolvedCount,
      subtitleMapResolvedCount: model.hashResolutionAudit.subtitleMapResolvedCount,
      unresolvedCount: model.hashResolutionAudit.unresolvedCount,
      fnv1a64VerifiedCount: model.hashResolutionAudit.fnv1a64VerifiedCount,
      fnv1a64MismatchCount: model.hashResolutionAudit.fnv1a64MismatchCount,
      subtitleMapAudits: model.hashResolutionAudit.subtitleMapAudits,
    },
    totals: model.totals,
  };

  const fileInventory = {
    generatedAt: model.generatedAt,
    totalFiles: model.files.length,
    files: model.files,
  };

  const schemaReport = {
    generatedAt: model.generatedAt,
    schemas: model.schemas,
    duplicateGroups: model.coverage.duplicateGroups,
    zeroEntryContentFiles: model.coverage.zeroEntryContentFiles,
    allEmptyTextFiles: model.coverage.allEmptyTextFiles,
    hashResolutionDetails: model.hashResolutionAudit.resolvedDetails,
    unresolvedHashes: model.hashResolutionAudit.unresolvedHashes,
    subtitleMapAudits: model.hashResolutionAudit.subtitleMapAudits,
  };

  const categoryReport = {
    generatedAt: model.generatedAt,
    metricDefinitions: model.metricDefinitions,
    fileCategories: model.categories.fileCategories,
    onscreenEntryCategories: model.categories.onscreenEntryCategories,
  };

  const complexityReport = {
    generatedAt: model.generatedAt,
    rubric: model.complexity.rubric,
    fileCategories: model.complexity.fileCategories,
    onscreenEntryCategories: model.complexity.onscreenEntryCategories,
  };

  const md = buildMarkdownReport(model);

  return {
    'inventory-summary.json': JSON.stringify(inventorySummary, null, 2) + '\n',
    'file-inventory.json': JSON.stringify(fileInventory, null, 2) + '\n',
    'schema-report.json': JSON.stringify(schemaReport, null, 2) + '\n',
    'category-report.json': JSON.stringify(categoryReport, null, 2) + '\n',
    'complexity-report.json': JSON.stringify(complexityReport, null, 2) + '\n',
    'inventory-report.md': md,
  };
}

function buildMarkdownReport(model) {
  const lines = [];
  lines.push('# Cyberpunk 2077 Localization Inventory Report');
  lines.push('');
  lines.push(`- **Generated At:** ${model.generatedAt}`);
  lines.push(`- **WolvenKit.CLI Version:** ${model.wolvenkitVersion}`);
  lines.push(`- **Source Baseline Captured At:** ${model.baselineCapturedAt}`);
  lines.push('');
  lines.push('## 1. Verified Coverage & File Counts (Direct Facts)');
  lines.push('');
  lines.push(`- **Total Files:** ${model.coverage.totalFiles}`);
  for (const [arch, info] of Object.entries(model.coverage.byArchive)) {
    lines.push(
      `  - \`${arch}\`: ${info.totalFiles} files (${info.activeFiles} active content, ${info.inactiveDuplicateFiles} inactive duplicate, ${info.subtitleMapFiles} map; ${info.activeEntries} active entries)`
    );
  }
  lines.push(`- **Exact-Byte Duplicate Groups:** ${model.coverage.duplicateGroupCount} (${model.coverage.duplicateFileCount} files total)`);
  lines.push(`- **Zero-Entry Content Files:** ${model.coverage.zeroEntryContentFiles.length}`);
  lines.push(`- **All-Empty-Text Content Files:** ${model.coverage.allEmptyTextFiles.length}`);
  lines.push('');
  lines.push('## 2. Hash Resolution & SubtitleMap Audit');
  lines.push('');
  lines.push(`- **WolvenKit Resolved:** ${model.hashResolutionAudit.wolvenkitResolvedCount}`);
  lines.push(`- **Resolved via SubtitleMap (FNV1a-64 Verified):** ${model.hashResolutionAudit.subtitleMapResolvedCount}`);
  lines.push(`- **Unresolved Files:** ${model.hashResolutionAudit.unresolvedCount}`);
  lines.push(`- **FNV1a-64 Mismatches:** ${model.hashResolutionAudit.fnv1a64MismatchCount}`);
  for (const [arch, audit] of Object.entries(model.hashResolutionAudit.subtitleMapAudits)) {
    lines.push(
      `  - \`${arch}\` SubtitleMap: ${audit.uniquePaths} unique refs (${audit.presentInArchive} present, ${audit.danglingCount} dangling, ${audit.collisionCount} hash collisions, ${audit.subtitleGroupMismatchCount} subtitleGroup mismatches)`
    );
  }
  lines.push('');
  lines.push('## 3. Active Content & Unique Text Totals');
  lines.push('');
  lines.push(`- **Active OnScreen Entries:** ${model.totals.activeOnscreen.entryCount} (exact \`uniqueTexts\`: ${model.totals.activeOnscreen.uniqueTexts}, \`normalizedUniqueTexts\`: ${model.totals.activeOnscreen.normalizedUniqueTexts})`);
  lines.push(`- **Active Subtitle Entries:** ${model.totals.activeSubtitles.entryCount} (exact \`uniqueTexts\`: ${model.totals.activeSubtitles.uniqueTexts}, \`normalizedUniqueTexts\`: ${model.totals.activeSubtitles.normalizedUniqueTexts})`);
  lines.push(`- **Combined Active Entries:** ${model.totals.combinedActive.entryCount} (translatable slots: ${model.totals.combinedActive.translatableSlotCount}, exact \`uniqueTexts\`: ${model.totals.combinedActive.uniqueTexts}, \`normalizedUniqueTexts\`: ${model.totals.combinedActive.normalizedUniqueTexts})`);
  lines.push('');
  lines.push('## 4. File Categories');
  lines.push('');
  lines.push('| Category | Source | Files | Entries | Non-Empty | Exact Unique | `<Rich>` | `{...}` | `[...]` |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const c of model.categories.fileCategories) {
    lines.push(
      `| \`${c.category}\` | ${c.classificationSource} | ${c.fileCount} | ${c.entryCount} | ${c.nonEmptyEntryCount} | ${c.uniqueTexts} | ${c.hasRichCount} | ${c.hasPlaceholderCount} | ${c.hasBracketCount} |`
    );
  }
  lines.push('');
  lines.push('## 5. Active OnScreen Entry Categories (`secondaryKey`-Based)');
  lines.push('');
  lines.push('| Category | Source | Entries | Non-Empty | Exact Unique | `<Rich>` | `{...}` | `[...]` |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const c of model.categories.onscreenEntryCategories) {
    lines.push(
      `| \`${c.category}\` | ${c.classificationSource} | ${c.entryCount} | ${c.nonEmptyEntryCount} | ${c.uniqueTexts} | ${c.hasRichCount} | ${c.hasPlaceholderCount} | ${c.hasBracketCount} |`
    );
  }
  lines.push('');
  lines.push('## 6. Complexity Assessment Summary');
  lines.push('');
  lines.push('| Scope / Category | Measurable Score | Measurable Tier | Overall Assessment Tier | Insufficient Data Dimensions |');
  lines.push('| :--- | ---: | :--- | :--- | :--- |');
  for (const r of [...model.complexity.fileCategories, ...model.complexity.onscreenEntryCategories]) {
    const dims = r.insufficientDataDimensions.length ? r.insufficientDataDimensions.join(', ') : 'none';
    lines.push(
      `| ${r.scope}: \`${r.category}\` | ${r.measurableScore} | ${r.measurableComplexityTier} | ${r.overallAssessmentTier} | ${dims} |`
    );
  }
  lines.push('');
  lines.push('## 7. Known Metadata Limitations (Unknowns)');
  lines.push('');
  lines.push('- Subtitle files in `lang_en_text.archive` do **not** include per-line speaker names, dialogue turn order, or branching choices (`speakerIdentityAvailability` and `interDialogueDependency` remain `insufficient_data`).');
  lines.push('- Filename hints (such as `vset_*`) carry **0** weight in complexity risk reduction.');
  lines.push('- Unkeyed OnScreen entries (`secondaryKey === ""`) lack key context and remain classified as `needs_review_unkeyed`.');
  lines.push('');
  return lines.join('\n');
}

function deepEqual(a, b, p, diffs) {
  if (a === b) return;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    diffs.push({ path: p, a, b });
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    diffs.push({ path: p, aType: typeof a, bType: typeof b });
    return;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      diffs.push({ path: `${p}.length`, a: a.length, b: b.length });
      return;
    }
    for (let i = 0; i < a.length; i++) deepEqual(a[i], b[i], `${p}[${i}]`, diffs);
    return;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length || !ka.every((k, i) => k === kb[i])) {
    diffs.push({ path: `${p}.$keys`, a: ka, b: kb });
    return;
  }
  for (const k of ka) deepEqual(a[k], b[k], `${p}.${k}`, diffs);
}

/**
 * Deterministically compares all 6 generated inventory reports between two runs,
 * excluding ONLY the documented execution timestamp fields.
 */
export function compareInventoryReportsForReproducibility(dirA, dirB) {
  const reportNames = [
    'inventory-summary.json',
    'file-inventory.json',
    'schema-report.json',
    'category-report.json',
    'complexity-report.json',
    'inventory-report.md',
  ];
  const diffs = [];

  for (const name of reportNames) {
    const pA = path.join(dirA, name);
    const pB = path.join(dirB, name);
    if (!fs.existsSync(pA) || !fs.existsSync(pB)) {
      diffs.push({ file: name, reason: 'missing report file' });
      continue;
    }
    if (name.endsWith('.json')) {
      const objA = JSON.parse(fs.readFileSync(pA, 'utf8'));
      const objB = JSON.parse(fs.readFileSync(pB, 'utf8'));
      delete objA.generatedAt;
      delete objB.generatedAt;
      const fileDiffs = [];
      deepEqual(objA, objB, '$', fileDiffs);
      if (fileDiffs.length > 0) {
        diffs.push({ file: name, count: fileDiffs.length, sample: fileDiffs.slice(0, 5) });
      }
    } else {
      const stripTs = (txt) =>
        txt.replace(/^- \*\*Generated At:\*\* .*$/m, '- **Generated At:** <EXCLUDED>');
      const normA = stripTs(fs.readFileSync(pA, 'utf8'));
      const normB = stripTs(fs.readFileSync(pB, 'utf8'));
      if (normA !== normB) {
        diffs.push({ file: name, reason: 'markdown content mismatch outside Generated At' });
      }
    }
  }

  return {
    passed: diffs.length === 0,
    excludedMetadata: REPRODUCIBILITY_SPEC,
    diffs,
  };
}
