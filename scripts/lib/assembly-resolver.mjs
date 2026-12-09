import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadPathsConfig, PROJECT_ROOT } from './load-config.mjs';
import { loadContextSourcesConfig, checkContextBaselineFreshness } from './context-baseline.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';
import {
  CorruptedJsonlMidFileError,
  canonicalStringify,
  computeRecordSha256,
  sha256Upper,
} from './translation-storage.mjs';
import { loadGlossaryStore, findMatchingApprovedTerms, isKeepEnglishTermPresent } from './glossary-store.mjs';
import { checkTier1TmIntegrity, createTmStoreIndex, lookupTmMatch } from './tm-store.mjs';
import { evaluateDntHardGuard } from './qa-engine.mjs';

export const VALID_ASSEMBLY_POLICIES = new Set(['qa_and_human', 'human_approved_only']);
export const VALID_ARCHIVE_MODES = new Set(['split', 'combined']);

function normPath(p) {
  return String(p ?? '').replace(/\//g, '\\').toLowerCase();
}

/**
 * Strictly read-only JSONL reader that verifies recordSha256 on every line
 * and fails closed on any corrupted line without mutating disk.
 */
export function readJsonlCheckedReadOnly(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.length) return [];

  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split(/\r?\n/);
  if (endsWithNewline && lines[lines.length - 1] === '') lines.pop();

  const records = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new CorruptedJsonlMidFileError(
        `Corrupted JSONL line in ${filePath} at line ${i + 1} (fail-closed read-only check).`,
        { filePath, lineNumber: i + 1 }
      );
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.recordSha256 !== 'string') {
      throw new CorruptedJsonlMidFileError(
        `Missing recordSha256 in ${filePath} at line ${i + 1} (fail-closed).`,
        { filePath, lineNumber: i + 1 }
      );
    }
    if (parsed.recordSha256.toUpperCase() !== computeRecordSha256(parsed)) {
      throw new CorruptedJsonlMidFileError(
        `Checksum mismatch in ${filePath} at line ${i + 1} (fail-closed).`,
        { filePath, lineNumber: i + 1 }
      );
    }
    records.push(parsed);
  }
  return records;
}

async function* streamJsonlLines(filePath) {
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim().length > 0) yield JSON.parse(line);
  }
}

function resolveTargetArchive(archive, archiveMode) {
  return archiveMode === 'combined' ? 'combined' : archive;
}

function getArchiveFileName(archiveTarget, pipelineCfg) {
  const names = pipelineCfg?.assembly?.archiveNames ?? {};
  if (archiveTarget === 'base') return names.base ?? 'CyberpunkID_Base.archive';
  if (archiveTarget === 'ep1') return names.ep1 ?? 'CyberpunkID_EP1.archive';
  return names.combined ?? 'CyberpunkID_Localization.archive';
}

function checkGlossaryTermsOnCandidate(glossaryStore, sourceText, targetText) {
  const hits = glossaryStore ? findMatchingApprovedTerms(glossaryStore, sourceText) : [];
  const lowerCand = String(targetText ?? '').toLowerCase();
  const errors = [];
  for (const term of hits) {
    if (term.policy === 'keep_english' && !isKeepEnglishTermPresent(term, targetText)) {
      errors.push(`GLOSSARY_DNT_MISSING:${term.source}`);
    }
    for (const forb of term.forbiddenTranslations ?? []) {
      if (forb && lowerCand.includes(forb.toLowerCase())) {
        errors.push(`GLOSSARY_FORBIDDEN_TERM:${forb}`);
      }
    }
  }
  return errors;
}

function validatePatchStatusForPolicy(status, policy) {
  if (status === 'needs_human_review' || status === 'draft' || status === 'rejected') {
    return { eligible: false, reason: `excluded_status_${status}` };
  }
  if (policy === 'human_approved_only') {
    if (status === 'human_approved' || status === 'keep_english') {
      return { eligible: true, reason: null };
    }
    return { eligible: false, reason: `excluded_by_human_only_policy_${status}` };
  }
  if (status === 'human_approved' || status === 'qa_passed' || status === 'keep_english') {
    return { eligible: true, reason: null };
  }
  return { eligible: false, reason: `excluded_unknown_status_${status}` };
}

function patchPriorityRank(status) {
  if (status === 'human_approved') return 3;
  if (status === 'keep_english') return 2;
  if (status === 'qa_passed') return 1;
  return 0;
}

function loadInventoryAndFileMaps({ resolvedRoot, cfg }) {
  const invExtPath = path.join(resolvedRoot, cfg.workDirs.reports, 'inventory-extraction.json');
  if (!fs.existsSync(invExtPath)) {
    throw new Error(`Inventory extraction manifest missing at ${invExtPath}`);
  }
  const invExtraction = JSON.parse(fs.readFileSync(invExtPath, 'utf8'));
  if (invExtraction.status !== 'completed') {
    throw new Error(`Inventory extraction status is "${invExtraction.status}", expected "completed".`);
  }

  const invJsonRoot = path.resolve(resolvedRoot, cfg.workDirs.inventoryJson);
  const pairLookup = new Map();
  const invPairByArchiveAndEntry = new Map();
  for (const [arch, info] of Object.entries(invExtraction.archives ?? {})) {
    for (const p of info.pairedEntries ?? []) {
      const normEntry = normPath(p.archiveEntry);
      invPairByArchiveAndEntry.set(`${arch}::${normEntry}`, p.jsonRelativePath);
      pairLookup.set(`${arch}::${normEntry}`, {
        jsonRelativePath: p.jsonRelativePath,
        absPath: path.join(invJsonRoot, arch, p.jsonRelativePath),
        isNumericHash: Boolean(p.isNumericHash),
      });
    }
  }

  const fileMetaByKey = new Map();
  const fileInvPath = path.join(resolvedRoot, cfg.workDirs.inventoryReports, 'file-inventory.json');
  if (fs.existsSync(fileInvPath)) {
    const fileInv = JSON.parse(fs.readFileSync(fileInvPath, 'utf8'));
    for (const f of fileInv.files ?? []) {
      const resolvedNorm = normPath(f.resolvedPath);
      const key = `${f.archive}::${resolvedNorm}`;
      fileMetaByKey.set(key, f);
      const jsonRel =
        invPairByArchiveAndEntry.get(key) ??
        (f.hashDecimal ? invPairByArchiveAndEntry.get(`${f.archive}::${String(f.hashDecimal).toLowerCase()}`) : null);
      if (jsonRel) {
        pairLookup.set(key, {
          jsonRelativePath: jsonRel,
          absPath: path.join(invJsonRoot, f.archive, jsonRel),
          isNumericHash: f.pathResolutionSource === 'subtitle_map_fnv1a64',
          hashDecimal: f.hashDecimal ?? null,
          rootType: f.rootType ?? null,
          activeInRuntime: Boolean(f.activeInRuntime),
          excludedFromActiveMetrics: Boolean(f.excludedFromActiveMetrics),
        });
      }
    }
  }

  return { invExtraction, pairLookup, fileMetaByKey };
}

