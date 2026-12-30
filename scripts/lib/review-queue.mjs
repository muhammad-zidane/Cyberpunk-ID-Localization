import fs from 'node:fs';
import path from 'node:path';
import { validateAgainstSchema } from './schema-validator.mjs';
import {
  appendJsonlChecked,
  loadIncrementalJsonl,
  sha256Upper,
  appendAuditEvent,
  writeJsonAtomic,
} from './translation-storage.mjs';
import { validateTier1StructuralGate } from './qa-engine.mjs';
import { recordTmEntry } from './tm-store.mjs';

/**
 * Deterministic P3 human audit sampling based on SHA-256(entryKey).
 * Default 1% (0.01), configurable per category.
 */
export function shouldSampleForP3(entryKey, category, p3SamplingRates = { default: 0.01, overrides: {} }) {
  const rate = p3SamplingRates?.overrides?.[category] ?? p3SamplingRates?.default ?? 0.01;
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const hex = sha256Upper(entryKey).slice(0, 8);
  const bucket = Number.parseInt(hex, 16) % 10000;
  return bucket < Math.round(rate * 10000);
}

export function loadReviewQueue({ queuePath, decisionsPath, quarantineDir = null, reviewSchema = null } = {}) {
  const qRes = loadIncrementalJsonl({
    filePath: queuePath,
    sidecarPath: `${queuePath}.cache.gz`,
    quarantineDir,
    initState: () => [],
    applyRecord: (items, item) => {
      if (reviewSchema) {
        const val = validateAgainstSchema(reviewSchema, item);
        if (!val.passed) throw new Error(`Invalid review item ${item.reviewId}: ${val.errors.join('; ')}`);
      }
      items.push(item);
    },
    serializeState: (items) => items,
    deserializeState: (raw) => (Array.isArray(raw) ? raw : []),
  });
  const dRes = loadIncrementalJsonl({
    filePath: decisionsPath,
    sidecarPath: `${decisionsPath}.cache.gz`,
    quarantineDir,
    initState: () => new Map(),
    applyRecord: (decisionByReviewId, d) => {
      decisionByReviewId.set(d.reviewId, d);
    },
    serializeState: (m) => [...m.entries()],
    deserializeState: (raw) => new Map(raw ?? []),
  });
  return {
    queuePath,
    decisionsPath,
    items: qRes.state,
    decisionByReviewId: dRes.state,
  };
}

export function enqueueReviewItem({
  queue,
  reviewSchema = null,
  priority,
  reasonCode,
  entryKey,
  field = 'femaleVariant',
  category,
  sourceText,
  contextBundleRef,
  contextSummary = null,
  glossaryHits = [],
  qaFindings = [],
  entryFingerprint = null,
  candidateTranslation = null,
  qaErrors = [],
}) {
  const item = {
    schemaVersion: '4b.1.0',
    reviewId: `rev_${sha256Upper(`${entryKey}|${field}|${priority}|${queue.items.length}`).slice(0, 16)}`,
    priority,
    reasonCode,
    entryKey,
    field,
    category,
    sourceText,
    contextBundleRef,
    contextSummary,
    glossaryHits,
    qaFindings,
    entryFingerprint,
    candidateTranslation,
    qaErrors,
    status: 'pending',
    decision: null,
    revisionHistory: [],
    reviewerNote: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  };

  if (reviewSchema) {
    const val = validateAgainstSchema(reviewSchema, item);
    if (!val.passed) throw new Error(`Review item schema error: ${val.errors.join('; ')}`);
  }

  const persisted = appendJsonlChecked(queue.queuePath, item);
  queue.items.push(persisted);
  return persisted;
}

/**
 * Records a human reviewer decision permanently and promotes approved/edited
 * translations to TM (human_override) AFTER enforcing Tier 1 Hard Structural Gate.
 */
