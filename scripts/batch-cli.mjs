import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ingestBatchResults,
  pollBatchStatus,
} from './lib/batch-orchestrator.mjs';
import { loadGlossaryStore } from './lib/glossary-store.mjs';
import { PROJECT_ROOT } from './lib/load-config.mjs';

const loadJsonConfig = (relPath, root) =>
  JSON.parse(fs.readFileSync(path.resolve(root, relPath), 'utf8'));
import { UsageQuotaGuard } from './lib/quota-guard.mjs';
import { loadReviewQueue } from './lib/review-queue.mjs';
import { loadTmStore } from './lib/tm-store.mjs';

const __filename = fileURLToPath(import.meta.url);

function printHelp() {
  console.log(`Usage:
  node scripts/batch-cli.mjs status --manifest=<path> [--project-root=<dir>]
  node scripts/batch-cli.mjs ingest --manifest=<path> [--results=<path>] [--project-root=<dir>]`);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const command = argv[0];
  let manifestPath = null;
  let resultsPath = null;
  let projectRoot = PROJECT_ROOT;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest' && argv[i + 1]) manifestPath = path.resolve(argv[++i]);
    else if (a.startsWith('--manifest=')) manifestPath = path.resolve(a.slice('--manifest='.length));
    else if (a === '--results' && argv[i + 1]) resultsPath = path.resolve(argv[++i]);
    else if (a.startsWith('--results=')) resultsPath = path.resolve(a.slice('--results='.length));
    else if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--project-root=')) projectRoot = path.resolve(a.slice('--project-root='.length));
    else throw new Error(`Unknown argument: ${a}`);
  }

  if (!manifestPath) {
    throw new Error('Missing required --manifest=<path> argument.');
  }

  const pipelineCfg = loadJsonConfig('config/translation-pipeline.json', projectRoot);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const provCfg = pipelineCfg.providers?.registry?.[manifest.providerId];
  const apiKey = provCfg?.apiKeyEnvVar ? process.env[provCfg.apiKeyEnvVar] ?? null : null;

  if (command === 'status') {
    const updated = await pollBatchStatus({ manifestPath, apiKey });
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  if (command === 'ingest') {
    const glossarySchema = JSON.parse(
      fs.readFileSync(path.resolve(projectRoot, 'schemas/glossary.schema.json'), 'utf8')
    );
    const glossaryStore = loadGlossaryStore(
      path.resolve(projectRoot, pipelineCfg.glossaryPath),
      glossarySchema
    );
    const tmStore = loadTmStore({
      ledgerPath: path.resolve(projectRoot, pipelineCfg.workDirs.tmDir, 'tm-ledger.jsonl'),
      quarantineDir: path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir),
    });
    const reviewQueue = loadReviewQueue({
      queuePath: path.resolve(projectRoot, pipelineCfg.workDirs.reviewsDir, 'review-queue.jsonl'),
      decisionsPath: path.resolve(projectRoot, pipelineCfg.workDirs.reviewsDir, 'decisions.jsonl'),
      quarantineDir: path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir),
    });
    const quotaGuard = new UsageQuotaGuard({
      ledgerPath: path.resolve(
        projectRoot,
        pipelineCfg.providers?.quotaLedgerPath ?? 'work/translation/quota/usage-ledger.jsonl'
      ),
      quarantineDir: path.resolve(projectRoot, pipelineCfg.workDirs.quarantineDir),
      requireExplicitBudget: false,
    });
    const sourceHashesPath = path.resolve(projectRoot, 'work/reports/source-hashes.json');
    const textBaselineSha = fs.existsSync(sourceHashesPath)
      ? JSON.parse(fs.readFileSync(sourceHashesPath, 'utf8')).combinedSha256 ?? '0'.repeat(64)
      : '0'.repeat(64);

    const summary = await ingestBatchResults({
      manifestPath,
      projectRoot,
      pipelineCfg,
      glossaryStore,
      tmStore,
      reviewQueue,
      quotaGuard,
      textBaselineSha,
      apiKey,
      localResultsPath: resultsPath,
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  throw new Error(`Unknown batch command: "${command}". Use "status" or "ingest".`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
