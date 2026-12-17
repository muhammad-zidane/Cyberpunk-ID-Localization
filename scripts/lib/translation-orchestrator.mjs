import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadPathsConfig, PROJECT_ROOT } from './load-config.mjs';
import { loadContextSourcesConfig, checkContextBaselineFreshness } from './context-baseline.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';
import {
  canonicalStringify,
  sha256Upper,
  appendJsonlChecked,
  loadIncrementalJsonl,
  acquireRunLock,
  releaseRunLock,
  appendAuditEvent,
} from './translation-storage.mjs';
import { loadGlossaryStore } from './glossary-store.mjs';
import { loadTmStore, recordTmEntry } from './tm-store.mjs';
import { invokeAdapterWithRetry } from './ai-adapter.mjs';
import { MockAiAdapter } from './mock-ai-adapter.mjs';
import { HttpAiAdapter } from './http-ai-adapter.mjs';
import { UsageQuotaGuard, QuotaExhaustedError } from './quota-guard.mjs';
import { isWemDebugTagP1Review, runPreAiCheck, runPostAiQa } from './qa-engine.mjs';
import { shouldSampleForP3, loadReviewQueue, enqueueReviewItem, buildRejectionIndex } from './review-queue.mjs';
import { assignProductionWave, compileWorkPackageRequest, VALID_WAVES } from './prompt-compiler.mjs';

export function computeEntryFingerprint({
  entryKey,
  expectedOldSha256,
  contextBundleSha256,
  glossaryVersion,
  promptVersion,
  stylePolicyHash,
  providerId,
  modelId,
  modelVersion,
  adapterVersion,
  qaPolicyVersion,
  schemaVersion,
}) {
  return sha256Upper(
    canonicalStringify({
      entryKey,
      expectedOldSha256,
      contextBundleSha256,
      glossaryVersion,
      promptVersion,
      stylePolicyHash,
      providerId,
      modelId,
      modelVersion,
      adapterVersion,
      qaPolicyVersion,
      schemaVersion,
    })
  );
}

export function computePackageFingerprint({
  packageId,
  groupingAlgorithmVersion,
  batchLimitsApplied,
  overlapContextSha256,
  orderedEntryFingerprints,
}) {
  return sha256Upper(
    canonicalStringify({
      packageId,
      groupingAlgorithmVersion,
      batchLimitsApplied,
      overlapContextSha256,
      orderedEntryFingerprints,
    })
  );
}

export function selectBatchPolicy(bundle, pipelineCfg, effectiveCategory = null, maxEntriesOverride = null) {
  const limits = pipelineCfg.batchLimits;
  const conf = bundle.contextConfidence;
  const cat = effectiveCategory ?? bundle.category;
  let policy;
  if (conf === 'ambiguous' || conf === 'insufficient_context' || conf === 'inferred_vo_only') {
    policy = { bucket: 'low_context_or_ambiguous', ...limits.low_context_or_ambiguous };
  } else if (bundle.kind === 'subtitle') {
    if (cat === 'dialogue_voiceset') {
      policy = { bucket: 'dialogue_voiceset', ...limits.dialogue_voiceset };
    } else {
      policy = { bucket: 'dialogue_conversational', ...limits.dialogue_conversational };
    }
  } else if (cat === 'ui_credits') {
    policy = { bucket: 'onscreen_credits', ...limits.onscreen_credits };
  } else if (cat === 'items_equipment') {
    policy = { bucket: 'onscreen_items_equipment', ...limits.onscreen_items_equipment };
  } else if (conf === 'direct_verified_journal' || cat === 'story_quest_lore') {
    policy = { bucket: 'onscreen_journal_lore', ...limits.onscreen_journal_lore };
  } else {
    policy = { bucket: 'onscreen_ui_systems', ...limits.onscreen_ui_systems };
  }

  if (maxEntriesOverride !== null && maxEntriesOverride !== undefined) {
    if (maxEntriesOverride > policy.maxEntries) {
      throw new Error(
        `--max-entries (${maxEntriesOverride}) exceeds configured batchLimits.${policy.bucket}.maxEntries (${policy.maxEntries}). Loosening configured limits is prohibited.`
      );
    }
    return { ...policy, maxEntries: maxEntriesOverride };
  }
  return policy;
}

