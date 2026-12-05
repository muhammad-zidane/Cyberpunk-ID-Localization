const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

export function normalizeDepotPath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\//g, '\\')
    .toLowerCase();
}

export function fnv1a64(input) {
  const normalized = normalizeDepotPath(input);
  let hash = FNV1A_64_OFFSET;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i) & 0xff;
    hash ^= BigInt(code);
    hash = (hash * FNV1A_64_PRIME) & MASK_64;
  }
  return {
    bigint: hash,
    decimal: hash.toString(10),
    hex: '0x' + hash.toString(16).toUpperCase().padStart(16, '0'),
  };
}

function extractStringValue(val) {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') {
    if (typeof val.$value === 'string') return val.$value;
    if (val.DepotPath !== undefined) return extractStringValue(val.DepotPath);
  }
  return '';
}

function expectedGroupFromPath(normPath) {
  if (
    normPath.includes('\\subtitles\\quest\\') ||
    normPath.includes('\\subtitles\\overlays_quest\\')
  ) {
    return 'quest';
  }
  if (
    normPath.includes('\\subtitles\\open_world\\') ||
    normPath.includes('\\subtitles\\overlay_open_world\\')
  ) {
    return 'open_world';
  }
  if (
    normPath.includes('\\subtitles\\media\\') ||
    normPath.includes('\\subtitles\\overlay_media\\')
  ) {
    return 'media';
  }
  return null;
}

/**
 * Builds an FNV1a-64 hash index from localizationPersistenceSubtitleMap entries,
 * detecting hash collisions, path ambiguity, and subtitleGroup mismatches.
 */
export function buildSubtitleMapIndex(subtitleMapEntries) {
  const byHash = new Map();
  const byPath = new Map();
  const collisions = [];
  const subtitleGroupMismatches = [];

  for (const entry of subtitleMapEntries ?? []) {
    const rawPath = extractStringValue(entry?.subtitleFile);
    const normPath = normalizeDepotPath(rawPath);
    if (!normPath) continue;

    const subtitleGroup = extractStringValue(entry?.subtitleGroup) || null;
    const h = fnv1a64(normPath);

    const expectedGroup = expectedGroupFromPath(normPath);
    if (expectedGroup && subtitleGroup && expectedGroup !== subtitleGroup) {
      subtitleGroupMismatches.push({
        path: normPath,
        subtitleGroup,
        expectedGroupFromPath: expectedGroup,
      });
    }

    if (byPath.has(normPath)) {
      const existing = byPath.get(normPath);
      if (existing.subtitleGroup !== subtitleGroup) {
        subtitleGroupMismatches.push({
          path: normPath,
          subtitleGroup,
          expectedGroupFromPath: `duplicate entry conflict (previous=${existing.subtitleGroup})`,
        });
      }
      continue;
    }

    const record = {
      path: normPath,
      hashDecimal: h.decimal,
      hashHex: h.hex,
      subtitleGroup,
    };
    byPath.set(normPath, record);

    if (!byHash.has(h.decimal)) {
      byHash.set(h.decimal, {
        hashDecimal: h.decimal,
        hashHex: h.hex,
        ambiguous: false,
        candidates: [record],
      });
    } else {
      const bucket = byHash.get(h.decimal);
      bucket.ambiguous = true;
      bucket.candidates.push(record);
    }
  }

  for (const bucket of byHash.values()) {
    if (bucket.ambiguous) {
      collisions.push({
        hashDecimal: bucket.hashDecimal,
        hashHex: bucket.hashHex,
        paths: bucket.candidates.map((c) => c.path),
      });
    }
  }

  return {
    totalEntries: (subtitleMapEntries ?? []).length,
    uniquePaths: byPath.size,
    byHash,
    byPath,
    collisions,
    subtitleGroupMismatches,
  };
}

/**
 * Classifies a localization file strictly from verified CR2W rootType,
 * locdatamap runtime activity, and explicit directory/filename patterns.
 */
