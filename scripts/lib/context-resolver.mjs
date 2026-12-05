import fs from 'node:fs';
import path from 'node:path';
import { validateAgainstSchema } from './schema-validator.mjs';

function stableCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolves .scene candidates for a single locstringId deterministically:
 *   - canonical > versioned_patch(major,minor) > versioned_gold ONLY within the same normalized sceneFamily.
 *   - Any unnormalized family or cross-family semantic conflict -> status "ambiguous".
 */
export function resolveSceneCandidates(rawCandidates) {
  if (!rawCandidates || rawCandidates.length === 0) {
    return null;
  }

  const candidates = rawCandidates
    .map((c) => ({ ...c, selected: false }))
    .sort(
      (a, b) =>
        stableCompare(a.archiveKey, b.archiveKey) ||
        stableCompare(a.scenePath, b.scenePath) ||
        b.versionRank - a.versionRank ||
        Number(a.isChoiceOption) - Number(b.isChoiceOption)
    );

  const unnormalized = candidates.filter((c) => !c.familyNormalized || !c.sceneFamily);
  if (unnormalized.length > 0) {
    return {
      resolutionStatus: 'ambiguous',
      resolutionReason:
        'At least one candidate scene path uses an unnormalized \\versions\\ structure; cannot determine family priority.',
      multiSceneShared: candidates.length > 1,
      winner: null,
      candidates,
      conflicts: [
        {
          conflictType: 'unnormalized_scene_family',
          detail: 'Scene path outside canonical/patch/gold conventions',
          candidates: candidates.map((c) => c.scenePath),
        },
      ],
    };
  }

  const byFamily = new Map();
  for (const c of candidates) {
    if (!byFamily.has(c.sceneFamily)) byFamily.set(c.sceneFamily, []);
    byFamily.get(c.sceneFamily).push(c);
  }

  const semanticSig = (c) =>
    JSON.stringify({
      speakerActorName: c.speakerActorName ?? null,
      isPlayerSpeaker: Boolean(c.isPlayerSpeaker),
      addresseeActorName: c.addresseeActorName ?? null,
      isPlayerAddressee: Boolean(c.isPlayerAddressee),
      rawPlayerGenderMask: c.rawPlayerGenderMask ?? null,
      isChoiceOption: Boolean(c.isChoiceOption),
    });

  const familyWinners = [];
  for (const family of [...byFamily.keys()].sort()) {
    const group = byFamily.get(family).slice().sort(
      (a, b) => b.versionRank - a.versionRank || stableCompare(a.scenePath, b.scenePath)
    );
    const topRank = group[0].versionRank;
    const topTier = group.filter((c) => c.versionRank === topRank);
    if (topTier.length > 1) {
      const sigs = new Set(topTier.map(semanticSig));
      if (sigs.size > 1) {
        return {
          resolutionStatus: 'ambiguous',
          resolutionReason: `Conflicting lines for same locstringId at equal rank inside scene family ${family}.`,
          multiSceneShared: true,
          winner: null,
          candidates,
          conflicts: [
            {
              conflictType: 'intra_scene_semantic_conflict',
              detail: `Multiple lines inside ${family} disagree on speaker/addressee/mask`,
              candidates: topTier.map((c) => `${c.scenePath} (${c.speakerActorName ?? 'unknown'})`),
            },
          ],
        };
      }
    }
    familyWinners.push(group[0]);
  }

  if (familyWinners.length === 1) {
    const winner = familyWinners[0];
    winner.selected = true;
    const hasLowerVersions = candidates.length > 1;
    return {
      resolutionStatus: hasLowerVersions ? 'resolved_version_priority' : 'resolved_direct',
      resolutionReason: hasLowerVersions
        ? `Selected ${winner.versionTier} (${winner.scenePath}) over ${candidates.length - 1} lower-priority version(s) in family ${winner.sceneFamily}.`
        : `Unique locstringId match in ${winner.scenePath}.`,
      multiSceneShared: false,
      winner,
      candidates,
      conflicts: [],
    };
  }

  // Cross-scene family collision: check semantic agreement
  const sigSet = new Set(familyWinners.map(semanticSig));
  if (sigSet.size > 1) {
    return {
      resolutionStatus: 'ambiguous',
      resolutionReason: `locstringId appears across ${familyWinners.length} distinct scene families with conflicting speaker, addressee, or playerGenderMask.`,
      multiSceneShared: true,
      winner: null,
      candidates,
      conflicts: [
        {
          conflictType: 'cross_scene_semantic_conflict',
          detail: 'Distinct scene families disagree on speaker/addressee/playerGenderMask',
          candidates: familyWinners.map(
            (w) =>
              `${w.scenePath} [speaker=${w.speakerActorName ?? 'null'}, mask=${w.rawPlayerGenderMask}]`
          ),
        },
      ],
    };
  }

  const winner = familyWinners[0];
  winner.selected = true;
  return {
    resolutionStatus: 'resolved_shared_consistent',
    resolutionReason: `locstringId shared across ${familyWinners.length} scene families with identical speaker, addressee, and playerGenderMask.`,
    multiSceneShared: true,
    winner,
    candidates,
    conflicts: [],
  };
}