export function deriveGroupingKey(bundle, bucket, effectiveCategory = null) {
  if (bundle.kind === 'subtitle') {
    return `${bundle.archive}::${bundle.sceneContext?.selectedScenePath ?? bundle.depotPath}`;
  }
  if (bucket === 'onscreen_journal_lore' && bundle.journalContext?.references?.length) {
    const r = bundle.journalContext.references[0];
    return `${bundle.archive}::journal::${r.journalCategory}`;
  }
  const cat = effectiveCategory ?? bundle.category;
  const sk = bundle.secondaryKey || '(empty)';
  const p1 = sk.split('-')[0] || '(empty)';
  return `${bundle.archive}::onscreen::${cat}::${p1}`;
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

export async function runTranslationPipeline({
  projectRoot = PROJECT_ROOT,
  dryRun = false,
  provider = 'mock',
  modelId = null,
  maxTokens = null,
  maxRequests = null,
  adapter = null,
  quotaGuard = null,
  shardFilter = null,
  waveFilter = null,
  categoryFilter = null,
  preset = null,
  pathIncludes = null,
  pathExcludes = null,
  secondaryKeyPrefixes = null,
  maxPackages = null,
  maxEntriesOverride = null,
  resume = true,
  skipAlreadyPatched = false,
  maxZeroYieldPackages = null,
  checkLiveSources = true,
  simulateCrashAfterPackages = null,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const startMs = Date.now();

  const cfg = loadPathsConfig({ requireGameRoot: checkLiveSources, projectRoot: resolvedRoot });
  const contextCfg = loadContextSourcesConfig(cfg, resolvedRoot);

  // 1. Fail-closed baseline freshness gate
  const baselineCheck = await checkContextBaselineFreshness({
    cfg,
    contextCfg,
    projectRoot: resolvedRoot,
    checkLiveSources,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Pipeline baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  const pipelineCfg = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'config', 'translation-pipeline.json'), 'utf8')
  );

  let presetCfg = null;
  if (preset !== null && preset !== undefined) {
    const presets = pipelineCfg.playablePresets ?? {};
    presetCfg = presets[preset] ?? null;
    if (!presetCfg) {
      const valid = Object.keys(presets);
      throw new Error(
        `Unknown --preset "${preset}". Allowed: ${valid.length > 0 ? valid.join(', ') : '(none configured)'}`
      );
    }
  }
  const effShardFilter = shardFilter ?? presetCfg?.shardFilter ?? null;
  const effWaveFilter = waveFilter ?? presetCfg?.waveFilter ?? null;
  const effCategoryFilter = categoryFilter ?? presetCfg?.categoryFilter ?? null;
  const effPathIncludes = (pathIncludes ?? presetCfg?.pathIncludes ?? null)?.map((s) =>
    String(s).replace(/\//g, '\\').toLowerCase()
  ) ?? null;
  const effPathExcludes = (pathExcludes ?? presetCfg?.pathExcludes ?? null)?.map((s) =>
    String(s).replace(/\//g, '\\').toLowerCase()
  ) ?? null;
  const effSecondaryKeyPrefixes = secondaryKeyPrefixes ?? presetCfg?.secondaryKeyPrefixes ?? null;
  if (maxEntriesOverride !== null && maxEntriesOverride !== undefined) {
    if (
      typeof maxEntriesOverride !== 'number' ||
      !Number.isSafeInteger(maxEntriesOverride) ||
      maxEntriesOverride <= 0
    ) {
      throw new Error(
        `Invalid --max-entries value (${maxEntriesOverride}): must be a positive integer.`
      );
    }
    const maxConfigured = Math.max(
      ...Object.values(pipelineCfg.batchLimits ?? {})
        .map((b) => b?.maxEntries)
        .filter((n) => typeof n === 'number' && Number.isFinite(n))
    );
    if (maxEntriesOverride > maxConfigured) {
      throw new Error(
        `--max-entries (${maxEntriesOverride}) exceeds configured batchLimits maxEntries (${maxConfigured}). Loosening configured limits is prohibited.`
      );
    }
  }
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'glossary.schema.json'), 'utf8')
  );
  const tmSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'tm-record.schema.json'), 'utf8')
  );
  const patchSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'translation-patch.schema.json'), 'utf8')
  );
  const reviewSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'review-queue-item.schema.json'), 'utf8')
  );
  const pkgSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'work-package.schema.json'), 'utf8')
  );
  const aiSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'ai-envelope.schema.json'), 'utf8')
  );

  const glossaryStore = loadGlossaryStore(
    path.resolve(resolvedRoot, pipelineCfg.glossaryPath),
    glossarySchema
  );
  const stylePolicyHash = sha256Upper(canonicalStringify(glossaryStore.stylePolicies));

  const supportedProviders = new Set([
  'mock',
  'qwen',
  'deepseek',
  'gemini',
  'openai_compatible',
  'tokenportal',
]);
  if (!supportedProviders.has(provider) && !dryRun) {
    throw new Error(
      `Unsupported provider "${provider}". Allowed: mock, qwen, deepseek, gemini, openai_compatible`
    );
  }

  let activeQuotaGuard = quotaGuard;
  let activeAdapter = adapter;
  if (!dryRun && provider !== 'mock') {
    const provCfg = pipelineCfg.providers?.registry?.[provider];
    if (!provCfg) {
      throw new Error(`Provider "${provider}" is not configured in config/translation-pipeline.json`);
    }
    if (provCfg.enabled !== true) {
      throw new Error(
        `Provider "${provider}" is disabled by configuration (no automatic fallback; explicit approval required).`
      );
    }

    const selectedModel = modelId ?? provCfg.defaultModel;
    if (Array.isArray(provCfg.allowedModels) && !provCfg.allowedModels.includes(selectedModel)) {
      throw new Error(
        `Model "${selectedModel}" is not in allowedModels for provider "${provider}" (${provCfg.allowedModels.join(', ')}).`
      );
    }

    const baseQuota = provCfg.freeTierQuota ?? {};
    let effMaxTokens = baseQuota.maxTotalTokens ?? null;
    if (maxTokens !== null) {
      if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
        throw new QuotaExhaustedError(`Invalid --max-tokens override (${maxTokens}). Failing closed.`, {
          providerId: provider,
          modelId: selectedModel,
        });
      }
      effMaxTokens =
        typeof effMaxTokens === 'number' && Number.isFinite(effMaxTokens) && effMaxTokens > 0
          ? Math.min(effMaxTokens, maxTokens)
          : maxTokens;
    }

    let effMaxRequests = baseQuota.maxRequests ?? null;
    if (maxRequests !== null) {
      if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
        throw new QuotaExhaustedError(`Invalid --max-requests override (${maxRequests}). Failing closed.`, {
          providerId: provider,
          modelId: selectedModel,
        });
      }
      effMaxRequests =
        typeof effMaxRequests === 'number' && Number.isFinite(effMaxRequests) && effMaxRequests > 0
          ? Math.min(effMaxRequests, maxRequests)
          : maxRequests;
    }

    if (!activeQuotaGuard) {
      if (typeof effMaxTokens !== 'number' || !Number.isFinite(effMaxTokens) || effMaxTokens <= 0) {
        throw new QuotaExhaustedError(
          `Missing or invalid token budget for ${provider}/${selectedModel}. Failing closed; paid fallback disabled.`,
          { providerId: provider, modelId: selectedModel }
        );
      }
      const limits = {
        [`${provider}::${selectedModel}`]: {
          ...baseQuota,
          maxTotalTokens: effMaxTokens,
          maxRequests: effMaxRequests,
        },
      };
      activeQuotaGuard = new UsageQuotaGuard({
        ledgerPath: path.resolve(
          resolvedRoot,
          pipelineCfg.providers?.quotaLedgerPath ?? 'work/translation/quota/usage-ledger.jsonl'
        ),
        quarantineDir: path.resolve(resolvedRoot, pipelineCfg.workDirs.quarantineDir),
        limits,
        allowPaidFallback: Boolean(pipelineCfg.providers?.allowPaidFallback),
        requireExplicitBudget: true,
      });
    }

    if (!activeAdapter) {
      activeAdapter = new HttpAiAdapter({
        providerId: provider,
        protocol: provCfg.protocol,
        baseUrl: provCfg.baseUrl ?? null,
        baseUrlEnvVar: provCfg.baseUrlEnvVar ?? null,
        baseUrlPattern: provCfg.baseUrlPattern ?? null,
        modelId: selectedModel,
        apiKeyEnvVar: provCfg.apiKeyEnvVar,
        maxOutputTokens: provCfg.maxOutputTokens ?? 4096,
        timeoutMs: provCfg.timeoutMs ?? 120000,
        extraRequestBody:
          provCfg.modelOverrides?.[selectedModel]?.extraRequestBody ?? provCfg.extraRequestBody ?? null,
        supportsTemperature:
          provCfg.modelOverrides?.[selectedModel]?.supportsTemperature ?? true,
        promptCaching: Boolean(provCfg.promptCaching ?? false),
        explicitSystemCacheControl: Boolean(provCfg.explicitSystemCacheControl ?? false),
        anthropicVersion: provCfg.anthropicVersion ?? '2023-06-01',
        quotaGuard: activeQuotaGuard,
      });
    }
  } else if (!activeAdapter) {
    activeAdapter = new MockAiAdapter();
  }

  const bundlesDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextBundles);
  const invExtraction = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, cfg.workDirs.reports, 'inventory-extraction.json'), 'utf8')
  );
  const invJsonRoot = path.resolve(resolvedRoot, cfg.workDirs.inventoryJson);

  const pairLookup = new Map();
  const invPairByArchiveAndEntry = new Map();
  for (const [arch, info] of Object.entries(invExtraction.archives ?? {})) {
    for (const p of info.pairedEntries ?? []) {
      const normEntry = String(p.archiveEntry ?? '').replace(/\//g, '\\').toLowerCase();
      invPairByArchiveAndEntry.set(`${arch}::${normEntry}`, p.jsonRelativePath);
      pairLookup.set(`${arch}::${normEntry}`, path.join(invJsonRoot, arch, p.jsonRelativePath));
    }
  }
  const fileInvPath = path.join(resolvedRoot, cfg.workDirs.inventoryReports, 'file-inventory.json');
  if (fs.existsSync(fileInvPath)) {
    const fileInv = JSON.parse(fs.readFileSync(fileInvPath, 'utf8'));
    for (const f of fileInv.files ?? []) {
      const resolvedNorm = String(f.resolvedPath ?? '').replace(/\//g, '\\').toLowerCase();
      const jsonRel =
        invPairByArchiveAndEntry.get(`${f.archive}::${resolvedNorm}`) ??
        (f.hashDecimal ? invPairByArchiveAndEntry.get(`${f.archive}::${String(f.hashDecimal).toLowerCase()}`) : null);
      if (jsonRel) {
        pairLookup.set(`${f.archive}::${resolvedNorm}`, path.join(invJsonRoot, f.archive, jsonRel));
      }
    }
  }
  const fileEntriesCache = new Map();
  const getSourceEntry = (bundle) => {
    const key = `${bundle.archive}::${bundle.depotPath.replace(/\//g, '\\').toLowerCase()}`;
    if (!fileEntriesCache.has(key)) {
      if (fileEntriesCache.size > 4) fileEntriesCache.clear();
      const jsonPath = pairLookup.get(key);
      if (!jsonPath || !fs.existsSync(jsonPath)) return null;
      const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      fileEntriesCache.set(key, doc?.Data?.RootChunk?.root?.Data?.entries ?? []);
    }
    const idx = Number(bundle.entryKey.split('::').pop());
    return fileEntriesCache.get(key)[idx] ?? null;
  };

  // Setup operational stores ONLY when NOT dryRun
  const workDirs = pipelineCfg.workDirs;
  const runId = `run_${sha256Upper(`${startMs}|${process.pid}`).slice(0, 12)}`;
  const lockPath = path.resolve(resolvedRoot, workDirs.translationRoot, 'run.lock');
  const checkpointPath = path.resolve(resolvedRoot, workDirs.checkpointsDir, 'checkpoints.jsonl');
  const auditPath = path.resolve(resolvedRoot, workDirs.auditDir, 'audit-log.jsonl');
  const quarantineDir = path.resolve(resolvedRoot, workDirs.quarantineDir);

  let lockAcquired = false;
  let tmStore = null;
  let reviewQueue = null;
  let rejectionIndex = null;
  const completedPackages = new Map();
  const patchShardStates = new Map();
  const RESOLVED_PATCH_STATUSES = new Set(['qa_passed', 'human_approved', 'keep_english']);
  const createPatchShardState = () => ({
    patches: new Set(),
    resolved: new Map(),
    emitted: new Map(),
  });
  const addPatchShardRecord = (state, r) => {
    if (!r || typeof r !== 'object') return;
    if (r.patchId) state.patches.add(r.patchId);
    if (!r.expectedOldSha256) return;
    const k = `${r.entryKey}::${r.field}`;
    let emitted = state.emitted.get(k);
    if (!emitted) {
      emitted = new Set();
      state.emitted.set(k, emitted);
    }
    emitted.add(r.expectedOldSha256);
    if (RESOLVED_PATCH_STATUSES.has(r.status)) {
      let resolved = state.resolved.get(k);
      if (!resolved) {
        resolved = new Set();
        state.resolved.set(k, resolved);
      }
      resolved.add(r.expectedOldSha256);
    }
  };
  const serializePatchShardState = (state) => ({
    patches: [...state.patches],
    resolved: [...state.resolved.entries()].map(([k, set]) => [k, [...set]]),
    emitted: [...state.emitted.entries()].map(([k, set]) => [k, [...set]]),
  });
  const deserializePatchShardState = (raw) => {
    const state = createPatchShardState();
    for (const id of raw?.patches ?? []) state.patches.add(id);
    for (const [k, arr] of raw?.resolved ?? []) state.resolved.set(k, new Set(arr));
    for (const [k, arr] of raw?.emitted ?? []) state.emitted.set(k, new Set(arr));
    return state;
  };
  const ensurePatchShardState = (shardName, explicitPath = null) => {
    if (patchShardStates.has(shardName)) {
      return patchShardStates.get(shardName);
    }
    const patchShardPath = explicitPath ?? path.resolve(resolvedRoot, workDirs.patchesDir, shardName);
    if (dryRun) {
      const state = createPatchShardState();
      if (fs.existsSync(patchShardPath)) {
        for (const line of fs.readFileSync(patchShardPath, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            addPatchShardRecord(state, JSON.parse(line));
          } catch {
            // ignore trailing torn line in read-only dry-run
          }
        }
      }
      patchShardStates.set(shardName, state);
      return state;
    }
    const res = loadIncrementalJsonl({
      filePath: patchShardPath,
      sidecarPath: `${patchShardPath}.cache.gz`,
      quarantineDir,
      initState: createPatchShardState,
      applyRecord: addPatchShardRecord,
      serializeState: serializePatchShardState,
      deserializeState: deserializePatchShardState,
    });
    if (res.recoveredTornTrailingLine) {
      appendAuditEvent(auditPath, {
        eventType: 'patch_shard_torn_line_quarantined',
        runId,
        detail: { shardName, quarantinePath: res.quarantinePath },
      });
    }
    patchShardStates.set(shardName, res.state);
    return res.state;
  };
  const ensurePatchShardRecovered = (shardName, patchShardPath) =>
    ensurePatchShardState(shardName, patchShardPath).patches;
  const getResolvedPatchSlots = (shardName) => ensurePatchShardState(shardName).resolved;
  const getEmittedPatchSlots = (shardName) => ensurePatchShardState(shardName).emitted;
  const isSlotAlreadyPatched = (shardName, entryKey, field, expectedOldSha256) =>
    getResolvedPatchSlots(shardName).get(`${entryKey}::${field}`)?.has(expectedOldSha256) === true;

  if (!dryRun) {
    const lockRes = acquireRunLock(lockPath, { runId, command: `translate:${provider}` });
    lockAcquired = lockRes.acquired;

    const auditRes = loadIncrementalJsonl({
      filePath: auditPath,
      sidecarPath: `${auditPath}.cache.gz`,
      quarantineDir,
      initState: () => null,
      applyRecord: () => {},
      serializeState: () => null,
      deserializeState: () => null,
    });
    if (auditRes.recoveredTornTrailingLine) {
      appendAuditEvent(auditPath, {
        eventType: 'audit_log_torn_line_quarantined',
        runId,
        detail: { quarantinePath: auditRes.quarantinePath },
      });
    }
    if (lockRes.reclaimedStaleLock) {
      appendAuditEvent(auditPath, {
        eventType: 'stale_lock_reclaimed',
        runId,
        detail: { previousLock: lockRes.previousLock },
      });
    }

    const cpRes = loadIncrementalJsonl({
      filePath: checkpointPath,
      sidecarPath: `${checkpointPath}.cache.gz`,
      quarantineDir,
      initState: () => new Map(),
      applyRecord: (completed, cp) => {
        if (cp.state === 'completed') {
          completed.set(cp.packageId, cp.packageFingerprint);
        }
      },
      serializeState: (m) => [...m.entries()],
      deserializeState: (raw) => new Map(raw ?? []),
    });
    if (cpRes.recoveredTornTrailingLine) {
      appendAuditEvent(auditPath, {
        eventType: 'checkpoint_torn_line_quarantined',
        runId,
        detail: { quarantinePath: cpRes.quarantinePath },
      });
    }
    if (resume) {
      for (const [pkgId, fingerprint] of cpRes.state) {
        completedPackages.set(pkgId, fingerprint);
      }
    }

    tmStore = loadTmStore({
      ledgerPath: path.resolve(resolvedRoot, workDirs.tmDir, 'tm-ledger.jsonl'),
      quarantineDir,
      tmSchema,
    });
    reviewQueue = loadReviewQueue({
      queuePath: path.resolve(resolvedRoot, workDirs.reviewsDir, 'review-queue.jsonl'),
      decisionsPath: path.resolve(resolvedRoot, workDirs.reviewsDir, 'decisions.jsonl'),
      quarantineDir,
      reviewSchema,
    });
    rejectionIndex = buildRejectionIndex(
      [...reviewQueue.decisionByReviewId.values()],
      reviewQueue.items
    );
  }

  const shardFiles = fs
    .readdirSync(bundlesDir)
    .filter((f) => f.endsWith('.jsonl'))
    .filter((f) => !effShardFilter || f === effShardFilter || f.includes(effShardFilter))
    .sort();

  const byWave = Object.fromEntries(
    VALID_WAVES.map((w) => [
      w,
      {
        uniqueEntries: 0,
        slots: 0,
        ...(w === 'wave0_dnt_legal'
          ? {
              breakdown: {
                empty: 0,
                creditsDnt: 0,
                legalEulaDnt: 0,
                rawDebugJsonDnt: 0,
                chickenTestFileDnt: 0,
                debugPrefixEntryDnt: 0,
              },
              slotBreakdown: {
                creditsDnt: 0,
                legalEulaDnt: 0,
                rawDebugJsonDnt: 0,
                chickenTestFileDnt: 0,
                debugPrefixEntryDnt: 0,
              },
            }
          : {}),
        ...(w === 'wave5_p1_risk'
          ? {
              byCluster: {
                'P1-A_unkeyed_onscreen': 0,
                'P1-B_ambiguous_subtitle': 0,
                'P1-C_inferred_vo_only': 0,
                'P1-D_unmatched_or_vo_conflict': 0,
              },
            }
          : {}),
      },
    ])
  );

  const summary = {
    mode: dryRun ? 'dry_run' : 'execute',
    preset: preset ?? null,
    provider: activeAdapter.providerId,
    modelId: activeAdapter.modelId,
    glossaryVersion: glossaryStore.glossaryVersion,
    haltedReason: null,
    haltedDetail: null,
    quotaSummary: null,
    totals: {
      bundlesStreamed: 0,
      uniqueEntriesEvaluated: 0,
      sourceSlotsEvaluated: 0,
      skippedEmpty: 0,
      skippedAlreadyPatched: 0,
      creditsDntSkipped: 0,
      creditsDntSkippedEntries: 0,
      dntSkippedByReason: {},
      tmReused: 0,
      tmReusedEntries: 0,
      tmPatchesEmitted: 0,
      packagesPlanned: 0,
      packagesExecuted: 0,
      packagesSkippedCheckpoint: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      actualPromptTokens: 0,
      actualCompletionTokens: 0,
      actualCachedInputTokens: 0,
      actualCacheCreationTokens: 0,
      estimatedReviewQueue: { P1_INSUFFICIENT_CONTEXT: 0, P2_HIGH_VISIBILITY: 0, P3_QA_SAMPLING: 0, total: 0 },
      estimatedReviewQueueSlots: { P1_INSUFFICIENT_CONTEXT: 0, P2_HIGH_VISIBILITY: 0, P3_QA_SAMPLING: 0, total: 0 },
      estimatedReviewQueueEntries: {
        P1_INSUFFICIENT_CONTEXT: 0,
        P2_HIGH_VISIBILITY: 0,
        P3_QA_SAMPLING: 0,
        total: 0,
        p1Breakdown: {
          ambiguous: 0,
          inferred_vo_only: 0,
          insufficient_context: 0,
          direct_with_vo_conflict: 0,
          wem_debug_tag: 0,
        },
      },
      actualPatched: 0,
      actualReviewEnqueued: 0,
      zeroYieldPackages: 0,
    },
    waveReconciliation: {
      totalBundlesStreamed: 0,
      totalSourceSlotsStreamed: 0,
      sumWaveUniqueEntries: 0,
      sumWaveSlots: 0,
      reconciliationPassed: false,
      byWave,
    },
    byCategory: {},
    benchmark: {
      shardCount: shardFiles.length,
      elapsedMs: 0,
      bundlesPerSec: 0,
      peakRssMB: 0,
      peakHeapUsedMB: 0,
    },
  };

  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  let consecutiveZeroYieldPackages = 0;
  const updateMem = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
  };

  const countedReviewEntries = new Set();
  const getCatStats = (cat) =>
    (summary.byCategory[cat] ??= {
      entries: 0,
      slots: 0,
      packages: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedP1Review: 0,
      estimatedP2Review: 0,
      estimatedP3Review: 0,
      estimatedP1ReviewEntries: 0,
      estimatedP2ReviewEntries: 0,
      estimatedP3ReviewEntries: 0,
    });

  const textBaselineStr = Object.values(baselineCheck.textBaseline.archives)
    .map((a) => a.sha256)
    .sort()
    .join(':');
  const textBaselineSha = sha256Upper(textBaselineStr);

  // Process buffered group into WorkPackages
  const finalizeGroup = async (groupKey, groupBucket, items, shardName, startChunkIdx = 0) => {
    if (items.length === 0) return 0;

    const maxEntries = groupBucket.maxEntries;
    const maxChars = groupBucket.maxChars;
    const isolateOver = groupBucket.isolateEntryOverChars ?? Infinity;

    // Co-batch dual-variant slots by entryKey so femaleVariant & maleVariant are NEVER split across packages
    const entryUnits = [];
    const unitByEntryKey = new Map();
    for (const it of items) {
      if (!unitByEntryKey.has(it.entryKey)) {
        const u = [];
        unitByEntryKey.set(it.entryKey, u);
        entryUnits.push(u);
      }
      unitByEntryKey.get(it.entryKey).push(it);
    }

    const chunks = [];
    let current = [];
    let curChars = 0;

    for (const unit of entryUnits) {
      const unitLen = unit.reduce((s, x) => s + x.sourceText.length, 0);
      const hasOver = unit.some((x) => x.sourceText.length > isolateOver);
      if (hasOver) {
        if (current.length > 0) {
          chunks.push(current);
          current = [];
          curChars = 0;
        }
        chunks.push(unit);
        continue;
      }
      if (current.length > 0 && (current.length + unit.length > maxEntries || curChars + unitLen > maxChars)) {
        chunks.push(current);
        current = [];
        curChars = 0;
      }
      current.push(...unit);
      curChars += unitLen;
    }
    if (current.length > 0) chunks.push(current);

    let prevOverlapTail = [];
    let emittedChunks = 0;
    for (let localIdx = 0; localIdx < chunks.length; localIdx++) {
      if (summary.haltedReason) return emittedChunks;
      if (maxPackages !== null && summary.totals.packagesPlanned >= maxPackages) return emittedChunks;

      const cIdx = startChunkIdx + localIdx;
      const chunkItems = chunks[localIdx];
      emittedChunks++;
      const overlapLines = groupBucket.overlapLines > 0 ? prevOverlapTail : [];
      const packageId = `pkg_${sha256Upper(`${shardName}|${groupKey}#${cIdx}`).slice(0, 16)}`;
      const overlapSha = sha256Upper(canonicalStringify(overlapLines));
      const packageFingerprint = computePackageFingerprint({
        packageId,
        groupingAlgorithmVersion: pipelineCfg.versions.groupingAlgorithmVersion,
        batchLimitsApplied: {
          maxEntries,
          maxChars,
          overlapLines: groupBucket.overlapLines ?? 0,
        },
        overlapContextSha256: overlapSha,
        orderedEntryFingerprints: chunkItems.map((x) => x.entryFingerprint),
      });

      const sourceChars = chunkItems.reduce((s, x) => s + x.sourceText.length, 0);
      const estIn = 250 + Math.ceil(sourceChars / 3.8) + overlapLines.length * 25;
      const estOut = Math.ceil((sourceChars * 1.2) / 3.8) + chunkItems.length * 25;

      const workPackage = {
        schemaVersion: '4b.1.0',
        packageId,
        packageFingerprint,
        groupingAlgorithmVersion: pipelineCfg.versions.groupingAlgorithmVersion,
        category: chunkItems[0].category,
        kind: chunkItems[0].kind,
        groupingKey: groupKey,
        sourceBaselineSha256: textBaselineSha,
        batchLimitsApplied: {
          maxEntries,
          maxChars,
          overlapLines: groupBucket.overlapLines ?? 0,
        },
        items: chunkItems.map((x) => ({
          entryKey: x.entryKey,
          field: x.field,
          entryFingerprint: x.entryFingerprint,
          sourceText: x.sourceText,
          expectedOldSha256: x.expectedOldSha256,
          contextConfidence: x.bundle.contextConfidence,
          pairedVariantText: x.pairedVariantText ?? null,
        })),
        overlapContextLines: overlapLines,
        tokenEstimate: {
          estimatedInputTokens: estIn,
          estimatedOutputTokens: estOut,
          sourceChars,
        },
      };

      const pkgVal = validateAgainstSchema(pkgSchema, workPackage);
      if (!pkgVal.passed) {
        throw new Error(`Invalid WorkPackage ${packageId}: ${pkgVal.errors.join('; ')}`);
      }

      summary.totals.packagesPlanned++;
      summary.totals.estimatedInputTokens += estIn;
      summary.totals.estimatedOutputTokens += estOut;
      const catSt = getCatStats(workPackage.category);
      catSt.packages++;
      catSt.estimatedInputTokens += estIn;
      catSt.estimatedOutputTokens += estOut;

      for (const x of chunkItems) {
        const conf = x.bundle.contextConfidence;
        const isWemDebugP1 = isWemDebugTagP1Review(x.bundle, x.sourceText);
        const isP1 =
          conf === 'insufficient_context' ||
          conf === 'ambiguous' ||
          conf === 'inferred_vo_only' ||
          Boolean(x.bundle.voiceoverContext?.genderedVoConflict) ||
          isWemDebugP1;
        const isNonDntDebugP2 =
          !isP1 && typeof x.sourceText === 'string' && x.sourceText.includes('[db_db]');

        if (isP1) {
          summary.totals.estimatedReviewQueue.P1_INSUFFICIENT_CONTEXT++;
          summary.totals.estimatedReviewQueue.total++;
          summary.totals.estimatedReviewQueueSlots.P1_INSUFFICIENT_CONTEXT++;
          summary.totals.estimatedReviewQueueSlots.total++;
          catSt.estimatedP1Review++;
          if (!countedReviewEntries.has(x.entryKey)) {
            countedReviewEntries.add(x.entryKey);
            summary.totals.estimatedReviewQueueEntries.P1_INSUFFICIENT_CONTEXT++;
            summary.totals.estimatedReviewQueueEntries.total++;
            catSt.estimatedP1ReviewEntries++;
            if (conf === 'ambiguous') summary.totals.estimatedReviewQueueEntries.p1Breakdown.ambiguous++;
            else if (conf === 'inferred_vo_only') summary.totals.estimatedReviewQueueEntries.p1Breakdown.inferred_vo_only++;
            else if (conf === 'insufficient_context') summary.totals.estimatedReviewQueueEntries.p1Breakdown.insufficient_context++;
            else if (isWemDebugP1 && !x.bundle.voiceoverContext?.genderedVoConflict) {
              summary.totals.estimatedReviewQueueEntries.p1Breakdown.wem_debug_tag++;
            } else {
              summary.totals.estimatedReviewQueueEntries.p1Breakdown.direct_with_vo_conflict++;
            }
          }
        } else if (isNonDntDebugP2) {
          summary.totals.estimatedReviewQueue.P2_HIGH_VISIBILITY++;
          summary.totals.estimatedReviewQueue.total++;
          summary.totals.estimatedReviewQueueSlots.P2_HIGH_VISIBILITY++;
          summary.totals.estimatedReviewQueueSlots.total++;
          catSt.estimatedP2Review++;
          if (!countedReviewEntries.has(x.entryKey)) {
            countedReviewEntries.add(x.entryKey);
            summary.totals.estimatedReviewQueueEntries.P2_HIGH_VISIBILITY++;
            summary.totals.estimatedReviewQueueEntries.total++;
            catSt.estimatedP2ReviewEntries++;
          }
        } else if (shouldSampleForP3(x.entryKey, x.category, pipelineCfg.p3SamplingRates)) {
          summary.totals.estimatedReviewQueue.P3_QA_SAMPLING++;
          summary.totals.estimatedReviewQueue.total++;
          summary.totals.estimatedReviewQueueSlots.P3_QA_SAMPLING++;
          summary.totals.estimatedReviewQueueSlots.total++;
          catSt.estimatedP3Review++;
          if (!countedReviewEntries.has(x.entryKey)) {
            countedReviewEntries.add(x.entryKey);
            summary.totals.estimatedReviewQueueEntries.P3_QA_SAMPLING++;
            summary.totals.estimatedReviewQueueEntries.total++;
            catSt.estimatedP3ReviewEntries++;
          }
        }
      }

      if (!dryRun) {
        if (
          simulateCrashAfterPackages !== null &&
          summary.totals.packagesExecuted >= simulateCrashAfterPackages
        ) {
          throw new Error(`SIMULATED_MID_BATCH_CRASH after ${summary.totals.packagesExecuted} packages`);
        }

        if (completedPackages.get(packageId) === packageFingerprint) {
          summary.totals.packagesSkippedCheckpoint++;
        } else {
          const patchedBefore = summary.totals.actualPatched;
          const reviewBefore = summary.totals.actualReviewEnqueued;
          appendJsonlChecked(checkpointPath, {
            schemaVersion: '4b.1.0',
            runId,
            packageId,
            packageFingerprint,
            state: 'in_progress',
            attempt: 1,
            errorClass: null,
            outputRecordCount: null,
            contentSha256: null,
            timestamp: new Date().toISOString(),
          });

          const patchShardPath = path.resolve(resolvedRoot, workDirs.patchesDir, shardName);
          let pendingItems = chunkItems.map((x) => ({ x, qaFeedback: null, qaAttempt: 1 }));
          const stagedOutputs = [];
          const packagePatches = [];

          while (pendingItems.length > 0) {
            const reqEnv = compileWorkPackageRequest({
              workPackage,
              chunkItems: pendingItems,
              glossaryStore,
              pipelineCfg,
              adapter: activeAdapter,
              requestId: `req_${packageId}_${pendingItems[0].qaAttempt}`,
              wave: chunkItems[0].wave ?? 'wave_unspecified',
              referenceHints: chunkItems[0].referenceHints ?? [],
              rejectionIndex,
            });

            const { response } = await invokeAdapterWithRetry(activeAdapter, reqEnv, {
              aiEnvelopeSchema: aiSchema,
              retryPolicy: pipelineCfg.retryPolicy,
            });
            summary.totals.actualPromptTokens += response.tokenUsage?.promptTokens ?? 0;
            summary.totals.actualCompletionTokens += response.tokenUsage?.completionTokens ?? 0;
            summary.totals.actualCachedInputTokens += response.tokenUsage?.cachedInputTokens ?? 0;
            summary.totals.actualCacheCreationTokens += response.tokenUsage?.cacheCreationTokens ?? 0;

            const trByKey = new Map(
              response.translations.map((t) => [`${t.entryKey}::${t.field}`, t])
            );
            const nextRetry = [];

            for (const p of pendingItems) {
              const tr = trByKey.get(`${p.x.entryKey}::${p.x.field}`);
              const slotRejHashes = rejectionIndex?.get(`${p.x.entryKey}::${p.x.field}`)?.rejectedHashes ?? null;
              const qa = runPostAiQa({
                item: { entryKey: p.x.entryKey, field: p.x.field, sourceText: p.x.sourceText },
                candidateTranslation: tr.translation,
                rawModelConfidence: tr.rawModelConfidence,
                uncertaintyReason: tr.uncertaintyReason,
                contextBundle: p.x.bundle,
                glossaryHits: p.x.glossaryHits,
                pipelineCfg,
                qaAttempt: p.qaAttempt,
                rejectedHashes: slotRejHashes,
              });

              if (qa.routingDecision === 'retry_with_feedback') {
                nextRetry.push({
                  x: p.x,
                  qaFeedback: qa.findings.map((f) => f.message).join('; '),
                  qaAttempt: p.qaAttempt + 1,
                });
                continue;
              }

              let reviewPayload = null;
              let patchStatus = 'qa_passed';
              if (qa.routingDecision === 'route_human_review') {
                patchStatus = 'needs_human_review';
                reviewPayload = {
                  priority: qa.reviewPriority,
                  reasonCode: qa.findings[0]?.code ?? qa.contextConfidence.toUpperCase(),
                  entryKey: p.x.entryKey,
                  field: p.x.field,
                  category: p.x.category,
                  sourceText: p.x.sourceText,
                  contextBundleRef: `${shardName}#${p.x.entryKey}`,
                  glossaryHits: p.x.glossaryHits.map((g) => g.termId),
                  qaFindings: qa.findings,
                  entryFingerprint: p.x.entryFingerprint,
                  candidateTranslation: tr.translation,
                  qaErrors: qa.findings.filter((f) => f.severity === 'error').map((f) => f.message),
                };
              } else if (shouldSampleForP3(p.x.entryKey, p.x.category, pipelineCfg.p3SamplingRates)) {
                reviewPayload = {
                  priority: 'P3_QA_SAMPLING',
                  reasonCode: 'P3_DETERMINISTIC_SAMPLE',
                  entryKey: p.x.entryKey,
                  field: p.x.field,
                  category: p.x.category,
                  sourceText: p.x.sourceText,
                  contextBundleRef: `${shardName}#${p.x.entryKey}`,
                  glossaryHits: p.x.glossaryHits.map((g) => g.termId),
                  qaFindings: qa.findings,
                  entryFingerprint: p.x.entryFingerprint,
                  candidateTranslation: tr.translation,
                };
              }

              let tmPayload = null;
              if (qa.hardGatePassed && patchStatus === 'qa_passed') {
                tmPayload = {
                  entryKey: p.x.entryKey,
                  field: p.x.field,
                  sourceText: p.x.sourceText,
                  targetText: tr.translation,
                  category: p.x.category,
                  reusePolicy: p.x.bundle.kind === 'onscreen' ? 'safe_exact_auto_reuse' : 'reference_hint_only',
                  origin: 'ai_qa_passed',
                  humanApproved: false,
                  sourceBaselineSha256: textBaselineSha,
                  speakerActorName: p.x.bundle.sceneContext?.speakerActorName ?? null,
                  addresseeActorName: p.x.bundle.sceneContext?.addresseeActorName ?? null,
                  sceneFamily: p.x.bundle.sceneContext?.selectedSceneFamily ?? null,
                  playerGenderTarget: p.x.bundle.sceneContext?.playerGenderTarget ?? null,
                  glossaryVersion: glossaryStore.glossaryVersion,
                  entryFingerprint: p.x.entryFingerprint,
                };
              }

              const patchBase = {
                schemaVersion: '4b.1.0',
                patchId: `pat_${sha256Upper(`${p.x.entryKey}|${p.x.field}|${p.x.entryFingerprint}`).slice(0, 16)}`,
                entryKey: p.x.entryKey,
                archive: p.x.bundle.archive,
                depotPath: p.x.bundle.depotPath,
                entryId: p.x.bundle.entryId,
                secondaryKey: p.x.bundle.secondaryKey ?? null,
                field: p.x.field,
                expectedOldSha256: p.x.expectedOldSha256,
                newValue: tr.translation || p.x.sourceText,
                status: patchStatus,
                contextConfidence: p.x.bundle.contextConfidence,
                qaFlags: qa.findings.map((f) => f.code),
                qaScore: qa.qaScore,
                rawModelConfidence: qa.rawModelConfidence,
                uncertaintyReason: qa.uncertaintyReason,
                entryFingerprint: p.x.entryFingerprint,
                packageFingerprint,
                promptVersion: pipelineCfg.versions.promptVersion,
                glossaryVersion: glossaryStore.glossaryVersion,
                adapterVersion: activeAdapter.adapterVersion,
                qaPolicyVersion: pipelineCfg.versions.qaPolicyVersion,
                contextBundleRef: `${shardName}#${p.x.entryKey}`,
                reviewId: null,
                sourceBaselineSha256: textBaselineSha,
                modelId: activeAdapter.modelId,
              };
              const preVal = validateAgainstSchema(patchSchema, {
                ...patchBase,
                updatedAt: new Date().toISOString(),
              });
              if (!preVal.passed) throw new Error(`Patch schema error: ${preVal.errors.join('; ')}`);

              stagedOutputs.push({ patchBase, reviewPayload, tmPayload });
            }

            pendingItems = nextRetry;
          }

          const shardState = ensurePatchShardState(shardName, patchShardPath);
          const seenPatchIds = shardState.patches;
          for (const staged of stagedOutputs) {
            const { patchId } = staged.patchBase;
            if (seenPatchIds.has(patchId)) {
              packagePatches.push({ patchId });
              continue;
            }

            let reviewId = null;
            if (staged.reviewPayload) {
              const rev = enqueueReviewItem({
                queue: reviewQueue,
                reviewSchema,
                ...staged.reviewPayload,
              });
              reviewId = rev.reviewId;
              summary.totals.actualReviewEnqueued++;
            }

            if (staged.tmPayload) {
              recordTmEntry({
                store: tmStore,
                tmSchema,
                entry: staged.tmPayload,
              });
            }

            const patchRec = {
              ...staged.patchBase,
              reviewId,
              updatedAt: new Date().toISOString(),
            };
            const pVal = validateAgainstSchema(patchSchema, patchRec);
            if (!pVal.passed) throw new Error(`Patch schema error: ${pVal.errors.join('; ')}`);
            packagePatches.push(appendJsonlChecked(patchShardPath, patchRec));
            addPatchShardRecord(shardState, patchRec);
            summary.totals.actualPatched++;
          }

          appendJsonlChecked(checkpointPath, {
            schemaVersion: '4b.1.0',
            runId,
            packageId,
            packageFingerprint,
            state: 'completed',
            attempt: 1,
            errorClass: null,
            outputRecordCount: packagePatches.length,
            contentSha256: sha256Upper(canonicalStringify(packagePatches.map((r) => r.patchId))),
            timestamp: new Date().toISOString(),
          });
          completedPackages.set(packageId, packageFingerprint);
          summary.totals.packagesExecuted++;

          const produced =
            summary.totals.actualPatched - patchedBefore +
            (summary.totals.actualReviewEnqueued - reviewBefore);
          if (produced === 0) {
            consecutiveZeroYieldPackages++;
            summary.totals.zeroYieldPackages++;
          } else {
            consecutiveZeroYieldPackages = 0;
          }
          if (
            maxZeroYieldPackages !== null &&
            consecutiveZeroYieldPackages >= maxZeroYieldPackages &&
            !summary.haltedReason
          ) {
            summary.haltedReason = 'ZERO_YIELD_GUARD';
            summary.haltedDetail = `Halted after ${consecutiveZeroYieldPackages} consecutive packages with no new patch or review.`;
            appendAuditEvent(auditPath, {
              eventType: 'zero_yield_guard_halt',
              runId,
              detail: {
                consecutiveZeroYieldPackages,
                packagesExecuted: summary.totals.packagesExecuted,
              },
            });
          }
        }
      }

      if (groupBucket.overlapLines > 0) {
        prevOverlapTail = chunkItems.slice(-groupBucket.overlapLines).map((x) => ({
          entryKey: x.entryKey,
          speakerActorName: x.bundle.sceneContext?.speakerActorName ?? null,
          sourceText: x.sourceText,
        }));
      }
    }
    return emittedChunks;
  };

  try {
    for (const shardName of shardFiles) {
      if (summary.haltedReason) break;
      if (maxPackages !== null && summary.totals.packagesPlanned >= maxPackages) break;

      const shardPath = path.join(bundlesDir, shardName);
      let currentGroupKey = null;
      let currentGroupBucket = null;
      let currentGroupItems = [];
      const onscreenGroups = new Map();

      for await (const bundle of streamJsonlLines(shardPath)) {
        if (summary.haltedReason) break;
        summary.totals.bundlesStreamed++;
        if (summary.totals.bundlesStreamed % 5000 === 0) updateMem();

        const srcEntry = getSourceEntry(bundle);
        if (!srcEntry) continue;

        const bundleSha = sha256Upper(canonicalStringify(bundle));

        const fv = typeof srcEntry.femaleVariant === 'string' ? srcEntry.femaleVariant : '';
        const mv = typeof srcEntry.maleVariant === 'string' ? srcEntry.maleVariant : '';

        const waveInfo = assignProductionWave({
          bundle,
          femaleVariant: fv,
          maleVariant: mv,
          glossaryStore,
          dntExplicitExceptions: pipelineCfg?.assembly?.dntExplicitExceptions ?? [],
        });
        const wBucket = byWave[waveInfo.wave];
        wBucket.uniqueEntries++;
        const nonEmptySlotsInEntry = (fv ? 1 : 0) + (mv ? 1 : 0);
        const dntSlotCount = waveInfo.dntSlotCount ?? 0;
        const eligibleSlotCount = waveInfo.eligibleSlotCount ?? (nonEmptySlotsInEntry - dntSlotCount);
        if (dntSlotCount > 0) {
          byWave.wave0_dnt_legal.slots += dntSlotCount;
          for (const s of waveInfo.slotDntBreakdown ?? []) {
            if (byWave.wave0_dnt_legal.slotBreakdown[s.subReason] !== undefined) {
              byWave.wave0_dnt_legal.slotBreakdown[s.subReason]++;
            }
          }
        }
        if (eligibleSlotCount > 0) {
          wBucket.slots += eligibleSlotCount;
        }
        summary.waveReconciliation.totalSourceSlotsStreamed += nonEmptySlotsInEntry;
        if (waveInfo.wave === 'wave0_dnt_legal' && waveInfo.subReason) {
          wBucket.breakdown[waveInfo.subReason]++;
        } else if (waveInfo.wave === 'wave5_p1_risk' && waveInfo.p1Cluster) {
          wBucket.byCluster[waveInfo.p1Cluster]++;
        }

        if (effWaveFilter && waveInfo.wave !== effWaveFilter) {
          continue;
        }
        if (effCategoryFilter && waveInfo.effectiveCategory !== effCategoryFilter && bundle.category !== effCategoryFilter) {
          continue;
        }
        if (effPathIncludes?.length || effPathExcludes?.length) {
          const normDepot = String(bundle.depotPath ?? '').replace(/\//g, '\\').toLowerCase();
          if (effPathIncludes?.length && !effPathIncludes.some((inc) => normDepot.includes(inc))) {
            continue;
          }
          if (effPathExcludes?.length && effPathExcludes.some((exc) => normDepot.includes(exc))) {
            continue;
          }
        }
        if (effSecondaryKeyPrefixes?.length) {
          const sk = String(bundle.secondaryKey ?? '');
          if (!effSecondaryKeyPrefixes.some((pfx) => sk.startsWith(pfx))) {
            continue;
          }
        }

        const catSt = getCatStats(waveInfo.effectiveCategory);
        catSt.entries++;

        let entryHasNonEmptySlot = false;
        let entryHadCreditsDnt = false;
        let entryHadTmReuse = false;
        const bundleAiItems = [];
        const dntFieldSet = new Set((waveInfo.slotDntBreakdown ?? []).map((s) => s.field));

        for (const [field, sourceText, pairedVariantText] of [
          ['femaleVariant', fv, dntFieldSet.has('maleVariant') ? null : mv || null],
          ['maleVariant', mv, dntFieldSet.has('femaleVariant') ? null : fv || null],
        ]) {
          if (!sourceText) {
            if (field === 'femaleVariant' && !mv) summary.totals.skippedEmpty++;
            continue;
          }
          entryHasNonEmptySlot = true;
          summary.totals.sourceSlotsEvaluated++;
          catSt.slots++;

          const expectedOldSha256 = sha256Upper(sourceText);
          if (skipAlreadyPatched) {
            // Emitted needs_human_review patches must also block re-planning: re-running
            // them yields the same patchId, which is deduped to 0 patches (zero-yield loop).
            const slotKey = `${bundle.entryKey}::${field}`;
            const alreadyEmitted =
              getEmittedPatchSlots(shardName).get(slotKey)?.has(expectedOldSha256) === true;
            if (alreadyEmitted || isSlotAlreadyPatched(shardName, bundle.entryKey, field, expectedOldSha256)) {
              summary.totals.skippedAlreadyPatched++;
              continue;
            }
          }
          const entryFingerprint = computeEntryFingerprint({
            entryKey: bundle.entryKey,
            expectedOldSha256,
            contextBundleSha256: bundleSha,
            glossaryVersion: glossaryStore.glossaryVersion,
            promptVersion: pipelineCfg.versions.promptVersion,
            stylePolicyHash,
            providerId: activeAdapter.providerId,
            modelId: activeAdapter.modelId,
            modelVersion: activeAdapter.modelVersion,
            adapterVersion: activeAdapter.adapterVersion,
            qaPolicyVersion: pipelineCfg.versions.qaPolicyVersion,
            schemaVersion: pipelineCfg.versions.schemaVersion,
          });

          const pre = runPreAiCheck({
            entry: bundle,
            field,
            sourceText,
            contextBundle: bundle,
            glossaryStore,
            tmStore,
            expectedBaselineSha256: textBaselineSha,
            entryFingerprint,
            pipelineCfg,
            rejectionIndex,
            effectiveCategory: waveInfo.effectiveCategory,
          });

          if (pre.action === 'skip_empty') {
            summary.totals.skippedEmpty++;
            continue;
          }
          if (pre.action === 'keep_english_credits') {
            summary.totals.creditsDntSkipped++;
            const dntReason = pre.dnt?.reason ?? 'UNKNOWN_DNT';
            summary.totals.dntSkippedByReason[dntReason] =
              (summary.totals.dntSkippedByReason[dntReason] ?? 0) + 1;
            entryHadCreditsDnt = true;
            continue;
          }
          if (pre.action === 'use_tm') {
            summary.totals.tmReused++;
            entryHadTmReuse = true;
            if (!dryRun) {
              const tmRec = pre.tmMatch.record;
              const isHumanOverride = pre.tmMatch.matchType === 'human_override';
              const tmPatchStatus = isHumanOverride
                ? tmRec.targetText === sourceText
                  ? 'keep_english'
                  : 'human_approved'
                : 'qa_passed';
              const qaFlags = [`TM_REUSE_${pre.tmMatch.matchType.toUpperCase()}`];
              if (pre.tmMatch.staleGlossaryDrift) qaFlags.push('HUMAN_OVERRIDE_GLOSSARY_DRIFT');

              const tmPatchRec = {
                schemaVersion: '4b.1.0',
                patchId: `pat_${sha256Upper(`${bundle.entryKey}|${field}|${entryFingerprint}|tm:${tmRec.tmId}`).slice(0, 16)}`,
                entryKey: bundle.entryKey,
                archive: bundle.archive,
                depotPath: bundle.depotPath,
                entryId: bundle.entryId,
                secondaryKey: bundle.secondaryKey ?? null,
                field,
                expectedOldSha256,
                newValue: tmRec.targetText,
                status: tmPatchStatus,
                contextConfidence: bundle.contextConfidence,
                qaFlags,
                qaScore: 100,
                rawModelConfidence: null,
                uncertaintyReason: null,
                entryFingerprint,
                packageFingerprint: null,
                promptVersion: pipelineCfg.versions.promptVersion,
                glossaryVersion: glossaryStore.glossaryVersion,
                adapterVersion: activeAdapter.adapterVersion,
                qaPolicyVersion: pipelineCfg.versions.qaPolicyVersion,
                contextBundleRef: `${shardName}#${bundle.entryKey}`,
                reviewId: null,
                sourceBaselineSha256: textBaselineSha,
                modelId: isHumanOverride ? 'human_override' : 'tm_reuse',
                updatedAt: new Date().toISOString(),
              };
              const pVal = validateAgainstSchema(patchSchema, tmPatchRec);
              if (!pVal.passed) throw new Error(`TM patch schema error: ${pVal.errors.join('; ')}`);
              const tmPatchShardPath = path.resolve(resolvedRoot, workDirs.patchesDir, shardName);
              const seenPatchIds = ensurePatchShardRecovered(shardName, tmPatchShardPath);
              if (!seenPatchIds.has(tmPatchRec.patchId)) {
                appendJsonlChecked(tmPatchShardPath, tmPatchRec);
                seenPatchIds.add(tmPatchRec.patchId);
                summary.totals.tmPatchesEmitted++;
                summary.totals.actualPatched++;
              }
            }
            continue;
          }

          bundleAiItems.push({
            entryKey: bundle.entryKey,
            field,
            category: waveInfo.effectiveCategory,
            kind: bundle.kind,
            wave: waveInfo.wave,
            sourceText,
            pairedVariantText,
            expectedOldSha256,
            entryFingerprint,
            bundle,
            glossaryHits: pre.glossaryHits,
          });
        }

        if (entryHasNonEmptySlot) summary.totals.uniqueEntriesEvaluated++;
        if (entryHadCreditsDnt) summary.totals.creditsDntSkippedEntries++;
        if (entryHadTmReuse) summary.totals.tmReusedEntries++;

        if (bundleAiItems.length > 0) {
          const policy = selectBatchPolicy(
            bundle,
            pipelineCfg,
            waveInfo.effectiveCategory,
            maxEntriesOverride
          );
          const gKey = deriveGroupingKey(bundle, policy.bucket, waveInfo.effectiveCategory);

          if (bundle.kind === 'onscreen') {
            let entry = onscreenGroups.get(gKey);
            if (!entry) {
              entry = { bucket: policy, items: [], chars: 0, nextChunkIdx: 0 };
              onscreenGroups.set(gKey, entry);
            }
            const unitLen = bundleAiItems.reduce((s, x) => s + x.sourceText.length, 0);
            const hasOver = bundleAiItems.some(
              (x) => x.sourceText.length > (policy.isolateEntryOverChars ?? Infinity)
            );
            if (hasOver) {
              if (entry.items.length > 0) {
                entry.nextChunkIdx += await finalizeGroup(
                  gKey,
                  entry.bucket,
                  entry.items,
                  shardName,
                  entry.nextChunkIdx
                );
                entry.items = [];
                entry.chars = 0;
              }
              if (maxPackages === null || summary.totals.packagesPlanned < maxPackages) {
                entry.nextChunkIdx += await finalizeGroup(
                  gKey,
                  entry.bucket,
                  bundleAiItems,
                  shardName,
                  entry.nextChunkIdx
                );
              }
            } else {
              if (
                entry.items.length > 0 &&
                (entry.items.length + bundleAiItems.length > policy.maxEntries ||
                  entry.chars + unitLen > policy.maxChars)
              ) {
                entry.nextChunkIdx += await finalizeGroup(
                  gKey,
                  entry.bucket,
                  entry.items,
                  shardName,
                  entry.nextChunkIdx
                );
                entry.items = [];
                entry.chars = 0;
              }
              entry.items.push(...bundleAiItems);
              entry.chars += unitLen;
              if (entry.items.length >= policy.maxEntries || entry.chars >= policy.maxChars) {
                if (maxPackages === null || summary.totals.packagesPlanned < maxPackages) {
                  entry.nextChunkIdx += await finalizeGroup(
                    gKey,
                    entry.bucket,
                    entry.items,
                    shardName,
                    entry.nextChunkIdx
                  );
                }
                entry.items = [];
                entry.chars = 0;
              }
            }
          } else {
            if (currentGroupKey !== null && gKey !== currentGroupKey) {
              await finalizeGroup(currentGroupKey, currentGroupBucket, currentGroupItems, shardName);
              currentGroupItems = [];
              if (maxPackages !== null && summary.totals.packagesPlanned >= maxPackages) break;
            }
            currentGroupKey = gKey;
            currentGroupBucket = policy;
            currentGroupItems.push(...bundleAiItems);
          }
        }

        if (maxPackages !== null && summary.totals.packagesPlanned >= maxPackages) break;
      }

      if (currentGroupItems.length > 0 && (maxPackages === null || summary.totals.packagesPlanned < maxPackages)) {
        await finalizeGroup(currentGroupKey, currentGroupBucket, currentGroupItems, shardName);
      }
      for (const gKey of [...onscreenGroups.keys()].sort()) {
        if (maxPackages !== null && summary.totals.packagesPlanned >= maxPackages) break;
        const entry = onscreenGroups.get(gKey);
        if (entry.items.length > 0) {
          entry.nextChunkIdx += await finalizeGroup(
            gKey,
            entry.bucket,
            entry.items,
            shardName,
            entry.nextChunkIdx
          );
          entry.items = [];
          entry.chars = 0;
        }
      }
      updateMem();
    }
  } catch (err) {
    if (err instanceof QuotaExhaustedError || err?.cause instanceof QuotaExhaustedError) {
      const qErr = err instanceof QuotaExhaustedError ? err : err.cause;
      summary.haltedReason = 'QUOTA_EXHAUSTED';
      summary.haltedDetail = qErr.message;
      if (!dryRun) {
        appendAuditEvent(auditPath, {
          eventType: 'quota_exhausted_halt',
          runId,
          detail: { provider: qErr.providerId, model: qErr.modelId, message: qErr.message },
        });
      }
    } else {
      throw err;
    }
  } finally {
    if (lockAcquired) {
      releaseRunLock(lockPath, runId);
    }
  }

  summary.quotaSummary = activeQuotaGuard ? activeQuotaGuard.getSummary() : null;
  const sumWaveUnique = Object.values(byWave).reduce((s, w) => s + w.uniqueEntries, 0);
  const sumWaveSlots = Object.values(byWave).reduce((s, w) => s + w.slots, 0);
  summary.waveReconciliation.totalBundlesStreamed = summary.totals.bundlesStreamed;
  summary.waveReconciliation.sumWaveUniqueEntries = sumWaveUnique;
  summary.waveReconciliation.sumWaveSlots = sumWaveSlots;
  summary.waveReconciliation.reconciliationPassed =
    sumWaveUnique === summary.totals.bundlesStreamed &&
    sumWaveSlots === summary.waveReconciliation.totalSourceSlotsStreamed;

  const elapsedMs = Math.max(1, Date.now() - startMs);
  summary.benchmark.elapsedMs = elapsedMs;
  summary.benchmark.bundlesPerSec = Math.round((summary.totals.bundlesStreamed / elapsedMs) * 1000);
  summary.benchmark.peakRssMB = +(peakRss / 1048576).toFixed(2);
  summary.benchmark.peakHeapUsedMB = +(peakHeap / 1048576).toFixed(2);

  return summary;
}