export function classifyFile({ archive, resolvedPath, rootType, subtitleGroup, activeInRuntime }) {
  const norm = normalizeDepotPath(resolvedPath);
  const directMetadata = {
    archive,
    rootType: rootType ?? null,
    subtitleGroup: subtitleGroup ?? null,
    activeInRuntime: Boolean(activeInRuntime),
  };
  const inferredMetadata = {};

  if (rootType === 'localizationPersistenceOnScreenEntries') {
    if (activeInRuntime) {
      return {
        category: 'onscreen_active',
        subCategory: archive,
        classificationSource: 'direct',
        directMetadata,
        inferredMetadata,
      };
    }
    return {
      category: 'onscreen_inactive_duplicate',
      subCategory: archive,
      classificationSource: 'direct',
      directMetadata,
      inferredMetadata,
    };
  }

  if (rootType === 'localizationPersistenceSubtitleMap') {
    return {
      category: 'subtitle_map',
      subCategory: archive,
      classificationSource: 'direct',
      directMetadata,
      inferredMetadata,
    };
  }

  if (rootType !== 'localizationPersistenceSubtitleEntries' || !norm) {
    return {
      category: 'unknown',
      subCategory: 'unrecognized_type_or_path',
      classificationSource: 'unknown',
      directMetadata,
      inferredMetadata,
    };
  }

  const baseName = norm.split('\\').pop() ?? '';
  let match;

  if (norm.includes('\\subtitles\\quest\\vset\\') || norm.includes('\\subtitles\\open_world\\voicesets\\')) {
    inferredMetadata.voicesetHint = baseName.replace(/\.json$/, '');
    return {
      category: 'dialogue_voiceset',
      subCategory: norm.includes('\\subtitles\\quest\\vset\\') ? 'quest_vset' : 'open_world_voiceset',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (norm.includes('\\subtitles\\overlays_quest\\')) {
    match = norm.match(/\\subtitles\\overlays_quest\\([^\\]+)\\/);
    if (match) inferredMetadata.questId = match[1];
    return {
      category: 'quest_ep1_overlay',
      subCategory: inferredMetadata.questId ?? 'overlays_quest',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if ((match = norm.match(/\\subtitles\\quest\\(q\d+)\\/))) {
    inferredMetadata.questId = match[1];
    return {
      category: 'quest_main',
      subCategory: match[1],
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if ((match = norm.match(/\\subtitles\\quest\\(sq\d+)\\/))) {
    inferredMetadata.questId = match[1];
    return {
      category: 'quest_side',
      subCategory: match[1],
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if ((match = norm.match(/\\subtitles\\quest\\(mq\d+)\\/))) {
    inferredMetadata.questId = match[1];
    return {
      category: 'quest_minor',
      subCategory: match[1],
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (norm.includes('\\subtitles\\open_world\\street_stories\\')) {
    match = baseName.match(/^(sts_[a-z0-9]+_[a-z0-9]+_\d+)/);
    if (match) inferredMetadata.gigId = match[1];
    return {
      category: 'open_world_gig',
      subCategory: 'street_stories',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (norm.includes('\\subtitles\\open_world\\vendors\\')) {
    return {
      category: 'open_world_vendor',
      subCategory: 'vendors',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (
    norm.includes('\\subtitles\\open_world\\minor_activities\\') ||
    norm.includes('\\subtitles\\open_world\\sandbox_activities\\')
  ) {
    return {
      category: 'open_world_activity',
      subCategory: norm.includes('sandbox_activities') ? 'sandbox_activities' : 'minor_activities',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (
    norm.includes('\\subtitles\\open_world\\scenes\\') ||
    norm.includes('\\subtitles\\open_world\\scene\\') ||
    norm.includes('\\subtitles\\overlay_open_world\\')
  ) {
    return {
      category: 'open_world_scene',
      subCategory: norm.includes('overlay_open_world') ? 'overlay_open_world' : 'scenes',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  if (norm.includes('\\subtitles\\media\\') || norm.includes('\\subtitles\\overlay_media\\')) {
    match = norm.match(/\\subtitles\\(?:overlay_)?media\\([^\\]+)\\/);
    return {
      category: 'media_broadcast',
      subCategory: match ? match[1] : 'media',
      classificationSource: 'inferred',
      directMetadata,
      inferredMetadata,
    };
  }

  return {
    category: 'unknown',
    subCategory: 'unclassified_subtitle_path',
    classificationSource: 'unknown',
    directMetadata,
    inferredMetadata,
  };
}

const ITEM_SYSTEM_PREFIXES = new Set([
  'Gameplay-Weapons',
  'Gameplay-Clothing',
  'Gameplay-Clothing_EP1',
  'Gameplay-Cyberware',
  'Gameplay-Items',
  'Gameplay-Consumables',
  'Gameplay-Parts',
  'Gameplay-Vehicles',
]);

/**
 * Classifies an individual OnScreen entry strictly by secondaryKey prefix patterns.
 * Empty secondaryKeys are placed in needs_review_unkeyed without guessing.
 */
export function classifyOnScreenEntry(secondaryKey) {
  const sk = String(secondaryKey ?? '').trim();
  if (!sk) {
    return {
      category: 'needs_review_unkeyed',
      subCategory: 'empty_secondary_key',
      classificationSource: 'unknown',
    };
  }

  const parts = sk.split('-');
  const prefix2 = parts.slice(0, 2).join('-');
  const lower = sk.toLowerCase();

  if (sk.startsWith('UI-Credits')) {
    return {
      category: 'ui_credits',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (sk.startsWith('UI-Tutorials') || sk.startsWith('Gameplay-Tutorials')) {
    return {
      category: 'tutorial_help',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (sk.startsWith('UI-GlobalTV')) {
    return {
      category: 'media_ui',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (sk.startsWith('UI-')) {
    return {
      category: 'ui_menu_settings',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (ITEM_SYSTEM_PREFIXES.has(prefix2)) {
    return {
      category: 'items_equipment',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (sk.startsWith('Gameplay-')) {
    return {
      category: 'gameplay_systems',
      subCategory: prefix2,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  if (sk.startsWith('Story-base') || sk.startsWith('Story-ep1')) {
    let subCategory = 'story_other';
    if (lower.includes('shard')) subCategory = 'story_shard';
    else if (lower.includes('codex')) subCategory = 'story_codex';
    else if (lower.includes('journal')) subCategory = 'story_journal';
    else if (lower.includes('-gui-')) subCategory = 'story_gui';
    else if (lower.includes('-quest') || lower.includes('-q')) subCategory = 'story_quest';
    return {
      category: 'story_quest_lore',
      subCategory,
      classificationSource: 'inferred_from_secondary_key',
    };
  }

  return {
    category: 'unknown',
    subCategory: prefix2 || sk,
    classificationSource: 'unknown',
  };
}

export const COMPLEXITY_RUBRIC = {
  version: '1.0.0',
  denominators: {
    formattingRates: 'nonEmptyEntries (entries where femaleVariant !== "" || maleVariant !== "")',
    longEntryOver150Rate: 'nonEmptyEntries (based on max character length between femaleVariant and maleVariant)',
    emptyEntryRate: 'totalEntries (all entries in the category)',
    unkeyedRate: 'totalEntries (OnScreen categories only; null for file subtitle categories)',
    multiEntryFileRate: 'totalFiles (file categories with > 1 entry / totalFiles)',
  },
  weights: {
    formattingComplexity: 0.4,
    textLengthComplexity: 0.35,
    manualReviewRisk: 0.25,
  },
  formulas: {
    formattingScore:
      'min(100, (richTagRate * 35 + placeholderRate * 35 + stageCueRate * 15 + multilineRate * 10 + genderVariantRate * 5) * 10)',
    textLengthScore: 'min(100, (min(p90Chars, 400) / 400) * 60 + longEntryOver150Rate * 40)',
    measurableRiskScore:
      'min(100, (richTagRate * 25 + placeholderRate * 25 + bracketIssueRate * 25 + genderVariantRate * 15 + unkeyedRate * 10 + emptyEntryRate * 5) * 10)',
    measurableScore:
      'round2(0.40 * formattingScore + 0.35 * textLengthScore + 0.25 * measurableRiskScore)',
  },
  thresholds: {
    measurableComplexityTier: {
      high: '>= 60',
      medium: '>= 25 and < 60',
      low: '< 25',
    },
    overallAssessmentTier: {
      needs_review: 'Category is unknown or needs_review_unkeyed',
      high_measurable_complexity: 'measurableScore >= 60',
      high_risk_insufficient_data:
        'measurableScore < 60 AND insufficientDataDimensions.length > 0 (risk due to missing context/speaker metadata, NOT measured text difficulty)',
      medium_measurable_complexity:
        'insufficientDataDimensions.length === 0 AND 25 <= measurableScore < 60',
      low_measurable_complexity:
        'insufficientDataDimensions.length === 0 AND measurableScore < 25',
    },
  },
  metadataPolicy:
    'Speaker identity is insufficient_data for subtitle dialogue (requires external .scene or voiceovermap) and measured_not_applicable for non-dialogue OnScreen lookup entries. Filename/prefix hints such as vset_* have weight 0 and never lower risk.',
};

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

/**
 * Computes a reproducible complexity assessment for one category from accumulated stats.
 */
export function scoreCategoryComplexity(stats, metaContext) {
  const totalEntries = stats.entryCount;
  const nonEmptyEntries = stats.nonEmptyEntryCount;
  const totalFiles = stats.fileCount ?? null;
  const denom = nonEmptyEntries > 0 ? nonEmptyEntries : 1;

  const richTagRate = nonEmptyEntries > 0 ? stats.hasRichCount / denom : 0;
  const placeholderRate = nonEmptyEntries > 0 ? stats.hasPlaceholderCount / denom : 0;
  const stageCueRate = nonEmptyEntries > 0 ? stats.hasBracketCount / denom : 0;
  const bracketIssueRate = nonEmptyEntries > 0 ? stats.unbalancedOrNestedBracketCount / denom : 0;
  const multilineRate = nonEmptyEntries > 0 ? stats.hasNewlineCount / denom : 0;
  const genderVariantRate = nonEmptyEntries > 0 ? stats.hasMaleVariantCount / denom : 0;
  const longEntryOver150Rate = nonEmptyEntries > 0 ? stats.longOver150Count / denom : 0;
  const emptyEntryRate = totalEntries > 0 ? stats.emptyEntryCount / totalEntries : 0;
  const isOnscreen = metaContext.kind === 'onscreen' || metaContext.scope === 'onscreen_entry';
  const unkeyedRate =
    isOnscreen && totalEntries > 0 ? (stats.unkeyedCount ?? 0) / totalEntries : 0;
  const multiEntryFileRate =
    totalFiles && totalFiles > 0 ? (stats.multiEntryFileCount ?? 0) / totalFiles : null;

  const p90Chars = stats.lengthStats?.p90 ?? 0;

  const formattingScore = Math.min(
    100,
    (richTagRate * 35 +
      placeholderRate * 35 +
      stageCueRate * 15 +
      multilineRate * 10 +
      genderVariantRate * 5) *
      10
  );
  const textLengthScore = Math.min(
    100,
    (Math.min(p90Chars, 400) / 400) * 60 + longEntryOver150Rate * 40
  );
  const measurableRiskScore = Math.min(
    100,
    (richTagRate * 25 +
      placeholderRate * 25 +
      bracketIssueRate * 25 +
      genderVariantRate * 15 +
      unkeyedRate * 10 +
      emptyEntryRate * 5) *
      10
  );

  const measurableScore = round2(
    0.4 * formattingScore + 0.35 * textLengthScore + 0.25 * measurableRiskScore
  );

  const measurableComplexityTier =
    measurableScore >= 60 ? 'high' : measurableScore >= 25 ? 'medium' : 'low';

  const isSubtitle = metaContext.kind === 'subtitle';
  const isUnkeyedOrUnknown =
    metaContext.category === 'unknown' || metaContext.category === 'needs_review_unkeyed';

  const dimensions = {
    directContextAvailability: {
      status: isSubtitle || isUnkeyedOrUnknown ? 'insufficient_data' : 'measured',
      detail: isSubtitle
        ? 'Subtitle CR2W files store stringId/variants only without quest/scene line descriptions'
        : isUnkeyedOrUnknown
          ? 'Entries lack secondaryKey context identifiers'
          : 'Entries carry explicit secondaryKey hierarchy',
    },
    speakerIdentityAvailability: {
      status: isSubtitle ? 'insufficient_data' : 'measured_not_applicable',
      detail: isSubtitle
        ? 'Text archives do not store speaker/actor per entry (requires external .scene or voiceovermap resources)'
        : 'OnScreen UI/item/lore entries are non-dialogue lookup strings without spoken actor turns',
      unverifiedPathHintWeight: 0,
    },
    interDialogueDependency: {
      status: isSubtitle ? 'insufficient_data' : 'measured_not_applicable',
      detail: isSubtitle
        ? 'Turn order and branching choices are absent from subtitle JSON; file entry counts are structural proxies only'
        : 'OnScreen entries are standalone lookup strings',
      structuralProxies:
        totalFiles !== null
          ? {
              multiEntryFileRate: multiEntryFileRate !== null ? round4(multiEntryFileRate) : null,
              entriesPerFileMedian: stats.entriesPerFileMedian ?? null,
            }
          : null,
    },
    formattingComplexity: {
      status: 'measured',
      score: round2(formattingScore),
      weight: COMPLEXITY_RUBRIC.weights.formattingComplexity,
      indicators: {
        richTagRate: round4(richTagRate),
        placeholderRate: round4(placeholderRate),
        stageCueRate: round4(stageCueRate),
        bracketIssueRate: round4(bracketIssueRate),
        multilineRate: round4(multilineRate),
        genderVariantRate: round4(genderVariantRate),
      },
    },
    textLengthComplexity: {
      status: 'measured',
      score: round2(textLengthScore),
      weight: COMPLEXITY_RUBRIC.weights.textLengthComplexity,
      indicators: {
        p90Chars,
        longEntryOver150Rate: round4(longEntryOver150Rate),
      },
    },
    manualReviewRisk: {
      status: 'measured_with_insufficient_data_flags',
      score: round2(measurableRiskScore),
      weight: COMPLEXITY_RUBRIC.weights.manualReviewRisk,
      indicators: {
        emptyEntryRate: round4(emptyEntryRate),
        unkeyedRate: isOnscreen ? round4(unkeyedRate) : null,
      },
    },
  };

  const insufficientDataDimensions = Object.entries(dimensions)
    .filter(([, dim]) => dim.status === 'insufficient_data')
    .map(([name]) => name);

  let overallAssessmentTier;
  let tierReason;
  if (isUnkeyedOrUnknown) {
    overallAssessmentTier = 'needs_review';
    tierReason = 'Category lacks classification keys or verified path rules.';
  } else if (measurableScore >= 60) {
    overallAssessmentTier = 'high_measurable_complexity';
    tierReason = `measurableScore (${measurableScore}) >= 60 from formatting/length density.`;
  } else if (insufficientDataDimensions.length > 0) {
    overallAssessmentTier = 'high_risk_insufficient_data';
    tierReason =
      `measurableScore is ${measurableScore} (${measurableComplexityTier}), elevated to high_risk_insufficient_data because [${insufficientDataDimensions.join(', ')}] lack direct metadata in text archives.`;
  } else if (measurableScore >= 25) {
    overallAssessmentTier = 'medium_measurable_complexity';
    tierReason = `measurableScore (${measurableScore}) is between 25 and 60 with no missing metadata dimensions.`;
  } else {
    overallAssessmentTier = 'low_measurable_complexity';
    tierReason = `measurableScore (${measurableScore}) < 25 with secondaryKey context available.`;
  }

  return {
    category: metaContext.category,
    scope: metaContext.scope,
    denominators: {
      totalFiles,
      totalEntries,
      nonEmptyEntries,
    },
    measurableScore,
    measurableComplexityTier,
    overallAssessmentTier,
    tierReason,
    insufficientDataDimensions,
    manualReviewRequired:
      insufficientDataDimensions.length > 0 ||
      measurableScore >= 25 ||
      bracketIssueRate > 0 ||
      isUnkeyedOrUnknown,
    dimensions,
  };
}
