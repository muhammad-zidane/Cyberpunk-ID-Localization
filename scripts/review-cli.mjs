import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { loadGlossaryStore } from './lib/glossary-store.mjs';
import { sha256Upper, writeTextAtomic, appendAuditEvent } from './lib/translation-storage.mjs';
import {
  loadReviewQueue,
  listPendingReviewItems,
  enqueueReviewItem,
  recordReviewDecision,
  exportReviewBatch,
  importReviewBatch,
  enqueueLocalCandidates,
} from './lib/review-queue.mjs';
import { loadTmStore } from './lib/tm-store.mjs';

const __filename = fileURLToPath(import.meta.url);

// Must match RESOLVED_PATCH_STATUSES in translation-orchestrator.mjs.
const RESOLVED_PATCH_STATUSES = new Set(['qa_passed', 'human_approved', 'keep_english']);

function slotKey(record) {
  return `${record.entryKey}|${record.field ?? 'femaleVariant'}`;
}

async function* streamJsonl(filePath) {
  const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) yield line;
  }
}

function normalizeDepotPath(value) {
  return String(value).replaceAll('/', '\\').replace(/^\\+/, '').toLowerCase();
}

function splitEntryKey(entryKey) {
  const parts = String(entryKey).split('::');
  if (parts.length < 4) throw new Error(`Invalid entryKey: ${entryKey}`);
  const index = Number(parts[parts.length - 1]);
  return {
    archive: parts[0],
    depotPath: parts.slice(1, -2).join('::'),
    entryId: parts[parts.length - 2],
    index,
  };
}

function loadInventoryPairLookup(projectRoot) {
  const pathsCfg = loadPathsConfig({ requireGameRoot: false, projectRoot });
  const invRoot = path.resolve(projectRoot, pathsCfg.workDirs.inventoryJson);
  const reportsRoot = path.resolve(projectRoot, pathsCfg.workDirs.inventoryReports);
  const pairLookup = new Map();
  const extractionPath = path.join(pathsCfg.workDirs.reports, 'inventory-extraction.json');
  const extraction = JSON.parse(fs.readFileSync(path.resolve(projectRoot, extractionPath), 'utf8'));
  for (const [archive, info] of Object.entries(extraction.archives ?? {})) {
    for (const pair of info.pairedEntries ?? []) {
      pairLookup.set(`${archive}::${normalizeDepotPath(pair.archiveEntry)}`, {
        absPath: path.join(invRoot, archive, pair.jsonRelativePath),
      });
    }
  }
  const fileInvPath = path.join(reportsRoot, 'file-inventory.json');
  if (fs.existsSync(fileInvPath)) {
    const fileInv = JSON.parse(fs.readFileSync(fileInvPath, 'utf8'));
    for (const file of fileInv.files ?? []) {
      if (!file.jsonRelativePath) continue;
      pairLookup.set(`${file.archive}::${normalizeDepotPath(file.resolvedPath)}`, {
        absPath: path.join(invRoot, file.archive, file.jsonRelativePath),
      });
    }
  }
  return pairLookup;
}

function readSourceText(projectRoot, entryKey, field) {
  const { archive, depotPath, entryId, index } = splitEntryKey(entryKey);
  const pairLookup = loadInventoryPairLookup(projectRoot);
  const pair = pairLookup.get(`${archive}::${normalizeDepotPath(depotPath)}`);
  if (!pair || !fs.existsSync(pair.absPath)) throw new Error(`Inventory source not found for ${entryKey}`);
  const doc = JSON.parse(fs.readFileSync(pair.absPath, 'utf8'));
  const rootType = doc?.Data?.RootChunk?.root?.Data?.$type;
  const entries = doc?.Data?.RootChunk?.root?.Data?.entries;
  const entry = entries?.[index];
  if (!entry) throw new Error(`Entry index ${index} out of bounds for ${entryKey}`);
  const actualId = String(rootType === 'localizationPersistenceOnScreenEntries' ? entry.primaryKey : entry.stringId);
  if (actualId !== String(entryId)) throw new Error(`Entry ID mismatch for ${entryKey}`);
  const value = entry[field];
  if (typeof value !== 'string') throw new Error(`Non-string ${field} for ${entryKey}`);
  return value;
}

async function findBundleForEntry(projectRoot, entryKey) {
  const contextCfg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config', 'context-sources.json'), 'utf8'));
  const bundlesDir = path.resolve(projectRoot, contextCfg.workDirs.contextBundles);
  if (!fs.existsSync(bundlesDir)) return null;
  for (const name of fs.readdirSync(bundlesDir).filter((n) => n.endsWith('.jsonl'))) {
    for await (const line of streamJsonl(path.join(bundlesDir, name))) {
      const bundle = JSON.parse(line);
      if (bundle.entryKey === entryKey) return { bundle, ref: `${name}#${entryKey}` };
    }
  }
  return null;
}