export function recordReviewDecision({
  queue,
  tmStore,
  tmSchema = null,
  auditPath = null,
  reviewId,
  action, // 'approved' | 'edited' | 'rejected' | 'keep_english'
  finalTranslation = null,
  reviewer = 'human_reviewer',
  note = null,
  sourceBaselineSha256 = null,
  glossaryVersion = null,
}) {
  const item = queue.items.find((i) => i.reviewId === reviewId);
  if (!item) {
    throw new Error(`Review item "${reviewId}" not found.`);
  }

  let resolvedText = null;
  if (action === 'approved') resolvedText = item.candidateTranslation;
  else if (action === 'edited') resolvedText = finalTranslation;
  else if (action === 'keep_english') resolvedText = item.sourceText;

  if (action !== 'rejected') {
    const tier1 = validateTier1StructuralGate({
      sourceText: item.sourceText,
      candidateText: resolvedText,
    });
    if (!tier1.passed) {
      throw new Error(
        `Human decision "${action}" rejected by Tier 1 Hard Structural Gate: ${tier1.errors.join('; ')}`
      );
    }
  }

  const now = new Date().toISOString();
  const decisionRecord = {
    schemaVersion: '4b.1.0',
    reviewId,
    entryKey: item.entryKey,
    field: item.field ?? 'femaleVariant',
    action,
    finalTranslation: resolvedText,
    reviewer,
    note,
    decidedAt: now,
  };

  const persistedDecision = appendJsonlChecked(queue.decisionsPath, decisionRecord);
  queue.decisionByReviewId.set(reviewId, persistedDecision);

  let tmRecord = null;
  if (action !== 'rejected' && tmStore) {
    tmRecord = recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: item.entryKey,
        field: item.field ?? 'femaleVariant',
        sourceText: item.sourceText,
        targetText: resolvedText,
        category: item.category ?? 'unknown',
        reusePolicy: 'reference_hint_only',
        origin: 'human_override',
        humanApproved: true,
        sourceBaselineSha256,
        glossaryVersion,
        entryFingerprint: item.entryFingerprint ?? null,
        updatedAt: now,
      },
    });
  }

  if (auditPath) {
    appendAuditEvent(auditPath, {
      eventType: 'human_review_decision',
      entryKey: item.entryKey,
      field: item.field ?? 'femaleVariant',
      entryFingerprint: item.entryFingerprint ?? null,
      detail: { reviewId, action, reviewer, tmId: tmRecord?.tmId ?? null },
    });
  }

  return { decision: persistedDecision, tmRecord };
}

export function listPendingReviewItems(queue, { priority = null, cluster = null, excludedReviewIds = null } = {}) {
  return queue.items.filter((it) => {
    if (queue.decisionByReviewId.has(it.reviewId)) return false;
    if (excludedReviewIds && excludedReviewIds.has(it.reviewId)) return false;
    if (priority && it.priority !== priority) return false;
    if (cluster && it.reasonCode !== cluster && !String(it.reasonCode ?? '').includes(cluster)) {
      return false;
    }
    return true;
  });
}

/**
 * Builds an absolute rejection-memory index from decisions.jsonl.
 */
export function buildRejectionIndex(decisions = [], queueItems = []) {
  const candidateByReviewId = new Map(queueItems.map((it) => [it.reviewId, it.candidateTranslation]));
  const index = new Map();
  for (const d of decisions) {
    if (d.action !== 'rejected') continue;
    const slotKey = `${d.entryKey}::${d.field ?? 'femaleVariant'}`;
    if (!index.has(slotKey)) {
      index.set(slotKey, { rejectedHashes: new Set(), latestNote: null, count: 0 });
    }
    const rec = index.get(slotKey);
    const rejText = d.finalTranslation ?? candidateByReviewId.get(d.reviewId) ?? null;
    if (typeof rejText === 'string' && rejText.length > 0) {
      rec.rejectedHashes.add(sha256Upper(rejText));
    }
    if (d.note) rec.latestNote = d.note;
    rec.count++;
  }
  return index;
}

export function exportReviewBatch({
  queue,
  priority = null,
  cluster = null,
  limit = 200,
  outPath = null,
  excludedReviewIds = null,
}) {
  const allPending = listPendingReviewItems(queue, { priority, cluster });
  const eligible = excludedReviewIds
    ? allPending.filter((it) => !excludedReviewIds.has(it.reviewId))
    : allPending;
  const pending = eligible.slice(0, limit);
  const batch = {
    schemaVersion: '5a.1.0',
    exportedAt: new Date().toISOString(),
    count: pending.length,
    deferredExcluded: allPending.length - eligible.length,
    items: pending.map((it) => ({
      reviewId: it.reviewId,
      priority: it.priority,
      reasonCode: it.reasonCode,
      entryKey: it.entryKey,
      field: it.field ?? 'femaleVariant',
      category: it.category ?? null,
      sourceText: it.sourceText,
      candidateTranslation: it.candidateTranslation,
      qaFindings: it.qaFindings ?? [],
      action: '',
      finalTranslation: '',
      note: '',
    })),
  };
  if (outPath) {
    writeJsonAtomic(outPath, batch);
  }
  return batch;
}

