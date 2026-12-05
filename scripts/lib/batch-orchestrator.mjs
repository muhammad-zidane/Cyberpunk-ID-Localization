import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { extractCacheTokenUsage, redactSecret, stripOptionalJsonFence } from './http-ai-adapter.mjs';
import { compilePromptMessages } from './prompt-compiler.mjs';
import { runPostAiQa } from './qa-engine.mjs';
import { enqueueReviewItem, shouldSampleForP3 } from './review-queue.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';
import { recordTmEntry } from './tm-store.mjs';
import {
  acquireRunLock,
  appendJsonlChecked,
  recoverJsonlLog,
  releaseRunLock,
  sha256Upper,
  writeJsonAtomic,
  writeTextAtomic,
} from './translation-storage.mjs';

/**
 * Builds a deterministic, provider-safe custom_id (<= 64 chars, [a-zA-Z0-9_-]).
 */
export function buildBatchCustomId(packageId, packageFingerprint) {
  const raw = `${packageId}__${String(packageFingerprint ?? '').slice(0, 16)}`;
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Builds a single provider-specific Batch API request item from an AiEnvelope request.
 */
export function buildBatchRequestItem({
  protocol,
  modelId,
  maxOutputTokens = 4096,
  supportsTemperature = true,
  promptCaching = true,
  includeResponseFormat = true,
  staticGlossaryBlock = null,
  extraRequestBody = null,
  customId,
  requestEnvelope,
}) {
  const { systemPrompt, userPrompt, legacyCombinedPrompt } = compilePromptMessages(requestEnvelope, {
    promptCaching,
    staticGlossaryBlock,
  });

  if (protocol === 'anthropic') {
    return {
      custom_id: customId,
      params: {
        ...(extraRequestBody ?? {}),
        model: modelId,
        ...(supportsTemperature ? { temperature: 0.2 } : {}),
        max_tokens: maxOutputTokens,
        system: promptCaching
          ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
          : systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      },
    };
  }

  return {
    custom_id: customId,
    method: 'POST',
    url: '/v1/chat/completions',
    body: {
      ...(extraRequestBody ?? {}),
      model: modelId,
      ...(supportsTemperature ? { temperature: 0.2 } : {}),
      max_tokens: maxOutputTokens,
      ...(includeResponseFormat ? { response_format: { type: 'json_object' } } : {}),
      messages: promptCaching
        ? [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ]
        : [{ role: 'user', content: legacyCombinedPrompt }],
    },
  };
}

function mapProviderBatchStatus(protocol, rawStatus) {
  const s = String(rawStatus ?? '').toLowerCase();
  if (protocol === 'anthropic') {
    if (s === 'ended') return 'completed';
    if (s === 'in_progress') return 'in_progress';
    if (s === 'canceling' || s === 'canceled') return 'failed';
    return s || 'unknown';
  }
  if (s === 'completed') return 'completed';
  if (s === 'validating' || s === 'in_progress' || s === 'finalizing') return 'in_progress';
  if (s === 'failed' || s === 'cancelled' || s === 'canceled') return 'failed';
  if (s === 'expired') return 'expired';
  return s || 'unknown';
}

function resolveBatchBaseUrl(baseUrl) {
  return String(baseUrl ?? '').trim().replace(/\/+$/, '');
}

/**
 * Prepares and optionally submits a batch of WorkPackages to Anthropic or OpenAI Batch API.
 */
export async function submitBatch({
  providerId,
  protocol,
  baseUrl,
  anthropicVersion = '2023-06-01',
  modelId,
  modelVersion = 'unpinned',
  adapterVersion = '5a.1.0',
  maxOutputTokens = 4096,
  supportsTemperature = true,
  promptCaching = true,
  includeResponseFormat = true,
  staticGlossaryBlock = null,
  extraRequestBody = null,
  packages,
  batchDir,
  localBatchId = null,
  apiKey = null,
  dryRun = false,
  fetchFn = globalThis.fetch,
}) {
  if (!providerId || !protocol || !baseUrl || !modelId || !batchDir) {
    throw new Error('submitBatch requires providerId, protocol, baseUrl, modelId, and batchDir.');
  }
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new Error('submitBatch requires at least one package.');
  }
  if (protocol !== 'anthropic' && protocol !== 'openai' && protocol !== 'openai_compatible') {
    throw new Error(`Unsupported batch protocol "${protocol}".`);
  }

  const resolvedBatchId =
    localBatchId ?? `batch_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const runDir = path.join(batchDir, resolvedBatchId);
  const requestsPath = path.join(runDir, 'requests.jsonl');
  const manifestPath = path.join(runDir, 'manifest.json');
  const normalizedBaseUrl = resolveBatchBaseUrl(baseUrl);

  const builtItems = [];
  const manifestPackages = [];

  for (const pkg of packages) {
    const customId = buildBatchCustomId(pkg.packageId, pkg.packageFingerprint);
    const reqItem = buildBatchRequestItem({
      protocol,
      modelId,
      maxOutputTokens,
      supportsTemperature,
      promptCaching,
      includeResponseFormat,
      staticGlossaryBlock,
      extraRequestBody,
      customId,
      requestEnvelope: pkg.requestEnvelope,
    });
    builtItems.push(reqItem);
    manifestPackages.push({
      customId,
      packageId: pkg.packageId,
      packageFingerprint: pkg.packageFingerprint,
      shardName: pkg.shardName,
      requestId: pkg.requestEnvelope.requestId,
      promptVersion: pkg.requestEnvelope.promptVersion,
      itemsMeta: pkg.itemsMeta ?? [],
    });
  }

  const jsonlContent = builtItems.map((x) => JSON.stringify(x)).join('\n') + '\n';
  writeTextAtomic(requestsPath, jsonlContent);

  const manifest = {
    schemaVersion: '5a.1.0',
    localBatchId: resolvedBatchId,
    providerId,
    protocol,
    baseUrl: normalizedBaseUrl,
    anthropicVersion,
    modelId,
    modelVersion,
    adapterVersion,
    promptCaching: Boolean(promptCaching),
    status: 'prepared',
    providerBatchId: null,
    inputFileId: null,
    outputFileId: null,
    errorFileId: null,
    resultsUrl: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    packages: manifestPackages,
    ingestedPackageIds: [],
    failedPackages: [],
  };

  if (dryRun) {
    writeJsonAtomic(manifestPath, manifest);
    return { manifest, manifestPath, requestsPath };
  }

  if (!apiKey || !String(apiKey).trim()) {
    throw new Error(`Missing API key for batch submit (${providerId}).`);
  }
  const cleanKey = String(apiKey).trim();

  if (protocol === 'anthropic') {
    const res = await fetchFn(`${normalizedBaseUrl}/messages/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cleanKey,
        'anthropic-version': anthropicVersion,
      },
      body: JSON.stringify({ requests: builtItems }),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`Anthropic batch submit failed (${res.status}): ${redactSecret(raw.slice(0, 300), cleanKey)}`);
    }
    const parsed = JSON.parse(raw);
    manifest.providerBatchId = parsed.id;
    manifest.status = 'submitted';
  } else {
    const form = new FormData();
    form.append('purpose', 'batch');
    form.append('file', new Blob([jsonlContent], { type: 'application/jsonl' }), 'requests.jsonl');

    const uploadRes = await fetchFn(`${normalizedBaseUrl}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cleanKey}` },
      body: form,
    });
    const uploadRaw = await uploadRes.text();
    if (!uploadRes.ok) {
      throw new Error(`OpenAI batch file upload failed (${uploadRes.status}): ${redactSecret(uploadRaw.slice(0, 300), cleanKey)}`);
    }
    const uploaded = JSON.parse(uploadRaw);

    const batchRes = await fetchFn(`${normalizedBaseUrl}/batches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanKey}`,
      },
      body: JSON.stringify({
        input_file_id: uploaded.id,
        endpoint: '/v1/chat/completions',
        completion_window: '24h',
      }),
    });
    const batchRaw = await batchRes.text();
    if (!batchRes.ok) {
      throw new Error(`OpenAI batch create failed (${batchRes.status}): ${redactSecret(batchRaw.slice(0, 300), cleanKey)}`);
    }
    const created = JSON.parse(batchRaw);
    manifest.inputFileId = uploaded.id;
    manifest.providerBatchId = created.id;
    manifest.status = 'submitted';
  }

  manifest.updatedAt = new Date().toISOString();
  writeJsonAtomic(manifestPath, manifest);
  return { manifest, manifestPath, requestsPath };
}