function toBundleSceneCandidate(c) {
  return {
    archiveKey: c.archiveKey,
    scenePath: c.scenePath,
    sceneFamily: c.sceneFamily,
    familyNormalized: c.familyNormalized,
    versionTier: c.versionTier,
    versionRank: c.versionRank,
    selected: Boolean(c.selected),
    speakerRawId: c.speakerRawId ?? null,
    speakerActorName: c.speakerActorName ?? null,
    isPlayerSpeaker: Boolean(c.isPlayerSpeaker),
    addresseeRawId: c.addresseeRawId ?? null,
    addresseeActorName: c.addresseeActorName ?? null,
    isPlayerAddressee: Boolean(c.isPlayerAddressee),
    rawPlayerGenderMask: c.rawPlayerGenderMask ?? null,
    playerGenderTarget: c.playerGenderTarget ?? 'unknown',
    isChoiceOption: Boolean(c.isChoiceOption),
  };
}

/**
 * Resolves ContextBundles deterministically for all active entries, validates each
 * against context-bundle.schema.json, and projects summary & audit reports.
 */
export function buildContextBundlesAndReports({
  activeEntries,
  sceneRecordsByLocId,
  voiceoverByStringId,
  lengthByStringId,
  journalByPrimaryKey,
  sourceBaselineSha256,
  contextBundleSchema,
  generatedAt = new Date().toISOString(),
  extraAuditStats = {},
}) {
  const sortedEntries = activeEntries
    .slice()
    .sort(
      (a, b) =>
        stableCompare(a.archive, b.archive) ||
        stableCompare(a.depotPath, b.depotPath) ||
        a.entryIndex - b.entryIndex ||
        stableCompare(a.entryId, b.entryId)
    );

  const shards = new Map();
  const stats = {
    totalActiveEntries: sortedEntries.length,
    byKind: {
      onscreen: { total: 0, byConfidence: {} },
      subtitle: { total: 0, byConfidence: {} },
    },
    byConfidence: {},
    byResolutionStatus: {},
    sceneAudit: {
      matchedEntries: 0,
      resolvedDirect: 0,
      resolvedVersionPriority: 0,
      resolvedSharedConsistent: 0,
      ambiguous: 0,
      unmatchedSubtitles: 0,
      ambiguousSamples: [],
      sharedConsistentSamples: [],
    },
    voiceoverAudit: {
      matchedSubtitles: 0,
      multiChannelEntries: 0,
      genderedVoConflictEntries: 0,
      inferredVoOnlyFallbackEntries: 0,
    },
    lengthAudit: {
      matchedSubtitles: 0,
      unmatchedSubtitles: 0,
      lengthConflictEntries: 0,
      femaleLengths: [],
    },
    journalAudit: {
      matchedOnscreenEntries: 0,
      matchedUnkeyedOnscreenEntries: 0,
      totalUnkeyedOnscreenEntries: 0,
      unmatchedUnkeyedOnscreenEntries: 0,
    },
    schemaValidation: {
      validatedCount: 0,
      failedCount: 0,
      sampleErrors: [],
    },
  };

  for (const item of sortedEntries) {
    const entryKey = `${item.archive}::${item.depotPath}::${item.entryId}::${item.entryIndex}`;
    const evidence = [];
    const conflicts = [];

    let contextConfidence = 'insufficient_context';
    let contextSourceKind = 'none';
    let resolutionStatus = 'insufficient_context';
    let resolutionReason = 'No deterministic or inferred context found in indexed game resources.';
    let sceneContext = null;
    let voiceoverContext = null;
    let lengthContext = null;
    let journalContext = null;

    if (item.kind === 'subtitle') {
      const rawSceneMatches = sceneRecordsByLocId.get(item.entryId) ?? [];
      const sceneRes = resolveSceneCandidates(rawSceneMatches);
      const voRec = voiceoverByStringId.get(item.entryId) ?? null;
      const lenRec = lengthByStringId.get(item.entryId) ?? null;

      if (voRec) {
        stats.voiceoverAudit.matchedSubtitles++;
        if (voRec.channels.length > 1) stats.voiceoverAudit.multiChannelEntries++;
        if (voRec.genderedVoConflict) {
          stats.voiceoverAudit.genderedVoConflictEntries++;
          conflicts.push({
            conflictType: 'voiceover_gendered_split_conflict',
            detail: 'hasGenderedVo differs across voiceovermap chunks for this stringId.',
            candidates: voRec.chunkRecords.map(
              (r) => `${r.archiveKey}/${r.channel}:hasGenderedVo=${r.hasGenderedVo}`
            ),
          });
        }
        voiceoverContext = voRec;
        evidence.push({
          sourceKind: 'voiceovermap',
          relationType: 'stringId_exact_match',
          archiveKey: voRec.chunkRecords[0].archiveKey,
          resourcePath: voRec.channels.join(','),
          matchedKey: item.entryId,
          detail: `Matched ${voRec.chunkRecords.length} voiceovermap chunk record(s) across channels [${voRec.channels.join(', ')}].`,
        });
      }

      if (lenRec) {
        stats.lengthAudit.matchedSubtitles++;
        if (lenRec.lengthConflict) stats.lengthAudit.lengthConflictEntries++;
        if (typeof lenRec.femaleLength === 'number' && lenRec.femaleLength >= 0) {
          stats.lengthAudit.femaleLengths.push(lenRec.femaleLength);
        }
        lengthContext = lenRec;
        evidence.push({
          sourceKind: 'voiceover_length_map',
          relationType: 'stringId_exact_match',
          archiveKey: item.archive,
          resourcePath: lenRec.sourcePath,
          matchedKey: item.entryId,
          detail: lenRec.lengthConflict
            ? 'Duplicate length entries disagreed; lengths cleared.'
            : `femaleLength=${lenRec.femaleLength}s, maleLength=${lenRec.maleLength}s`,
        });
      } else {
        stats.lengthAudit.unmatchedSubtitles++;
      }

      if (sceneRes) {
        stats.sceneAudit.matchedEntries++;
        const w = sceneRes.winner;
        const primary = w ?? sceneRes.candidates[0];
        sceneContext = {
          selectedScenePath: w ? w.scenePath : null,
          selectedSceneFamily: w ? w.sceneFamily : null,
          multiSceneShared: sceneRes.multiSceneShared,
          isChoiceOption: primary.isChoiceOption,
          speakerRawId: w ? (w.speakerRawId ?? null) : null,
          speakerActorName: w ? (w.speakerActorName ?? null) : null,
          isPlayerSpeaker: w ? Boolean(w.isPlayerSpeaker) : false,
          addresseeRawId: w ? (w.addresseeRawId ?? null) : null,
          addresseeActorName: w ? (w.addresseeActorName ?? null) : null,
          isPlayerAddressee: w ? Boolean(w.isPlayerAddressee) : false,
          playerActorRawIds: primary.playerActorRawIds ?? [],
          rawPlayerGenderMask: w ? (w.rawPlayerGenderMask ?? null) : null,
          playerGenderTarget: w ? w.playerGenderTarget : 'unknown',
          voParams: w ? (w.voParams ?? null) : null,
          surroundingLocstringIds: w ? w.surroundingLocstringIds : { prev: [], next: [] },
          candidateScenes: sceneRes.candidates.map(toBundleSceneCandidate),
        };

        for (const c of sceneRes.candidates) {
          evidence.push({
            sourceKind: 'scene',
            relationType: c.isChoiceOption
              ? 'locstringId_ruid_choice_option'
              : 'locstringId_ruid_dialog_line',
            archiveKey: c.archiveKey,
            resourcePath: c.scenePath,
            matchedKey: item.entryId,
            detail: `tier=${c.versionTier}, selected=${c.selected}, speaker=${c.speakerActorName ?? 'null'}(raw=${c.speakerRawId}), mask=${c.rawPlayerGenderMask}`,
          });
        }

        if (sceneRes.conflicts.length > 0) {
          for (const cf of sceneRes.conflicts) conflicts.push(cf);
        }

        if (sceneRes.resolutionStatus === 'ambiguous') {
          contextConfidence = 'ambiguous';
          contextSourceKind = 'conflicting_sources';
          resolutionStatus = 'ambiguous';
          resolutionReason = sceneRes.resolutionReason;
          stats.sceneAudit.ambiguous++;
          if (stats.sceneAudit.ambiguousSamples.length < 25) {
            stats.sceneAudit.ambiguousSamples.push({
              entryKey,
              stringId: item.entryId,
              reason: resolutionReason,
              candidates: sceneRes.candidates.map((c) => c.scenePath),
            });
          }
        } else {
          contextConfidence = 'direct_verified_scene';
          contextSourceKind = 'scene_resource';
          resolutionStatus = sceneRes.resolutionStatus;
          resolutionReason = sceneRes.resolutionReason;
          if (resolutionStatus === 'resolved_direct') stats.sceneAudit.resolvedDirect++;
          else if (resolutionStatus === 'resolved_version_priority') {
            stats.sceneAudit.resolvedVersionPriority++;
          } else if (resolutionStatus === 'resolved_shared_consistent') {
            stats.sceneAudit.resolvedSharedConsistent++;
            if (stats.sceneAudit.sharedConsistentSamples.length < 25) {
              stats.sceneAudit.sharedConsistentSamples.push({
                entryKey,
                stringId: item.entryId,
                selectedScenePath: w.scenePath,
                candidateCount: sceneRes.candidates.length,
              });
            }
          }
        }
      } else {
        stats.sceneAudit.unmatchedSubtitles++;
        if (voRec) {
          contextConfidence = 'inferred_vo_only';
          contextSourceKind = 'voiceover_map_inferred';
          resolutionStatus = 'inferred_vo_fallback';
          resolutionReason =
            'No matching locstringId.ruid in .scene resources; voiceovermap provides channel/gender VO split and unverified filename hint only.';
          stats.voiceoverAudit.inferredVoOnlyFallbackEntries++;
        }
      }
    } else {
      // OnScreen entry: distinguish cooked_journal_resource vs secondaryKey vs insufficient_context
      const isUnkeyed = !item.secondaryKey;
      if (isUnkeyed) stats.journalAudit.totalUnkeyedOnscreenEntries++;

      const jRefs = journalByPrimaryKey.get(item.entryId) ?? [];
      if (jRefs.length > 0) {
        const sortedRefs = jRefs
          .slice()
          .sort(
            (a, b) =>
              stableCompare(a.archiveKey, b.archiveKey) ||
              stableCompare(a.journalCategory, b.journalCategory) ||
              stableCompare(a.entryId, b.entryId) ||
              stableCompare(a.fieldName, b.fieldName)
          );
        journalContext = {
          primaryKey: item.entryId,
          references: sortedRefs,
        };
        contextConfidence = 'direct_verified_journal';
        contextSourceKind = 'cooked_journal_resource';
        resolutionStatus = 'resolved_journal_direct';
        resolutionReason = `Matched ${sortedRefs.length} LocKey#${item.entryId} reference(s) in cooked_journal.journal.`;
        stats.journalAudit.matchedOnscreenEntries++;
        if (isUnkeyed) stats.journalAudit.matchedUnkeyedOnscreenEntries++;

        for (const jr of sortedRefs.slice(0, 10)) {
          evidence.push({
            sourceKind: 'cooked_journal',
            relationType: 'locKey_primaryKey_match',
            archiveKey: jr.archiveKey,
            resourcePath: jr.journalPath,
            matchedKey: `LocKey#${item.entryId}`,
            detail: `category=${jr.journalCategory}, entryType=${jr.entryType}, id=${jr.entryId}, field=${jr.fieldName}`,
          });
        }
      } else if (!isUnkeyed) {
        contextConfidence = 'secondary_key_only';
        contextSourceKind = 'onscreen_secondary_key';
        resolutionStatus = 'resolved_secondary_key';
        resolutionReason = `OnScreen entry carries structured secondaryKey (${item.secondaryKey}) without cooked_journal reference.`;
        evidence.push({
          sourceKind: 'onscreen_secondary_key',
          relationType: 'secondaryKey_hierarchy',
          archiveKey: item.archive,
          resourcePath: item.depotPath,
          matchedKey: item.secondaryKey,
          detail: `category=${item.category}`,
        });
      } else {
        stats.journalAudit.unmatchedUnkeyedOnscreenEntries++;
      }
    }

    const bundle = {
      schemaVersion: '4a.1.0',
      sourceBaselineSha256,
      entryKey,
      archive: item.archive,
      depotPath: item.depotPath,
      kind: item.kind,
      category: item.category,
      entryId: item.entryId,
      secondaryKey: item.secondaryKey ?? null,
      contextConfidence,
      contextSourceKind,
      resolutionStatus,
      resolutionReason,
      evidence,
      sceneContext,
      voiceoverContext,
      lengthContext,
      journalContext,
      conflicts,
    };

    const val = validateAgainstSchema(contextBundleSchema, bundle);
    stats.schemaValidation.validatedCount++;
    if (!val.passed) {
      stats.schemaValidation.failedCount++;
      if (stats.schemaValidation.sampleErrors.length < 10) {
        stats.schemaValidation.sampleErrors.push({ entryKey, errors: val.errors });
      }
    }

    stats.byKind[item.kind].total++;
    stats.byKind[item.kind].byConfidence[contextConfidence] =
      (stats.byKind[item.kind].byConfidence[contextConfidence] ?? 0) + 1;
    stats.byConfidence[contextConfidence] = (stats.byConfidence[contextConfidence] ?? 0) + 1;
    stats.byResolutionStatus[resolutionStatus] =
      (stats.byResolutionStatus[resolutionStatus] ?? 0) + 1;

    const shardName = `${item.archive}__${item.category}.jsonl`;
    if (!shards.has(shardName)) shards.set(shardName, []);
    shards.get(shardName).push(JSON.stringify(bundle));
  }

  const lenValues = stats.lengthAudit.femaleLengths.slice().sort((a, b) => a - b);
  const pct = (q) =>
    lenValues.length ? lenValues[Math.min(lenValues.length - 1, Math.floor((lenValues.length - 1) * q))] : 0;

  const summary = {
    generatedAt,
    schemaVersion: '4a.1.0',
    sourceBaselineSha256,
    reproducibility: {
      excludedJsonPaths: ['$.generatedAt'],
      excludedMarkdownLinePrefixes: ['- **Generated At:**'],
    },
    extractionAudit: extraAuditStats,
    totals: {
      totalActiveEntries: stats.totalActiveEntries,
      byConfidence: sortObjectKeys(stats.byConfidence),
      byResolutionStatus: sortObjectKeys(stats.byResolutionStatus),
      onscreen: {
        total: stats.byKind.onscreen.total,
        byConfidence: sortObjectKeys(stats.byKind.onscreen.byConfidence),
      },
      subtitle: {
        total: stats.byKind.subtitle.total,
        byConfidence: sortObjectKeys(stats.byKind.subtitle.byConfidence),
      },
    },
    sceneAudit: stats.sceneAudit,
    voiceoverAudit: stats.voiceoverAudit,
    lengthAudit: {
      matchedSubtitles: stats.lengthAudit.matchedSubtitles,
      unmatchedSubtitles: stats.lengthAudit.unmatchedSubtitles,
      lengthConflictEntries: stats.lengthAudit.lengthConflictEntries,
      femaleLengthStatsSec: {
        min: lenValues.length ? lenValues[0] : 0,
        p50: pct(0.5),
        p90: pct(0.9),
        p99: pct(0.99),
        max: lenValues.length ? lenValues[lenValues.length - 1] : 0,
      },
    },
    journalAudit: stats.journalAudit,
    schemaValidation: stats.schemaValidation,
    shards: [...shards.keys()].sort().map((name) => ({
      fileName: name,
      recordCount: shards.get(name).length,
    })),
  };

  const markdown = buildContextMarkdownReport(summary);
  return { shards, summary, markdown };
}

