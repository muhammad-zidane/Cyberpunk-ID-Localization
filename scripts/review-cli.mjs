import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { loadGlossaryStore } from './lib/glossary-store.mjs';
import { sha256Upper } from './lib/translation-storage.mjs';
import {
  loadReviewQueue,
  listPendingReviewItems,
  recordReviewDecision,
  exportReviewBatch,
  importReviewBatch,
} from './lib/review-queue.mjs';
import { loadTmStore } from './lib/tm-store.mjs';

const __filename = fileURLToPath(import.meta.url);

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

function main() {
  const argv = process.argv.slice(2);
  let projectRoot = PROJECT_ROOT;
  let doList = false;
  let priority = null;
  let cluster = null;
  let limit = 200;
  let decideId = null;
  let action = null;
  let text = null;
  let note = null;
  let exportPath = null;
  let importPath = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else if (a === '--list') doList = true;
    else if (a === '--priority' && argv[i + 1]) priority = argv[++i];
    else if (a === '--cluster' && argv[i + 1]) cluster = argv[++i];
    else if (a === '--limit' && argv[i + 1]) limit = Number.parseInt(argv[++i], 10);
    else if (a === '--decide' && argv[i + 1]) decideId = argv[++i];
    else if (a === '--action' && argv[i + 1]) action = argv[++i];
    else if (a === '--text' && argv[i + 1]) text = argv[++i];
    else if (a === '--note' && argv[i + 1]) note = argv[++i];
    else if (a === '--export' && argv[i + 1]) exportPath = path.resolve(argv[++i]);
    else if (a === '--import' && argv[i + 1]) importPath = path.resolve(argv[++i]);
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

  if (exportPath) {
    const batch = exportReviewBatch({ queue, priority, cluster, limit, outPath: exportPath });
    console.log(JSON.stringify({ exportedCount: batch.count, outPath: exportPath }, null, 2));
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
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