/**
 * Polls provider batch job status and updates the local manifest atomically.
 */
export async function pollBatchStatus({ manifestPath, apiKey, fetchFn = globalThis.fetch }) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.providerBatchId) {
    throw new Error(`Batch manifest ${manifest.localBatchId} has no providerBatchId (was it dry-run?).`);
  }
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error(`Missing API key for batch status (${manifest.providerId}).`);
  }
  const cleanKey = String(apiKey).trim();

  let url;
  let headers;
  if (manifest.protocol === 'anthropic') {
    url = `${manifest.baseUrl}/messages/batches/${encodeURIComponent(manifest.providerBatchId)}`;
    headers = {
      'x-api-key': cleanKey,
      'anthropic-version': manifest.anthropicVersion ?? '2023-06-01',
    };
  } else {
    url = `${manifest.baseUrl}/batches/${encodeURIComponent(manifest.providerBatchId)}`;
    headers = { Authorization: `Bearer ${cleanKey}` };
  }

  const res = await fetchFn(url, { method: 'GET', headers });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Batch status check failed (${res.status}): ${redactSecret(raw.slice(0, 300), cleanKey)}`);
  }
  const parsed = JSON.parse(raw);

  const mappedStatus = mapProviderBatchStatus(
    manifest.protocol,
    manifest.protocol === 'anthropic' ? parsed.processing_status : parsed.status
  );
  manifest.status = mappedStatus;
  if (manifest.protocol === 'anthropic') {
    manifest.resultsUrl = parsed.results_url ?? manifest.resultsUrl ?? null;
  } else {
    manifest.outputFileId = parsed.output_file_id ?? manifest.outputFileId ?? null;
    manifest.errorFileId = parsed.error_file_id ?? manifest.errorFileId ?? null;
  }
  manifest.updatedAt = new Date().toISOString();
  writeJsonAtomic(manifestPath, manifest);
  return manifest;
}

function extractBatchLinePayload(protocol, lineObj) {
  if (protocol === 'anthropic') {
    if (lineObj?.result?.type !== 'succeeded') {
      return {
        ok: false,
        error: lineObj?.result?.error?.message ?? lineObj?.result?.type ?? 'anthropic_batch_item_failed',
      };
    }
    const msg = lineObj.result.message;
    const contentText =
      msg?.content?.find((b) => b?.type === 'text')?.text ?? msg?.content?.[0]?.text;
    const promptTokens = msg?.usage?.input_tokens ?? 0;
    const completionTokens = msg?.usage?.output_tokens ?? 0;
    const { cachedInputTokens, cacheCreationTokens } = extractCacheTokenUsage('anthropic', msg);
    return {
      ok: true,
      contentText,
      promptTokens,
      completionTokens,
      cachedInputTokens,
      cacheCreationTokens,
    };
  }

  const statusCode = lineObj?.response?.status_code;
  if (statusCode !== 200 || !lineObj?.response?.body) {
    return {
      ok: false,
      error: lineObj?.error?.message ?? `openai_batch_status_${statusCode ?? 'unknown'}`,
    };
  }
  const body = lineObj.response.body;
  const contentText = body?.choices?.[0]?.message?.content;
  const promptTokens = body?.usage?.prompt_tokens ?? 0;
  const completionTokens = body?.usage?.completion_tokens ?? 0;
  const { cachedInputTokens, cacheCreationTokens } = extractCacheTokenUsage(protocol, body);
  return {
    ok: true,
    contentText,
    promptTokens,
    completionTokens,
    cachedInputTokens,
    cacheCreationTokens,
  };
}

/**
 * Downloads (or reads local) batch results and routes every item through
 * QaEngine -> TmStore -> PatchStore -> ReviewQueue + UsageQuotaGuard.
 * Fully idempotent across repeated runs on the same manifest.
 */
export async function ingestBatchResults({
  manifestPath,
  projectRoot,
  pipelineCfg,
  glossaryStore,
  tmStore,
  reviewQueue,
  quotaGuard = null,
  textBaselineSha,
  apiKey = null,
  fetchFn = globalThis.fetch,
  localResultsPath = null,
  acquireLock = true,
}) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const quarantineDir = path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir);
  const lockPath = path.resolve(projectRoot, pipelineCfg.workDirs.translationRoot, 'run.lock');
  const lockRunId = `batch_ingest_${manifest.localBatchId}`;
  let lockAcquired = false;

  if (acquireLock) {
    const lockRes = acquireRunLock(lockPath, { runId: lockRunId, command: 'batch:ingest' });
    lockAcquired = lockRes.acquired;
  }

  try {
    const runDir = path.dirname(manifestPath);
    const resultsPath = path.join(runDir, 'results.jsonl');

  let rawResults;
  if (localResultsPath) {
    rawResults = fs.readFileSync(localResultsPath, 'utf8');
  } else if (fs.existsSync(resultsPath)) {
    rawResults = fs.readFileSync(resultsPath, 'utf8');
  } else {
    if (!apiKey || !String(apiKey).trim()) {
      throw new Error(`Missing API key for downloading batch results (${manifest.providerId}).`);
    }
    const cleanKey = String(apiKey).trim();
    let downloadUrl;
    let headers;
    if (manifest.protocol === 'anthropic') {
      if (!manifest.resultsUrl) {
        throw new Error(`Anthropic batch ${manifest.localBatchId} has no resultsUrl; poll status first.`);
      }
      downloadUrl = manifest.resultsUrl;
      headers = {
        'x-api-key': cleanKey,
        'anthropic-version': manifest.anthropicVersion ?? '2023-06-01',
      };
    } else {
      if (!manifest.outputFileId) {
        throw new Error(`OpenAI batch ${manifest.localBatchId} has no outputFileId; poll status first.`);
      }
      downloadUrl = `${manifest.baseUrl}/files/${encodeURIComponent(manifest.outputFileId)}/content`;
      headers = { Authorization: `Bearer ${cleanKey}` };
    }
    const res = await fetchFn(downloadUrl, { method: 'GET', headers });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Batch results download failed (${res.status}): ${redactSecret(text.slice(0, 300), cleanKey)}`);
    }
    rawResults = text;
    writeTextAtomic(resultsPath, rawResults);
  }

  const aiSchema = JSON.parse(fs.readFileSync(path.join(projectRoot, 'schemas/ai-envelope.schema.json'), 'utf8'));
  const patchSchema = JSON.parse(fs.readFileSync(path.join(projectRoot, 'schemas/translation-patch.schema.json'), 'utf8'));
  const tmSchema = JSON.parse(fs.readFileSync(path.join(projectRoot, 'schemas/tm-record.schema.json'), 'utf8'));
  const reviewSchema = JSON.parse(fs.readFileSync(path.join(projectRoot, 'schemas/review-queue-item.schema.json'), 'utf8'));

  const pkgByCustomId = new Map(manifest.packages.map((p) => [p.customId, p]));
  const ingestedSet = new Set(manifest.ingestedPackageIds ?? []);
  const failedMap = new Map((manifest.failedPackages ?? []).map((f) => [f.packageId, f]));
  const patchShardIds = new Map();
  const getOrRecoverShardPatchIds = (shardName, patchShardPath) => {
    if (patchShardIds.has(shardName)) {
      return patchShardIds.get(shardName);
    }
    const recov = recoverJsonlLog(patchShardPath, { quarantineDir });
    const idSet = new Set(recov.records.map((r) => r.patchId));
    patchShardIds.set(shardName, idSet);
    return idSet;
  };

  const summary = {
    localBatchId: manifest.localBatchId,
    providerBatchId: manifest.providerBatchId,
    ingestedPackages: 0,
    skippedAlreadyIngested: 0,
    failedPackages: 0,
    patchedSlots: 0,
    tmRecorded: 0,
    reviewEnqueued: 0,
    tokenTotals: {
      promptTokens: 0,
      completionTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    },
  };

  const lines = rawResults.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines) {
    const lineObj = JSON.parse(line);
    const pkg = pkgByCustomId.get(lineObj.custom_id);
    if (!pkg) continue;

    if (ingestedSet.has(pkg.packageId)) {
      summary.skippedAlreadyIngested++;
      continue;
    }

    const extracted = extractBatchLinePayload(manifest.protocol, lineObj);
    if (!extracted.ok) {
      summary.failedPackages++;
      failedMap.set(pkg.packageId, { packageId: pkg.packageId, error: extracted.error });
      if (quotaGuard) {
        quotaGuard.recordUsage({
          providerId: manifest.providerId,
          modelId: manifest.modelId,
          packageId: pkg.packageId,
          promptTokens: 0,
          completionTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          executionMode: 'batch',
          batchId: manifest.providerBatchId,
          outcome: 'http_error',
          httpStatus: null,
        });
      }
      continue;
    }

    let parsedPayload;
    try {
      parsedPayload =
        typeof extracted.contentText === 'string'
          ? JSON.parse(stripOptionalJsonFence(extracted.contentText))
          : extracted.contentText;
    } catch {
      summary.failedPackages++;
      failedMap.set(pkg.packageId, { packageId: pkg.packageId, error: 'malformed_json_content' });
      continue;
    }

    const aiResp = {
      schemaVersion: '5a.1.0',
      envelopeType: 'response',
      requestId: pkg.requestId,
      packageId: pkg.packageId,
      packageFingerprint: pkg.packageFingerprint,
      providerId: manifest.providerId,
      modelId: manifest.modelId,
      modelVersion: manifest.modelVersion ?? 'unpinned',
      adapterVersion: manifest.adapterVersion ?? '5a.1.0',
      promptVersion: pkg.promptVersion,
      translations: parsedPayload?.translations ?? [],
      tokenUsage: {
        promptTokens: extracted.promptTokens,
        completionTokens: extracted.completionTokens,
        totalTokens: extracted.promptTokens + extracted.completionTokens,
        cachedInputTokens: extracted.cachedInputTokens,
        cacheCreationTokens: extracted.cacheCreationTokens,
        estimatedCostUsd: 0,
      },
      latencyMs: 0,
    };

    const aiVal = validateAgainstSchema(aiSchema, aiResp);
    if (!aiVal.passed) {
      summary.failedPackages++;
      failedMap.set(pkg.packageId, {
        packageId: pkg.packageId,
        error: `ai_envelope_invalid: ${aiVal.errors.join('; ')}`,
      });
      continue;
    }

    if (quotaGuard) {
      quotaGuard.recordUsage({
        providerId: manifest.providerId,
        modelId: manifest.modelId,
        packageId: pkg.packageId,
        promptTokens: extracted.promptTokens,
        completionTokens: extracted.completionTokens,
        cachedInputTokens: extracted.cachedInputTokens,
        cacheCreationTokens: extracted.cacheCreationTokens,
        executionMode: 'batch',
        batchId: manifest.providerBatchId,
        outcome: 'succeeded',
        httpStatus: 200,
      });
    }

    summary.tokenTotals.promptTokens += extracted.promptTokens;
    summary.tokenTotals.completionTokens += extracted.completionTokens;
    summary.tokenTotals.cachedInputTokens += extracted.cachedInputTokens;
    summary.tokenTotals.cacheCreationTokens += extracted.cacheCreationTokens;

    const trByKey = new Map(aiResp.translations.map((t) => [`${t.entryKey}::${t.field}`, t]));
    const patchShardPath = path.resolve(
      projectRoot,
      pipelineCfg.workDirs.patchesDir,
      pkg.shardName
    );
    const seenPatchIds = getOrRecoverShardPatchIds(pkg.shardName, patchShardPath);

    for (const meta of pkg.itemsMeta ?? []) {
      const tr = trByKey.get(`${meta.entryKey}::${meta.field}`);
      if (!tr) continue;

      const patchId = `pat_${sha256Upper(`${meta.entryKey}|${meta.field}|${meta.entryFingerprint}`).slice(0, 16)}`;
      if (seenPatchIds.has(patchId)) {
        continue;
      }

      const qa = runPostAiQa({
        item: { entryKey: meta.entryKey, field: meta.field, sourceText: meta.sourceText },
        candidateTranslation: tr.translation,
        rawModelConfidence: tr.rawModelConfidence,
        uncertaintyReason: tr.uncertaintyReason,
        contextBundle: meta.bundle,
        glossaryHits: meta.glossaryHits ?? [],
        pipelineCfg,
        qaAttempt: pipelineCfg.retryPolicy?.maxQaRetries ?? 2,
        rejectedHashes: meta.rejectedHashes ?? null,
      });

      let reviewId = null;
      let patchStatus = 'qa_passed';
      if (qa.routingDecision === 'route_human_review' || qa.routingDecision === 'retry_with_feedback') {
        patchStatus = 'needs_human_review';
        const rev = enqueueReviewItem({
          queue: reviewQueue,
          reviewSchema,
          priority: qa.reviewPriority ?? 'P2_HIGH_VISIBILITY',
          reasonCode: qa.findings[0]?.code ?? String(qa.contextConfidence ?? 'BATCH_QA').toUpperCase(),
          entryKey: meta.entryKey,
          field: meta.field,
          category: meta.category,
          sourceText: meta.sourceText,
          contextBundleRef: `${pkg.shardName}#${meta.entryKey}`,
          glossaryHits: (meta.glossaryHits ?? []).map((g) => g.termId),
          qaFindings: qa.findings,
          entryFingerprint: meta.entryFingerprint,
          candidateTranslation: tr.translation,
          qaErrors: qa.findings.filter((f) => f.severity === 'error').map((f) => f.message),
        });
        reviewId = rev.reviewId;
        summary.reviewEnqueued++;
      } else if (shouldSampleForP3(meta.entryKey, meta.category, pipelineCfg.p3SamplingRates)) {
        const rev = enqueueReviewItem({
          queue: reviewQueue,
          reviewSchema,
          priority: 'P3_QA_SAMPLING',
          reasonCode: 'P3_DETERMINISTIC_SAMPLE',
          entryKey: meta.entryKey,
          field: meta.field,
          category: meta.category,
          sourceText: meta.sourceText,
          contextBundleRef: `${pkg.shardName}#${meta.entryKey}`,
          glossaryHits: (meta.glossaryHits ?? []).map((g) => g.termId),
          qaFindings: qa.findings,
          entryFingerprint: meta.entryFingerprint,
          candidateTranslation: tr.translation,
        });
        reviewId = rev.reviewId;
        summary.reviewEnqueued++;
      }

      if (qa.hardGatePassed && patchStatus === 'qa_passed') {
        recordTmEntry({
          store: tmStore,
          tmSchema,
          entry: {
            entryKey: meta.entryKey,
            field: meta.field,
            sourceText: meta.sourceText,
            targetText: tr.translation,
            category: meta.category,
            reusePolicy:
              meta.bundle.kind === 'onscreen' ? 'safe_exact_auto_reuse' : 'reference_hint_only',
            origin: 'ai_qa_passed',
            humanApproved: false,
            sourceBaselineSha256: textBaselineSha,
            speakerActorName: meta.bundle.sceneContext?.speakerActorName ?? null,
            addresseeActorName: meta.bundle.sceneContext?.addresseeActorName ?? null,
            sceneFamily: meta.bundle.sceneContext?.selectedSceneFamily ?? null,
            playerGenderTarget: meta.bundle.sceneContext?.playerGenderTarget ?? null,
            glossaryVersion: glossaryStore.glossaryVersion,
            entryFingerprint: meta.entryFingerprint,
          },
        });
        summary.tmRecorded++;
      }

      const patchRec = {
        schemaVersion: '4b.1.0',
        patchId,
        entryKey: meta.entryKey,
        archive: meta.bundle.archive,
        depotPath: meta.bundle.depotPath,
        entryId: meta.bundle.entryId,
        secondaryKey: meta.bundle.secondaryKey ?? null,
        field: meta.field,
        expectedOldSha256: meta.expectedOldSha256,
        newValue: tr.translation || meta.sourceText,
        status: patchStatus,
        contextConfidence: meta.bundle.contextConfidence,
        qaFlags: qa.findings.map((f) => f.code),
        qaScore: qa.qaScore,
        rawModelConfidence: qa.rawModelConfidence,
        uncertaintyReason: qa.uncertaintyReason,
        entryFingerprint: meta.entryFingerprint,
        packageFingerprint: pkg.packageFingerprint,
        promptVersion: pkg.promptVersion,
        glossaryVersion: glossaryStore.glossaryVersion,
        adapterVersion: manifest.adapterVersion ?? '5a.1.0',
        qaPolicyVersion: pipelineCfg.versions.qaPolicyVersion,
        contextBundleRef: `${pkg.shardName}#${meta.entryKey}`,
        reviewId,
        sourceBaselineSha256: textBaselineSha,
        modelId: manifest.modelId,
        updatedAt: new Date().toISOString(),
      };
      const pVal = validateAgainstSchema(patchSchema, patchRec);
      if (!pVal.passed) {
        throw new Error(`Batch patch schema error: ${pVal.errors.join('; ')}`);
      }
      appendJsonlChecked(patchShardPath, patchRec);
      seenPatchIds.add(patchId);
      summary.patchedSlots++;
    }

    ingestedSet.add(pkg.packageId);
    failedMap.delete(pkg.packageId);
    summary.ingestedPackages++;
    manifest.ingestedPackageIds = [...ingestedSet];
    manifest.failedPackages = [...failedMap.values()];
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomic(manifestPath, manifest);
  }

    manifest.status =
      manifest.failedPackages.length === 0 && ingestedSet.size === manifest.packages.length
        ? 'ingested'
        : 'partially_ingested';
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomic(manifestPath, manifest);
    return summary;
  } finally {
    if (lockAcquired) {
      releaseRunLock(lockPath, lockRunId);
    }
  }
}