function sortObjectKeys(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}

function buildContextMarkdownReport(summary) {
  const lines = [];
  lines.push('# Cyberpunk 2077 Context Enrichment Report (Phase 4A)');
  lines.push('');
  lines.push(`- **Generated At:** ${summary.generatedAt}`);
  lines.push(`- **Schema Version:** ${summary.schemaVersion}`);
  lines.push(`- **Total Active Entries:** ${summary.totals.totalActiveEntries}`);
  lines.push(`- **Bundle Schema Validation:** ${summary.schemaValidation.validatedCount} validated, ${summary.schemaValidation.failedCount} failed`);
  lines.push('');
  lines.push('## 1. Coverage by Context Confidence');
  lines.push('');
  lines.push('| Confidence | Count |');
  lines.push('| :--- | ---: |');
  for (const [k, v] of Object.entries(summary.totals.byConfidence)) {
    lines.push(`| \`${k}\` | ${v} |`);
  }
  lines.push('');
  lines.push('## 2. Subtitle Context & Scene Collision Audit');
  lines.push('');
  lines.push(`- **Total Subtitles:** ${summary.totals.subtitle.total}`);
  lines.push(`- **Matched in .scene:** ${summary.sceneAudit.matchedEntries}`);
  lines.push(`  - \`resolved_direct\`: ${summary.sceneAudit.resolvedDirect}`);
  lines.push(`  - \`resolved_version_priority\`: ${summary.sceneAudit.resolvedVersionPriority}`);
  lines.push(`  - \`resolved_shared_consistent\`: ${summary.sceneAudit.resolvedSharedConsistent}`);
  lines.push(`  - \`ambiguous\` (conflicts / unnormalized): ${summary.sceneAudit.ambiguous}`);
  lines.push(`- **Unmatched Subtitles (no .scene):** ${summary.sceneAudit.unmatchedSubtitles}`);
  lines.push(`- **Inferred VO-Only Fallback:** ${summary.voiceoverAudit.inferredVoOnlyFallbackEntries}`);
  lines.push('');
  lines.push('## 3. Voiceover Map & Length Report Audit');
  lines.push('');
  lines.push(`- **Matched Subtitles in voiceovermap:** ${summary.voiceoverAudit.matchedSubtitles}`);
  lines.push(`- **Multi-Channel Overlap Entries:** ${summary.voiceoverAudit.multiChannelEntries}`);
  lines.push(`- **hasGenderedVo Conflicts:** ${summary.voiceoverAudit.genderedVoConflictEntries}`);
  lines.push(`- **Matched Subtitles in stringidvariantlengthsreport:** ${summary.lengthAudit.matchedSubtitles} (conflicts: ${summary.lengthAudit.lengthConflictEntries})`);
  lines.push('');
  lines.push('## 4. OnScreen & Cooked Journal Audit');
  lines.push('');
  lines.push(`- **Total OnScreen Entries:** ${summary.totals.onscreen.total}`);
  lines.push(`- **Matched in cooked_journal.journal:** ${summary.journalAudit.matchedOnscreenEntries}`);
  lines.push(`- **Unkeyed OnScreen Total:** ${summary.journalAudit.totalUnkeyedOnscreenEntries}`);
  lines.push(`  - **Resolved via cooked_journal:** ${summary.journalAudit.matchedUnkeyedOnscreenEntries}`);
  lines.push(`  - **Remaining insufficient_context:** ${summary.journalAudit.unmatchedUnkeyedOnscreenEntries}`);
  lines.push('');
  return lines.join('\n');
}