function loadTranslationStoresReadOnly({ resolvedRoot, pipelineCfg, tmSchema, patchSchema }) {
  const workDirs = pipelineCfg.workDirs;

  const decisionsPath = path.resolve(resolvedRoot, workDirs.reviewsDir, 'decisions.jsonl');
  const decisions = readJsonlCheckedReadOnly(decisionsPath);
  const latestDecisionBySlot = new Map();
  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i];
    const slotKey = `${d.entryKey}::${d.field ?? 'femaleVariant'}`;
    latestDecisionBySlot.set(slotKey, { ...d, _lineOrder: i });
  }

  const tmPath = path.resolve(resolvedRoot, workDirs.tmDir, 'tm-ledger.jsonl');
  const tmRecords = readJsonlCheckedReadOnly(tmPath);
  for (const r of tmRecords) {
    const val = validateAgainstSchema(tmSchema, r);
    if (!val.passed) throw new Error(`Invalid TM record ${r.tmId}: ${val.errors.join('; ')}`);
  }
  const tmStore = { ledgerPath: tmPath, index: createTmStoreIndex(tmRecords) };

  const patchesDir = path.resolve(resolvedRoot, workDirs.patchesDir);
  const patchesBySlot = new Map();
  const patchFiles = fs.existsSync(patchesDir)
    ? fs.readdirSync(patchesDir).filter((f) => f.endsWith('.jsonl')).sort()
    : [];

  for (const pf of patchFiles) {
    const recs = readJsonlCheckedReadOnly(path.join(patchesDir, pf));
    for (let i = 0; i < recs.length; i++) {
      const p = recs[i];
      const val = validateAgainstSchema(patchSchema, p);
      if (!val.passed) throw new Error(`Invalid patch record ${p.patchId} in ${pf}: ${val.errors.join('; ')}`);
      const ek = p.entryKey ?? `${p.archive}::${p.depotPath}::${p.entryId}::0`;
      const slotKey = `${ek}::${p.field}`;
      if (!patchesBySlot.has(slotKey)) patchesBySlot.set(slotKey, []);
      patchesBySlot.get(slotKey).push({ ...p, _shard: pf, _lineOrder: i });
    }
  }

  return { latestDecisionBySlot, tmStore, tmRecords, patchesBySlot };
}