export function importReviewBatch({
  queue,
  tmStore,
  tmSchema = null,
  auditPath = null,
  inputPath,
  sourceBaselineSha256 = null,
  glossaryVersion = null,
  reviewer = 'batch_reviewer',
}) {
  const doc = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const rows = Array.isArray(doc?.items) ? doc.items : [];
  let applied = 0;
  let skippedUnfilled = 0;

  for (const row of rows) {
    const act = String(row?.action ?? '').trim();
    if (!act) {
      skippedUnfilled++;
      continue;
    }
    recordReviewDecision({
      queue,
      tmStore,
      tmSchema,
      auditPath,
      reviewId: row.reviewId,
      action: act,
      finalTranslation: row.finalTranslation || null,
      reviewer: row.reviewer || reviewer,
      note: row.note || null,
      sourceBaselineSha256,
      glossaryVersion,
    });
    applied++;
  }
  return { applied, skippedUnfilled, totalRows: rows.length };
}

/**
 * Enqueues sanitized local candidates for human review.
 * Only rows whose validation.status is 'pass' are imported; duplicates by
 * entryKey::field are skipped. dryRun validates and counts without writing.
 */
export function enqueueLocalCandidates({
  queue,
  reviewSchema = null,
  inputPath,
  priority = 'P2_HIGH_VISIBILITY',
  reasonCode = 'LOCAL_IMPORT',
  contextPrefix = 'local_import',
  dryRun = false,
}) {
  const rows = fs
    .readFileSync(inputPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

  const existingSlots = new Set(
    queue.items.map((item) => `${item.entryKey}::${item.field ?? 'femaleVariant'}`)
  );
  let imported = 0;
  let skippedExisting = 0;
  let skippedNotPass = 0;
  let skippedInvalid = 0;
  const reviewIds = [];

  for (const row of rows) {
    if ((row?.validation?.status ?? 'fail') !== 'pass') {
      skippedNotPass++;
      continue;
    }
    const entryKey = row.entryKey;
    const field = row.field ?? 'femaleVariant';
    const sourceText = row.sourceText;
    const candidateTranslation = row.sanitizedOutput ?? row.modelOutput ?? null;
    if (
      !entryKey ||
      !sourceText ||
      typeof candidateTranslation !== 'string' ||
      !candidateTranslation.trim()
    ) {
      skippedInvalid++;
      continue;
    }

    const slot = `${entryKey}::${field}`;
    if (existingSlots.has(slot)) {
      skippedExisting++;
      continue;
    }

    const item = {
      schemaVersion: '4b.1.0',
      reviewId: `rev_${sha256Upper(`${entryKey}|${field}|${priority}|${queue.items.length + imported}`).slice(0, 16)}`,
      priority,
      reasonCode,
      entryKey,
      field,
      category: row.category ?? 'unknown',
      sourceText,
      contextBundleRef: `${contextPrefix}#${entryKey}`,
      contextSummary: null,
      glossaryHits: (row.terms ?? []).map((term) => term.termId),
      qaFindings: (row.validation?.flags ?? []).map((code) => ({ code, severity: 'warning' })),
      entryFingerprint: null,
      candidateTranslation,
      qaErrors: [],
      status: 'pending',
      decision: null,
      revisionHistory: [],
      reviewerNote: null,
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };

    if (reviewSchema) {
      const validation = validateAgainstSchema(reviewSchema, item);
      if (!validation.passed) {
        skippedInvalid++;
        continue;
      }
    }

    existingSlots.add(slot);
    if (!dryRun) {
      const persisted = appendJsonlChecked(queue.queuePath, item);
      queue.items.push(persisted);
    }
    reviewIds.push(item.reviewId);
    imported++;
  }

  return {
    totalRows: rows.length,
    imported,
    skippedExisting,
    skippedNotPass,
    skippedInvalid,
    dryRun,
    reviewIds,
  };
}