function deepEqual(a, b, p, diffs) {
  if (a === b) return;
  if (typeof a !== typeof b || a === null || b === null) {
    diffs.push({ path: p, a, b });
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    diffs.push({ path: p, a, b });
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
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || !ka.every((k, i) => k === kb[i])) {
    diffs.push({ path: `${p}.$keys`, a: ka, b: kb });
    return;
  }
  for (const k of ka) {
    const nextPath = `${p}.${k}`;
    if (nextPath === '$.generatedAt') continue;
    deepEqual(a[k], b[k], nextPath, diffs);
  }
}

export function compareContextReportsForReproducibility(reportsDirA, reportsDirB, bundlesDirA, bundlesDirB) {
  const diffs = [];

  const sumA = JSON.parse(fs.readFileSync(path.join(reportsDirA, 'context-summary.json'), 'utf8'));
  const sumB = JSON.parse(fs.readFileSync(path.join(reportsDirB, 'context-summary.json'), 'utf8'));
  deepEqual(sumA, sumB, '$', diffs);

  const mdA = fs
    .readFileSync(path.join(reportsDirA, 'context-report.md'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('- **Generated At:**'));
  const mdB = fs
    .readFileSync(path.join(reportsDirB, 'context-report.md'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('- **Generated At:**'));
  if (mdA.join('\n') !== mdB.join('\n')) {
    diffs.push({ path: 'context-report.md', detail: 'Markdown differs outside Generated At' });
  }

  if (bundlesDirA && bundlesDirB) {
    const filesA = fs.readdirSync(bundlesDirA).filter((f) => f.endsWith('.jsonl')).sort();
    const filesB = fs.readdirSync(bundlesDirB).filter((f) => f.endsWith('.jsonl')).sort();
    if (JSON.stringify(filesA) !== JSON.stringify(filesB)) {
      diffs.push({ path: 'bundles.$files', a: filesA, b: filesB });
    } else {
      for (const f of filesA) {
        const bodyA = fs.readFileSync(path.join(bundlesDirA, f), 'utf8');
        const bodyB = fs.readFileSync(path.join(bundlesDirB, f), 'utf8');
        if (bodyA !== bodyB) {
          diffs.push({ path: `bundles/${f}`, detail: 'JSONL shard content differs' });
        }
      }
    }
  }

  return { passed: diffs.length === 0, diffs };
}