function selectWinningPatch({
  candidates,
  policy,
  liveSourceText,
  expectedOldSha256,
  textBaselineSha,
  glossaryVersion,
  glossaryStore,
  skipStale,
  allowPriorGlossary = false,
}) {
  const excludedReasons = [];
  const eligible = [];
  let duplicateIdenticalCollapsed = 0;
  let supersededCount = 0;

  for (const p of candidates) {
    if (p.expectedOldSha256 !== expectedOldSha256) {
      if (skipStale) {
        excludedReasons.push('stale_source_hash');
        continue;
      }
      return {
        fatalError: {
          code: 'STALE_SOURCE',
          message: `Patch ${p.patchId} expectedOldSha256 (${p.expectedOldSha256}) != live (${expectedOldSha256}) for ${p.entryKey}.${p.field}`,
        },
      };
    }
    if (p.sourceBaselineSha256 && p.sourceBaselineSha256 !== textBaselineSha) {
      if (skipStale) {
        excludedReasons.push('stale_baseline_hash');
        continue;
      }
      return {
        fatalError: {
          code: 'STALE_SOURCE',
          message: `Patch ${p.patchId} baseline (${p.sourceBaselineSha256}) != active (${textBaselineSha})`,
        },
      };
    }

    const pol = validatePatchStatusForPolicy(p.status, policy);
    if (!pol.eligible) {
      excludedReasons.push(pol.reason);
      continue;
    }

    if (p.status !== 'human_approved' && p.glossaryVersion && p.glossaryVersion !== glossaryVersion) {
      if (!allowPriorGlossary) {
        excludedReasons.push('stale_glossary_version');
        continue;
      }
      const gErrs = checkGlossaryTermsOnCandidate(glossaryStore, liveSourceText, p.newValue);
      if (gErrs.length > 0) {
        excludedReasons.push('stale_glossary_version');
        continue;
      }
    }

    eligible.push(p);
  }

  if (eligible.length === 0) {
    return { winner: null, excludedReasons, duplicateIdenticalCollapsed, supersededCount };
  }

  // Group by entryFingerprint / rank to detect hard conflicts vs superseding
  eligible.sort((a, b) => {
    const rDiff = patchPriorityRank(b.status) - patchPriorityRank(a.status);
    if (rDiff !== 0) return rDiff;
    const gDiff = (b.glossaryVersion === glossaryVersion ? 1 : 0) - (a.glossaryVersion === glossaryVersion ? 1 : 0);
    if (gDiff !== 0) return gDiff;
    const tDiff = String(b.updatedAt).localeCompare(String(a.updatedAt));
    if (tDiff !== 0) return tDiff;
    return b._lineOrder - a._lineOrder;
  });

  const topRank = patchPriorityRank(eligible[0].status);
  const topRankRecs = eligible.filter((p) => patchPriorityRank(p.status) === topRank);
  supersededCount += eligible.length - topRankRecs.length;

  // Hard conflict if two distinct shards or same entryFingerprint/timestamp propose different newValues
  const topShardSet = new Set(topRankRecs.map((p) => p._shard));
  if (topShardSet.size > 1) {
    const vals = new Set(topRankRecs.map((p) => p.newValue));
    if (vals.size > 1) {
      return {
        fatalError: {
          code: 'CONFLICTING_PATCH_VALUES',
          message: `Conflicting patch values across shards (${[...topShardSet].join(', ')}) for ${eligible[0].entryKey}.${eligible[0].field}`,
        },
      };
    }
  }

  const topFp = topRankRecs[0].entryFingerprint ?? null;
  const sameFpRecs = topRankRecs.filter((p) => (p.entryFingerprint ?? null) === topFp);
  const distinctSameFpVals = new Set(sameFpRecs.map((p) => p.newValue));
  if (distinctSameFpVals.size > 1) {
    return {
      fatalError: {
        code: 'CONFLICTING_PATCH_VALUES',
        message: `Conflicting eligible patch values at equal precedence/fingerprint for ${eligible[0].entryKey}.${eligible[0].field}`,
      },
    };
  }

  const winner = topRankRecs[0];
  for (let i = 1; i < topRankRecs.length; i++) {
    if (topRankRecs[i].newValue === winner.newValue) duplicateIdenticalCollapsed++;
    else supersededCount++;
  }

  // Defense-in-depth: Tier 1 + Glossary
  const tier1 = checkTier1TmIntegrity(liveSourceText, winner.newValue);
  if (!tier1.passed) {
    return {
      fatalError: {
        code: 'TIER1_STRUCTURAL_FAILURE',
        message: `Patch ${winner.patchId} failed Tier 1 gate: ${tier1.errors.join('; ')}`,
      },
    };
  }

  if (winner.status !== 'human_approved' && winner.status !== 'keep_english') {
    const gErrs = checkGlossaryTermsOnCandidate(glossaryStore, liveSourceText, winner.newValue);
    if (gErrs.length > 0) {
      return {
        fatalError: {
          code: 'GLOSSARY_COMPLIANCE_FAILURE',
          message: `Patch ${winner.patchId} failed glossary check: ${gErrs.join('; ')}`,
        },
      };
    }
  }

  return { winner, excludedReasons, duplicateIdenticalCollapsed, supersededCount };
}

/**
 * Resolves all active bundles against Human Decisions, TM, Patches, Glossary, and DNT Hard Guard.
 * Strictly read-only: performs ZERO writes to work/ or dist/.
 */