async function findBestPatchForSlot(projectRoot, pipelineCfg, entryKey, field) {
  const patchesDir = path.resolve(projectRoot, pipelineCfg.workDirs.patchesDir);
  if (!fs.existsSync(patchesDir)) return null;
  const matches = [];
  for (const name of fs.readdirSync(patchesDir).filter((n) => n.endsWith('.jsonl'))) {
    for await (const line of streamJsonl(path.join(patchesDir, name))) {
      const patch = JSON.parse(line);
      if (patch.entryKey === entryKey && (patch.field ?? 'femaleVariant') === field) matches.push(patch);
    }
  }
  matches.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return matches.find((p) => RESOLVED_PATCH_STATUSES.has(p.status)) ?? matches[0] ?? null;
}

async function enqueueSlotForReview({ queue, reviewSchema, projectRoot, pipelineCfg, entryKey, field, priority, reasonCode }) {
  const existing = queue.items.find(
    (item) => item.entryKey === entryKey && (item.field ?? 'femaleVariant') === field
  );
  if (existing) return { reviewId: existing.reviewId, alreadyExists: true };

  const bundleInfo = await findBundleForEntry(projectRoot, entryKey);
  const patch = await findBestPatchForSlot(projectRoot, pipelineCfg, entryKey, field);
  const item = enqueueReviewItem({
    queue,
    reviewSchema,
    priority,
    reasonCode,
    entryKey,
    field,
    category: bundleInfo?.bundle?.category ?? 'unknown',
    sourceText: readSourceText(projectRoot, entryKey, field),
    contextBundleRef: bundleInfo?.ref ?? `manual_enqueue#${entryKey}`,
    contextSummary: null,
    glossaryHits: [],
    qaFindings: [],
    entryFingerprint: patch?.entryFingerprint ?? null,
    candidateTranslation: patch?.newValue ?? null,
    qaErrors: [],
  });
  return { reviewId: item.reviewId, alreadyExists: false, candidateTranslation: item.candidateTranslation };
}

async function pruneReviewQueue({ queue, projectRoot, pipelineCfg, queuePath, reviewsDir, auditPath, reviewSchema, apply }) {
  const lockPath = path.join(path.resolve(projectRoot, pipelineCfg.workDirs.translationRoot), 'run.lock');
  if (fs.existsSync(lockPath)) throw new Error(`Active run lock present: ${lockPath}`);

  const decidedSlots = new Set();
  for (const decision of queue.decisionByReviewId.values()) decidedSlots.add(slotKey(decision));

  const pendingBySlot = new Map();
  for (const item of queue.items) {
    if (queue.decisionByReviewId.has(item.reviewId)) continue;
    const key = slotKey(item);
    if (!pendingBySlot.has(key)) pendingBySlot.set(key, []);
    pendingBySlot.get(key).push(item);
  }

  const resolvedPatchSlots = new Set();
  const patchesDir = path.resolve(projectRoot, pipelineCfg.workDirs.patchesDir);
  if (fs.existsSync(patchesDir)) {
    for (const name of fs.readdirSync(patchesDir).filter((n) => n.endsWith('.jsonl'))) {
      for await (const line of streamJsonl(path.join(patchesDir, name))) {
        let patch;
        try {
          patch = JSON.parse(line);
        } catch {
          continue;
        }
        if (!patch?.entryKey || !RESOLVED_PATCH_STATUSES.has(patch.status)) continue;
        const key = slotKey(patch);
        if (pendingBySlot.has(key)) resolvedPatchSlots.add(key);
      }
    }
  }

  const dropIds = new Set();
  const keptUnresolvedIds = [];
  let prunedResolvedByDecision = 0;
  let prunedResolvedByPatch = 0;
  let prunedDuplicateRetries = 0;

  for (const [key, items] of pendingBySlot) {
    if (decidedSlots.has(key) || resolvedPatchSlots.has(key)) {
      for (const item of items) dropIds.add(item.reviewId);
      if (decidedSlots.has(key)) prunedResolvedByDecision += items.length;
      else prunedResolvedByPatch += items.length;
      continue;
    }
    const ordered = items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => String(a.item.createdAt).localeCompare(String(b.item.createdAt)) || a.index - b.index);
    const keep = ordered[ordered.length - 1].item;
    keptUnresolvedIds.push(keep.reviewId);
    for (const { item } of ordered) {
      if (item.reviewId !== keep.reviewId) dropIds.add(item.reviewId);
    }
    prunedDuplicateRetries += ordered.length - 1;
  }

  const raw = fs.readFileSync(queuePath, 'utf8');
  const retainedLines = raw
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .filter((line) => !dropIds.has(JSON.parse(line).reviewId));
  const summary = {
    dryRun: !apply,
    queueItemsBefore: queue.items.length,
    pendingItemsBefore: queue.items.length - queue.decisionByReviewId.size,
    pendingSlotsBefore: pendingBySlot.size,
    resolvedByDecisionSlots: [...pendingBySlot.keys()].filter((k) => decidedSlots.has(k)).length,
    resolvedByPatchSlots: [...pendingBySlot.keys()].filter((k) => !decidedSlots.has(k) && resolvedPatchSlots.has(k)).length,
    prunedResolvedByDecision,
    prunedResolvedByPatch,
    prunedDuplicateRetries,
    keptUnresolvedSlots: keptUnresolvedIds.length,
    queueItemsAfter: retainedLines.length,
    pendingItemsAfter: keptUnresolvedIds.length,
  };

  if (!apply) return summary;

  const backupDir = path.join(reviewsDir, 'archive');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `review-queue.${stamp}.jsonl`);
  fs.copyFileSync(queuePath, backupPath);
  writeTextAtomic(queuePath, retainedLines.join('\n') + (retainedLines.length ? '\n' : ''));

  const reloaded = loadReviewQueue({
    queuePath,
    decisionsPath: path.join(reviewsDir, 'decisions.jsonl'),
    quarantineDir: path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir),
    reviewSchema,
  });
  const reloadedPending = listPendingReviewItems(reloaded).length;
  if (reloaded.items.length !== retainedLines.length || reloadedPending !== keptUnresolvedIds.length) {
    throw new Error(
      `Prune verification failed: items=${reloaded.items.length}/${retainedLines.length}, pending=${reloadedPending}/${keptUnresolvedIds.length}`
    );
  }

  appendAuditEvent(auditPath, {
    eventType: 'review_queue_pruned',
    detail: {
      ...summary,
      dryRun: false,
      backupPath: path.relative(projectRoot, backupPath),
      queueSha256Before: sha256Upper(raw),
      queueSha256After: sha256Upper(fs.readFileSync(queuePath, 'utf8')),
    },
  });

  return {
    ...summary,
    dryRun: false,
    backupPath,
    verification: { reloadedItems: reloaded.items.length, reloadedPending },
  };
}