export async function resolveAssemblyPlan({
  projectRoot = PROJECT_ROOT,
  policy = null,
  archiveMode = null,
  buildId = null,
  dryRun = true,
  checkLiveSources = true,
  strictGlossaryDrift = false,
  skipStale = false,
  allowPriorGlossary = false,
  shardFilter = null,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const startedAt = new Date().toISOString();

  const cfg = loadPathsConfig({ requireGameRoot: checkLiveSources, projectRoot: resolvedRoot });
  const contextCfg = loadContextSourcesConfig(cfg, resolvedRoot);
  const pipelineCfg = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'config', 'translation-pipeline.json'), 'utf8')
  );

  const effectivePolicy = policy ?? pipelineCfg?.assembly?.defaultPolicy ?? 'qa_and_human';
  const effectiveArchiveMode = archiveMode ?? pipelineCfg?.assembly?.defaultArchiveMode ?? 'split';
  if (!VALID_ASSEMBLY_POLICIES.has(effectivePolicy)) {
    throw new Error(`Invalid assembly policy "${effectivePolicy}". Allowed: qa_and_human, human_approved_only`);
  }
  if (!VALID_ARCHIVE_MODES.has(effectiveArchiveMode)) {
    throw new Error(`Invalid archive mode "${effectiveArchiveMode}". Allowed: split, combined`);
  }

  const baselineCheck = await checkContextBaselineFreshness({
    cfg,
    contextCfg,
    projectRoot: resolvedRoot,
    checkLiveSources,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Assembly baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  const glossarySchema = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'schemas', 'glossary.schema.json'), 'utf8'));
  const tmSchema = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'schemas', 'tm-record.schema.json'), 'utf8'));
  const patchSchema = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'schemas', 'translation-patch.schema.json'), 'utf8'));
  const manifestSchema = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'schemas', 'assembly-manifest.schema.json'), 'utf8'));

  const glossaryStore = loadGlossaryStore(path.resolve(resolvedRoot, pipelineCfg.glossaryPath), glossarySchema);
  const { pairLookup, fileMetaByKey } = loadInventoryAndFileMaps({ resolvedRoot, cfg });
  const { latestDecisionBySlot, tmStore, tmRecords, patchesBySlot } = loadTranslationStoresReadOnly({
    resolvedRoot,
    pipelineCfg,
    tmSchema,
    patchSchema,
  });

  const textArchivesSha = Object.fromEntries(
    Object.entries(baselineCheck.textBaseline.archives).map(([k, v]) => [k, v.sha256])
  );
  const contextArchivesSha = Object.fromEntries(
    Object.entries(baselineCheck.contextBaseline.archives).map(([k, v]) => [k, v.sha256])
  );
  const textBaselineSha = sha256Upper(Object.values(textArchivesSha).sort().join(':'));

  const bundlesDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextBundles);
  const shardFiles = fs
    .readdirSync(bundlesDir)
    .filter((f) => f.endsWith('.jsonl'))
    .filter((f) => !shardFilter || f === shardFilter || f.includes(shardFilter))
    .sort();

  const fileEntriesCache = new Map();
  const loadDocEntries = (archive, depotPath) => {
    const key = `${archive}::${normPath(depotPath)}`;
    if (!fileEntriesCache.has(key)) {
      if (fileEntriesCache.size > 8) fileEntriesCache.clear();
      const pair = pairLookup.get(key);
      if (!pair || !fs.existsSync(pair.absPath)) return null;
      const doc = JSON.parse(fs.readFileSync(pair.absPath, 'utf8'));
      fileEntriesCache.set(key, {
        rootType: doc?.Data?.RootChunk?.root?.Data?.$type ?? 'UNKNOWN',
        entries: doc?.Data?.RootChunk?.root?.Data?.entries ?? null,
        pair,
      });
    }
    return fileEntriesCache.get(key);
  };

  const activeEntryKeysSeen = new Set();
  const evaluatedDntEntryKeys = new Set();
  const blockedDntEntryKeys = new Set();
  const exceptionDntEntryKeys = new Set();
  const editedEntryKeys = new Set();
  const dntNoOpEntryKeys = new Set();
  const fatalErrors = [];
  const warnings = [];
  const dntBlockedCandidates = [];
  const dntExplicitExceptionsList = [];
  const resolvedEdits = [];
  const excludedByReason = {};
  const addExcluded = (reason) => {
    excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
  };

  const counts = {
    uniqueEntriesTotalActive: 0,
    uniqueEntriesWithEdits: 0,
    slotsTotalNonEmpty: 0,
    slotsResolvedEdits: 0,
    slotsDntEvaluated: 0,
    slotsDntBlocked: 0,
    slotsDntNoOp: 0,
    slotsHumanKeepEnglish: 0,
    slotsUnchangedOrExcluded: 0,
    dntSuppressedHumanOverrides: 0,
    dntSuppressedPatches: 0,
    dntSuppressedTm: 0,
    dntExplicitExceptionsUsedSlots: 0,
    duplicateIdenticalCollapsed: 0,
    supersededCount: 0,
    resolvedBySource: {
      human_override: 0,
      patch_human_approved: 0,
      patch_qa_passed: 0,
      tm_fallback: 0,
    },
  };

  const dntExplicitExceptions = pipelineCfg?.assembly?.dntExplicitExceptions ?? [];

  for (const shardName of shardFiles) {
    for await (const bundle of streamJsonlLines(path.join(bundlesDir, shardName))) {
      activeEntryKeysSeen.add(bundle.entryKey);
      counts.uniqueEntriesTotalActive++;

      const fileKey = `${bundle.archive}::${normPath(bundle.depotPath)}`;
      const fileMeta = fileMetaByKey.get(fileKey);
      if (fileMeta && (!fileMeta.activeInRuntime || fileMeta.excludedFromActiveMetrics)) {
        fatalErrors.push({
          code: 'NON_PATCHABLE_TARGET',
          message: `Bundle ${bundle.entryKey} points to inactive/non-patchable file ${bundle.depotPath}`,
        });
        continue;
      }

      const loaded = loadDocEntries(bundle.archive, bundle.depotPath);
      if (!loaded || !Array.isArray(loaded.entries)) {
        fatalErrors.push({
          code: 'MISSING_ENTRY',
          message: `Cannot load source entries for ${bundle.entryKey} (${bundle.depotPath})`,
        });
        continue;
      }
      if (
        loaded.rootType !== 'localizationPersistenceOnScreenEntries' &&
        loaded.rootType !== 'localizationPersistenceSubtitleEntries'
      ) {
        fatalErrors.push({
          code: 'NON_PATCHABLE_TARGET',
          message: `Unsupported rootType "${loaded.rootType}" for ${bundle.depotPath}`,
        });
        continue;
      }

      const idx = Number(bundle.entryKey.split('::').pop());
      const srcEntry = loaded.entries[idx];
      if (!Number.isInteger(idx) || idx < 0 || !srcEntry) {
        fatalErrors.push({
          code: 'MISSING_ENTRY',
          message: `Entry index ${idx} out of bounds for ${bundle.entryKey}`,
        });
        continue;
      }

      const actualId =
        loaded.rootType === 'localizationPersistenceOnScreenEntries'
          ? String(srcEntry.primaryKey ?? '')
          : String(srcEntry.stringId ?? '');
      if (actualId !== String(bundle.entryId)) {
        fatalErrors.push({
          code: 'ENTRY_ID_MISMATCH',
          message: `Entry ID mismatch for ${bundle.entryKey}: source=${actualId}, bundle=${bundle.entryId}`,
        });
        continue;
      }

      let entryHasEdit = false;

      for (const field of ['femaleVariant', 'maleVariant']) {
        const rawVal = srcEntry[field];
        if (typeof rawVal !== 'string') {
          fatalErrors.push({
            code: 'UNRECONSTRUCTABLE_FIELD',
            message: `Non-string field ${field} on ${bundle.entryKey}`,
          });
          continue;
        }
        if (rawVal.length === 0) continue;

        counts.slotsTotalNonEmpty++;
        const expectedOldSha256 = sha256Upper(rawVal);
        const slotKey = `${bundle.entryKey}::${field}`;

        const decision = latestDecisionBySlot.get(slotKey) ?? null;
        const tmEntryRecs = (tmStore.index.byEntryKeyField.get(slotKey) ?? []).filter(
          (r) => r.origin === 'human_override' && r.humanApproved
        );
        const patchCandidates = patchesBySlot.get(slotKey) ?? [];

        // Rank 0: DNT Hard Guard BEFORE any candidate resolution
        const dnt = evaluateDntHardGuard({
          entry: bundle,
          sourceText: rawVal,
          glossaryStore,
          dntExplicitExceptions,
        });

        if (dnt.isDnt) {
          evaluatedDntEntryKeys.add(bundle.entryKey);
          counts.slotsDntEvaluated++;
        }

        if (dnt.isDnt && dnt.exceptionUsed) {
          exceptionDntEntryKeys.add(bundle.entryKey);
          counts.dntExplicitExceptionsUsedSlots++;
          dntExplicitExceptionsList.push({
            entryKey: bundle.entryKey,
            field,
            secondaryKey: bundle.secondaryKey ?? null,
            approvedBy: dnt.exceptionUsed.approvedBy,
            reason: dnt.exceptionUsed.reason,
          });
        }

        if (dnt.blocked) {
          dntNoOpEntryKeys.add(bundle.entryKey);
          counts.slotsDntNoOp++;
          const suppressedHoIds = [];
          if (decision && decision.action !== 'keep_english' && decision.action !== 'rejected') {
            suppressedHoIds.push(decision.reviewId);
          }
          for (const ho of tmEntryRecs) suppressedHoIds.push(ho.tmId);

          const suppressedPatchIds = patchCandidates
            .filter((p) => p.status !== 'keep_english')
            .map((p) => p.patchId);

          const tmProbe = lookupTmMatch(tmStore, {
            entryKey: bundle.entryKey,
            field,
            sourceText: rawVal,
            category: bundle.category,
            kind: bundle.kind,
            contextBundle: bundle,
            expectedBaselineSha256: textBaselineSha,
            glossaryVersion: glossaryStore.glossaryVersion,
          });
          const suppressedTmIds =
            tmProbe.hit && !suppressedHoIds.includes(tmProbe.record.tmId) ? [tmProbe.record.tmId] : [];

          counts.dntSuppressedHumanOverrides += suppressedHoIds.length;
          counts.dntSuppressedPatches += suppressedPatchIds.length;
          counts.dntSuppressedTm += suppressedTmIds.length;

          if (suppressedHoIds.length > 0 || suppressedPatchIds.length > 0 || suppressedTmIds.length > 0) {
            blockedDntEntryKeys.add(bundle.entryKey);
            counts.slotsDntBlocked++;
            dntBlockedCandidates.push({
              entryKey: bundle.entryKey,
              field,
              secondaryKey: bundle.secondaryKey ?? null,
              reason: dnt.reason,
              suppressedHumanOverrideIds: suppressedHoIds,
              suppressedPatchIds,
              suppressedTmIds,
            });
          }
          continue;
        }

        // Rank 1: Human Decision & human_override TM
        if (decision) {
          if (decision.action === 'rejected') {
            counts.slotsUnchangedOrExcluded++;
            addExcluded('human_rejected');
            continue;
          }
          if (decision.action === 'keep_english') {
            counts.slotsHumanKeepEnglish++;
            continue;
          }
          const latestHo = tmEntryRecs[tmEntryRecs.length - 1] ?? null;
          if (latestHo) {
            if (latestHo.exactSourceSha256 !== expectedOldSha256) {
              if (skipStale) {
                counts.slotsUnchangedOrExcluded++;
                addExcluded('stale_human_override');
                continue;
              }
              fatalErrors.push({
                code: 'STALE_SOURCE',
                message: `Human override ${latestHo.tmId} exactSourceSha256 mismatch on ${slotKey}`,
              });
              continue;
            }
            if (latestHo.sourceBaselineSha256 && latestHo.sourceBaselineSha256 !== textBaselineSha) {
              if (skipStale) {
                counts.slotsUnchangedOrExcluded++;
                addExcluded('stale_human_override_baseline');
                continue;
              }
              fatalErrors.push({
                code: 'STALE_SOURCE',
                message: `Human override ${latestHo.tmId} baseline mismatch on ${slotKey}`,
              });
              continue;
            }
          }
          const targetText = decision.finalTranslation ?? latestHo?.targetText ?? null;
          if (typeof targetText !== 'string') {
            fatalErrors.push({
              code: 'UNRECONSTRUCTABLE_FIELD',
              message: `Human decision ${decision.reviewId} has no finalTranslation on ${slotKey}`,
            });
            continue;
          }
          const tier1 = checkTier1TmIntegrity(rawVal, targetText);
          if (!tier1.passed) {
            fatalErrors.push({
              code: 'TIER1_STRUCTURAL_FAILURE',
              message: `Human decision ${decision.reviewId} failed Tier 1: ${tier1.errors.join('; ')}`,
            });
            continue;
          }
          if (latestHo?.glossaryVersion && latestHo.glossaryVersion !== glossaryStore.glossaryVersion) {
            const msg = `Human override ${latestHo.tmId} glossaryVersion (${latestHo.glossaryVersion}) != active (${glossaryStore.glossaryVersion})`;
            if (strictGlossaryDrift) {
              fatalErrors.push({ code: 'HUMAN_OVERRIDE_GLOSSARY_DRIFT', message: msg });
              continue;
            }
            warnings.push({ code: 'HUMAN_OVERRIDE_GLOSSARY_DRIFT', entryKey: bundle.entryKey, field, message: msg });
          }

          if (targetText !== rawVal) {
            entryHasEdit = true;
            counts.slotsResolvedEdits++;
            counts.resolvedBySource.human_override++;
            resolvedEdits.push({
              archive: bundle.archive,
              archiveTarget: resolveTargetArchive(bundle.archive, effectiveArchiveMode),
              depotPath: bundle.depotPath,
              jsonRelativePath: loaded.pair.jsonRelativePath,
              isNumericHash: loaded.pair.isNumericHash,
              hashDecimal: loaded.pair.hashDecimal ?? null,
              rootType: loaded.rootType,
              entryKey: bundle.entryKey,
              entryIndex: idx,
              entryId: bundle.entryId,
              field,
              expectedOldSha256,
              sourceText: rawVal,
              newValue: targetText,
              sourceKind: 'human_override',
              provenanceId: latestHo?.tmId ?? decision.reviewId,
            });
          } else {
            counts.slotsHumanKeepEnglish++;
          }
          continue;
        }

        // Direct human_override in TM without decisions.jsonl entry
        if (tmEntryRecs.length > 0) {
          const latestHo = tmEntryRecs[tmEntryRecs.length - 1];
          // Check conflicting equal-timestamp human overrides
          const sameTsHo = tmEntryRecs.filter((r) => r.updatedAt === latestHo.updatedAt);
          if (new Set(sameTsHo.map((r) => r.targetText)).size > 1) {
            fatalErrors.push({
              code: 'CONFLICTING_HUMAN_OVERRIDE',
              message: `Conflicting human_override TM entries at identical timestamp on ${slotKey}`,
            });
            continue;
          }
          if (latestHo.exactSourceSha256 !== expectedOldSha256) {
            if (skipStale) {
              counts.slotsUnchangedOrExcluded++;
              addExcluded('stale_human_override');
              continue;
            }
            fatalErrors.push({
              code: 'STALE_SOURCE',
              message: `Human override ${latestHo.tmId} exactSourceSha256 mismatch on ${slotKey}`,
            });
            continue;
          }
          if (latestHo.sourceBaselineSha256 && latestHo.sourceBaselineSha256 !== textBaselineSha) {
            if (skipStale) {
              counts.slotsUnchangedOrExcluded++;
              addExcluded('stale_human_override_baseline');
              continue;
            }
            fatalErrors.push({
              code: 'STALE_SOURCE',
              message: `Human override ${latestHo.tmId} baseline mismatch on ${slotKey}`,
            });
            continue;
          }
          const tier1 = checkTier1TmIntegrity(rawVal, latestHo.targetText);
          if (!tier1.passed) {
            fatalErrors.push({
              code: 'TIER1_STRUCTURAL_FAILURE',
              message: `Human override ${latestHo.tmId} failed Tier 1: ${tier1.errors.join('; ')}`,
            });
            continue;
          }
          if (latestHo.glossaryVersion && latestHo.glossaryVersion !== glossaryStore.glossaryVersion) {
            const msg = `Human override ${latestHo.tmId} glossaryVersion (${latestHo.glossaryVersion}) != active (${glossaryStore.glossaryVersion})`;
            if (strictGlossaryDrift) {
              fatalErrors.push({ code: 'HUMAN_OVERRIDE_GLOSSARY_DRIFT', message: msg });
              continue;
            }
            warnings.push({ code: 'HUMAN_OVERRIDE_GLOSSARY_DRIFT', entryKey: bundle.entryKey, field, message: msg });
          }

          if (latestHo.targetText !== rawVal) {
            entryHasEdit = true;
            counts.slotsResolvedEdits++;
            counts.resolvedBySource.human_override++;
            resolvedEdits.push({
              archive: bundle.archive,
              archiveTarget: resolveTargetArchive(bundle.archive, effectiveArchiveMode),
              depotPath: bundle.depotPath,
              jsonRelativePath: loaded.pair.jsonRelativePath,
              isNumericHash: loaded.pair.isNumericHash,
              hashDecimal: loaded.pair.hashDecimal ?? null,
              rootType: loaded.rootType,
              entryKey: bundle.entryKey,
              entryIndex: idx,
              entryId: bundle.entryId,
              field,
              expectedOldSha256,
              sourceText: rawVal,
              newValue: latestHo.targetText,
              sourceKind: 'human_override',
              provenanceId: latestHo.tmId,
            });
          } else {
            counts.slotsHumanKeepEnglish++;
          }
          continue;
        }

        // Rank 2: TranslationPatchRecord
        if (patchCandidates.length > 0) {
          const patchRes = selectWinningPatch({
            candidates: patchCandidates,
            policy: effectivePolicy,
            liveSourceText: rawVal,
            expectedOldSha256,
            textBaselineSha,
            glossaryVersion: glossaryStore.glossaryVersion,
            glossaryStore,
            skipStale,
            allowPriorGlossary,
          });
          if (patchRes.fatalError) {
            fatalErrors.push(patchRes.fatalError);
            continue;
          }
          counts.duplicateIdenticalCollapsed += patchRes.duplicateIdenticalCollapsed;
          counts.supersededCount += patchRes.supersededCount;
          for (const er of patchRes.excludedReasons) addExcluded(er);

          if (patchRes.winner) {
            const w = patchRes.winner;
            if (w.status === 'keep_english' || w.newValue === rawVal) {
              if (w.status === 'keep_english') counts.slotsHumanKeepEnglish++;
              else counts.slotsUnchangedOrExcluded++;
              continue;
            }
            entryHasEdit = true;
            counts.slotsResolvedEdits++;
            const srcKey = w.status === 'human_approved' ? 'patch_human_approved' : 'patch_qa_passed';
            counts.resolvedBySource[srcKey]++;
            resolvedEdits.push({
              archive: bundle.archive,
              archiveTarget: resolveTargetArchive(bundle.archive, effectiveArchiveMode),
              depotPath: bundle.depotPath,
              jsonRelativePath: loaded.pair.jsonRelativePath,
              isNumericHash: loaded.pair.isNumericHash,
              hashDecimal: loaded.pair.hashDecimal ?? null,
              rootType: loaded.rootType,
              entryKey: bundle.entryKey,
              entryIndex: idx,
              entryId: bundle.entryId,
              field,
              expectedOldSha256,
              sourceText: rawVal,
              newValue: w.newValue,
              sourceKind: srcKey,
              provenanceId: w.patchId,
            });
            continue;
          }
        }

        // Rank 3: TM Auto-Reuse Fallback (ONLY in qa_and_human policy)
        if (effectivePolicy === 'qa_and_human') {
          const tmMatch = lookupTmMatch(tmStore, {
            entryKey: bundle.entryKey,
            field,
            sourceText: rawVal,
            category: bundle.category,
            kind: bundle.kind,
            contextBundle: bundle,
            expectedBaselineSha256: textBaselineSha,
            glossaryVersion: glossaryStore.glossaryVersion,
          });
          if (tmMatch.hit) {
            const gErrs = checkGlossaryTermsOnCandidate(glossaryStore, rawVal, tmMatch.record.targetText);
            if (gErrs.length > 0) {
              fatalErrors.push({
                code: 'GLOSSARY_COMPLIANCE_FAILURE',
                message: `TM fallback ${tmMatch.record.tmId} failed glossary check: ${gErrs.join('; ')}`,
              });
              continue;
            }
            if (tmMatch.record.targetText !== rawVal) {
              entryHasEdit = true;
              counts.slotsResolvedEdits++;
              counts.resolvedBySource.tm_fallback++;
              resolvedEdits.push({
                archive: bundle.archive,
                archiveTarget: resolveTargetArchive(bundle.archive, effectiveArchiveMode),
                depotPath: bundle.depotPath,
                jsonRelativePath: loaded.pair.jsonRelativePath,
                isNumericHash: loaded.pair.isNumericHash,
                hashDecimal: loaded.pair.hashDecimal ?? null,
                rootType: loaded.rootType,
                entryKey: bundle.entryKey,
                entryIndex: idx,
                entryId: bundle.entryId,
                field,
                expectedOldSha256,
                sourceText: rawVal,
                newValue: tmMatch.record.targetText,
                sourceKind: 'tm_fallback',
                provenanceId: tmMatch.record.tmId,
              });
              continue;
            }
          }
        }

        counts.slotsUnchangedOrExcluded++;
        addExcluded('untranslated_or_ineligible');
      }

      if (entryHasEdit) {
        editedEntryKeys.add(bundle.entryKey);
        counts.uniqueEntriesWithEdits = editedEntryKeys.size;
      }
    }
  }

  // Audit orphan patches / TM human overrides targeting unknown or inactive entries (fail-closed)
  for (const [slotKey, list] of patchesBySlot) {
    const p = list[0];
    const ek = p.entryKey ?? `${p.archive}::${p.depotPath}::${p.entryId}::0`;
    if (!activeEntryKeysSeen.has(ek)) {
      const fMeta = fileMetaByKey.get(`${p.archive}::${normPath(p.depotPath)}`);
      if (fMeta && (!fMeta.activeInRuntime || fMeta.excludedFromActiveMetrics)) {
        fatalErrors.push({
          code: 'NON_PATCHABLE_TARGET',
          message: `Patch ${p.patchId} targets inactive/non-patchable file ${p.depotPath}`,
        });
      } else if (!shardFilter) {
        fatalErrors.push({
          code: 'MISSING_ENTRY',
          message: `Patch ${p.patchId} targets unknown active entryKey ${ek}`,
        });
      }
    }
    if (p.field !== 'femaleVariant' && p.field !== 'maleVariant') {
      fatalErrors.push({
        code: 'UNRECONSTRUCTABLE_FIELD',
        message: `Patch ${p.patchId} targets invalid field "${p.field}" on ${slotKey}`,
      });
    }
  }
  for (const r of tmRecords) {
    if (r.origin === 'human_override' && r.humanApproved && !shardFilter && !activeEntryKeysSeen.has(r.entryKey)) {
      fatalErrors.push({
        code: 'MISSING_ENTRY',
        message: `TM human_override ${r.tmId} targets unknown active entryKey ${r.entryKey}`,
      });
    }
  }

  if (fatalErrors.length > 0) {
    const summaryErr = fatalErrors.slice(0, 10).map((e) => `[${e.code}] ${e.message}`).join('\n  ');
    const err = new Error(`Assembly resolution failed with ${fatalErrors.length} fatal error(s):\n  ${summaryErr}`);
    err.fatalErrors = fatalErrors;
    throw err;
  }

  // Sort edits & group deterministically by (archive, depotPath)
  resolvedEdits.sort(
    (a, b) =>
      a.archive.localeCompare(b.archive) ||
      a.depotPath.localeCompare(b.depotPath) ||
      a.entryIndex - b.entryIndex ||
      a.field.localeCompare(b.field)
  );

  const filePlansMap = new Map();
  for (const ed of resolvedEdits) {
    const fKey = `${ed.archive}::${ed.depotPath}`;
    if (!filePlansMap.has(fKey)) {
      filePlansMap.set(fKey, {
        archive: ed.archive,
        archiveTarget: ed.archiveTarget,
        depotPath: ed.depotPath,
        jsonRelativePath: ed.jsonRelativePath,
        isNumericHash: ed.isNumericHash,
        hashDecimal: ed.hashDecimal,
        rootType: ed.rootType,
        edits: [],
      });
    }
    filePlansMap.get(fKey).edits.push(ed);
  }
  const filePlans = [...filePlansMap.values()];

  const distDirRel = cfg.distDir ?? 'dist';
  const targetBuckets = new Map();
  for (const fp of filePlans) {
    if (!targetBuckets.has(fp.archiveTarget)) {
      targetBuckets.set(fp.archiveTarget, { fileCount: 0, editCount: 0 });
    }
    const b = targetBuckets.get(fp.archiveTarget);
    b.fileCount++;
    b.editCount += fp.edits.length;
  }

  const expectedTargets = effectiveArchiveMode === 'combined' ? ['combined'] : ['base', 'ep1'];
  const archiveOutputs = expectedTargets.map((t) => {
    const fileName = getArchiveFileName(t, pipelineCfg);
    const stats = targetBuckets.get(t) ?? { fileCount: 0, editCount: 0 };
    return {
      archiveTarget: t,
      archiveFileName: fileName,
      fileCount: stats.fileCount,
      editCount: stats.editCount,
      plannedPath: `${distDirRel}/${fileName}`,
      sha256: null,
      sizeBytes: null,
    };
  });

  const assemblyInputSha256 = sha256Upper(
    canonicalStringify({
      policy: effectivePolicy,
      archiveMode: effectiveArchiveMode,
      textBaselineSha,
      glossaryVersion: glossaryStore.glossaryVersion,
      patchIds: [...patchesBySlot.values()].flat().map((p) => p.patchId).sort(),
      decisionIds: [...latestDecisionBySlot.values()].map((d) => `${d.reviewId}:${d.action}`).sort(),
    })
  );
  const resolvedEditsSha256 = sha256Upper(
    canonicalStringify(
      resolvedEdits.map((e) => ({
        entryKey: e.entryKey,
        field: e.field,
        expectedOldSha256: e.expectedOldSha256,
        newValueSha256: sha256Upper(e.newValue),
      }))
    )
  );

  const evaluatedDntKeysSorted = [...evaluatedDntEntryKeys].sort();
  const dntDigest = sha256Upper(canonicalStringify(evaluatedDntKeysSorted));
  const totalSuppressedCandidates =
    counts.dntSuppressedHumanOverrides + counts.dntSuppressedPatches + counts.dntSuppressedTm;
  const dntAudit = {
    evaluated: true,
    policyMode: 'hard_guard_before_candidates',
    evaluatedEntryKeysDigestSha256: dntDigest,
    summaryNote: `DNT hard guard evaluated ${evaluatedDntEntryKeys.size} unique entries (${counts.slotsDntEvaluated} slots); blocked ${totalSuppressedCandidates} candidate(s) across ${blockedDntEntryKeys.size} entries (${counts.slotsDntBlocked} slots); explicit exceptions used on ${exceptionDntEntryKeys.size} entries (${counts.dntExplicitExceptionsUsedSlots} slots).`,
    blockedCandidates: dntBlockedCandidates,
    explicitExceptionsUsed: dntExplicitExceptionsList,
  };

  const editedOrDntNoOpEntryKeys = new Set([...editedEntryKeys, ...dntNoOpEntryKeys]);
  const effectiveBuildId = buildId ?? `asm_${resolvedEditsSha256.slice(0, 8).toLowerCase()}`;
  const manifestPreview = {
    schemaVersion: '4c.1.0',
    buildId: effectiveBuildId,
    mode: dryRun ? 'dry_run' : 'build',
    policy: effectivePolicy,
    archiveMode: effectiveArchiveMode,
    status: 'planned',
    startedAt,
    completedAt: new Date().toISOString(),
    sourceBaselineSha256: {
      textBaselineSha256: textBaselineSha,
      textArchives: textArchivesSha,
      contextArchives: contextArchivesSha,
    },
    glossaryVersion: glossaryStore.glossaryVersion,
    assemblyInputSha256,
    resolvedEditsSha256,
    counts: {
      uniqueEntries: {
        totalActive: counts.uniqueEntriesTotalActive,
        withEdits: counts.uniqueEntriesWithEdits,
        dntEvaluated: evaluatedDntEntryKeys.size,
        dntBlocked: blockedDntEntryKeys.size,
        unchangedOrExcluded: Math.max(
          0,
          counts.uniqueEntriesTotalActive - editedOrDntNoOpEntryKeys.size
        ),
      },
      fieldSlots: {
        totalNonEmpty: counts.slotsTotalNonEmpty,
        resolvedEdits: counts.slotsResolvedEdits,
        dntNoOp: counts.slotsDntNoOp,
        humanKeepEnglish: counts.slotsHumanKeepEnglish,
        unchangedOrExcluded: counts.slotsUnchangedOrExcluded,
      },
      dntDecisions: {
        evaluatedEntries: evaluatedDntEntryKeys.size,
        evaluatedSlots: counts.slotsDntEvaluated,
        blockedEntries: blockedDntEntryKeys.size,
        blockedSlots: counts.slotsDntBlocked,
        explicitExceptionsUsedEntries: exceptionDntEntryKeys.size,
        explicitExceptionsUsedSlots: counts.dntExplicitExceptionsUsedSlots,
        suppressedHumanOverrides: counts.dntSuppressedHumanOverrides,
        suppressedPatches: counts.dntSuppressedPatches,
        suppressedTm: counts.dntSuppressedTm,
      },
      resolvedBySource: counts.resolvedBySource,
      excludedByReason,
      conflictCount: 0,
      warningCount: warnings.length,
      changedFilesCount: filePlans.length,
    },
    dntAudit,
    archiveOutputs,
    roundTripVerification: null,
    fileBreakdown: filePlans.map((fp) => ({
      archive: fp.archive,
      archiveTarget: fp.archiveTarget,
      depotPath: fp.depotPath,
      rootType: fp.rootType,
      isNumericHash: fp.isNumericHash,
      editCount: fp.edits.length,
    })),
  };

  const mVal = validateAgainstSchema(manifestSchema, manifestPreview);
  if (!mVal.passed) {
    throw new Error(`Assembly manifest schema validation failed: ${mVal.errors.join('; ')}`);
  }

  return {
    cfg,
    contextCfg,
    pipelineCfg,
    glossaryStore,
    textBaselineSha,
    pairLookup,
    resolvedEdits,
    filePlans,
    dntAudit,
    warnings,
    manifestPreview,
  };
}