function resolveActiveMetadata(projectRoot, pipelineCfg) {
  let sourceBaselineSha256 = null;
  try {
    const cfg = loadPathsConfig({ requireGameRoot: false, projectRoot });
    const shPath = path.join(projectRoot, cfg.workDirs.reports, 'source-hashes.json');
    if (fs.existsSync(shPath)) {
      const shDoc = JSON.parse(fs.readFileSync(shPath, 'utf8'));
      const archives = shDoc?.baseline?.archives ?? {};
      const joined = Object.values(archives)
        .map((a) => a.sha256)
        .filter(Boolean)
        .sort()
        .join(':');
      if (joined) sourceBaselineSha256 = sha256Upper(joined);
    }
  } catch {
    sourceBaselineSha256 = null;
  }

  let glossaryVersion = null;
  try {
    const glossarySchema = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'schemas', 'glossary.schema.json'), 'utf8')
    );
    const gs = loadGlossaryStore(path.resolve(projectRoot, pipelineCfg.glossaryPath), glossarySchema);
    glossaryVersion = gs.glossaryVersion;
  } catch {
    glossaryVersion = null;
  }

  return { sourceBaselineSha256, glossaryVersion };
}

async function main() {
  const argv = process.argv.slice(2);
  let projectRoot = PROJECT_ROOT;
  let doList = false;
  let doPrune = false;
  let applyPrune = false;
  let enqueueSlotKey = null;
  let field = 'femaleVariant';
  let reasonCode = 'HUMAN_RECOVERY_STALE_GLOSSARY';
  let priority = null;
  let cluster = null;
  let limit = 200;
  let decideId = null;
  let action = null;
  let text = null;
  let note = null;
  let exportPath = null;
  let importPath = null;
  let enqueueLocalPath = null;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else if (a === '--list') doList = true;
    else if (a === '--prune') doPrune = true;
    else if (a === '--apply') applyPrune = true;
    else if (a === '--enqueue-slot' && argv[i + 1]) enqueueSlotKey = argv[++i];
    else if (a === '--field' && argv[i + 1]) field = argv[++i];
    else if (a === '--reason' && argv[i + 1]) reasonCode = argv[++i];
    else if (a === '--priority' && argv[i + 1]) priority = argv[++i];
    else if (a === '--cluster' && argv[i + 1]) cluster = argv[++i];
    else if (a === '--limit' && argv[i + 1]) limit = Number.parseInt(argv[++i], 10);
    else if (a === '--decide' && argv[i + 1]) decideId = argv[++i];
    else if (a === '--action' && argv[i + 1]) action = argv[++i];
    else if (a === '--text' && argv[i + 1]) text = argv[++i];
    else if (a === '--note' && argv[i + 1]) note = argv[++i];
    else if (a === '--export' && argv[i + 1]) exportPath = path.resolve(argv[++i]);
    else if (a === '--import' && argv[i + 1]) importPath = path.resolve(argv[++i]);
    else if (a === '--enqueue-local' && argv[i + 1]) enqueueLocalPath = path.resolve(argv[++i]);
    else if (a === '--dry-run') dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }

  const pipelineCfg = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'config', 'translation-pipeline.json'), 'utf8')
  );
  const reviewsDir = path.resolve(projectRoot, pipelineCfg.workDirs.reviewsDir);
  const tmDir = path.resolve(projectRoot, pipelineCfg.workDirs.tmDir);
  const quarantineDir = path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir);
  const auditPath = path.join(path.resolve(projectRoot, pipelineCfg.workDirs.auditDir), 'audit-log.jsonl');

  const reviewSchema = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'schemas', 'review-queue-item.schema.json'), 'utf8')
  );
  const tmSchema = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'schemas', 'tm-record.schema.json'), 'utf8')
  );

  const queue = loadReviewQueue({
    queuePath: path.join(reviewsDir, 'review-queue.jsonl'),
    decisionsPath: path.join(reviewsDir, 'decisions.jsonl'),
    quarantineDir,
    reviewSchema,
  });

  if (applyPrune && !doPrune) throw new Error('--apply requires --prune');

  if (doPrune) {
    const result = await pruneReviewQueue({
      queue,
      projectRoot,
      pipelineCfg,
      queuePath: queue.queuePath,
      reviewsDir,
      auditPath,
      reviewSchema,
      apply: applyPrune,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (enqueueSlotKey) {
    const result = await enqueueSlotForReview({
      queue,
      reviewSchema,
      projectRoot,
      pipelineCfg,
      entryKey: enqueueSlotKey,
      field,
      priority: priority ?? 'P2_HIGH_VISIBILITY',
      reasonCode,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (exportPath) {
    const deferredPath = path.join(projectRoot, 'work', 'reports', 'translation', 'review-deferred.json');
    let excludedReviewIds = null;
    if (fs.existsSync(deferredPath)) {
      const doc = JSON.parse(fs.readFileSync(deferredPath, 'utf8'));
      const rows = Array.isArray(doc) ? doc : (doc.items ?? []);
      excludedReviewIds = new Set(rows.map((r) => (typeof r === 'string' ? r : r.reviewId)).filter(Boolean));
    }
    const batch = exportReviewBatch({ queue, priority, cluster, limit, outPath: exportPath, excludedReviewIds });
    console.log(JSON.stringify({ exportedCount: batch.count, deferredExcluded: batch.deferredExcluded ?? 0, outPath: exportPath }, null, 2));
    return;
  }

  if (enqueueLocalPath) {
    const result = enqueueLocalCandidates({
      queue,
      reviewSchema,
      inputPath: enqueueLocalPath,
      priority: priority ?? 'P2_HIGH_VISIBILITY',
      dryRun,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (importPath) {
    const tmStore = loadTmStore({
      ledgerPath: path.join(tmDir, 'tm-ledger.jsonl'),
      quarantineDir,
      tmSchema,
    });
    const meta = resolveActiveMetadata(projectRoot, pipelineCfg);
    const res = importReviewBatch({
      queue,
      tmStore,
      tmSchema,
      auditPath,
      inputPath: importPath,
      sourceBaselineSha256: meta.sourceBaselineSha256,
      glossaryVersion: meta.glossaryVersion,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (decideId) {
    if (!action) throw new Error('Specify --action <approved|edited|rejected|keep_english>');
    const tmStore = loadTmStore({
      ledgerPath: path.join(tmDir, 'tm-ledger.jsonl'),
      quarantineDir,
      tmSchema,
    });
    const meta = resolveActiveMetadata(projectRoot, pipelineCfg);
    const res = recordReviewDecision({
      queue,
      tmStore,
      tmSchema,
      auditPath,
      reviewId: decideId,
      action,
      finalTranslation: text,
      note,
      sourceBaselineSha256: meta.sourceBaselineSha256,
      glossaryVersion: meta.glossaryVersion,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (doList || !decideId) {
    const pending = listPendingReviewItems(queue, { priority, cluster });
    console.log(JSON.stringify({ pendingCount: pending.length, items: pending.slice(0, limit) }, null, 2));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
