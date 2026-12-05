import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ingestBatchResults,
  pollBatchStatus,
  submitBatch,
} from './lib/batch-orchestrator.mjs';
import { loadGlossaryStore } from './lib/glossary-store.mjs';
import { HttpAiAdapter, redactSecret } from './lib/http-ai-adapter.mjs';
import { PROJECT_ROOT } from './lib/load-config.mjs';
import { compilePromptMessages, compileWorkPackageRequest } from './lib/prompt-compiler.mjs';
import { runPostAiQa } from './lib/qa-engine.mjs';
import { UsageQuotaGuard } from './lib/quota-guard.mjs';
import { loadReviewQueue } from './lib/review-queue.mjs';
import { validateAgainstSchema } from './lib/schema-validator.mjs';
import { loadTmStore } from './lib/tm-store.mjs';
import { sha256Upper, writeJsonAtomic } from './lib/translation-storage.mjs';

const __filename = fileURLToPath(import.meta.url);
const NANOGPT_BASE_URL = 'https://api.nano-gpt.com/api/v1';
const CANDIDATE_REGEX = /(claude.*haiku|claude.*sonnet|gpt-4o-mini|gpt-5|gpt-6|deepseek|gemini.*flash)/i;

function printHelp() {
  console.log(`Usage:
  node scripts/smoke-test-nanogpt.mjs models [--project-root=<dir>]
  node scripts/smoke-test-nanogpt.mjs cache-test [--model=deepseek/deepseek-v4.1-flash] [--project-root=<dir>]
  node scripts/smoke-test-nanogpt.mjs batch-test [--model=openai/gpt-6-luna] [--poll-seconds=60] [--project-root=<dir>]
  node scripts/smoke-test-nanogpt.mjs batch-poll --manifest=<path>
  node scripts/smoke-test-nanogpt.mjs batch-ingest --manifest=<path> [--project-root=<dir>]`);
}

async function fetchModelsCatalog(projectRoot) {
  const apiKey = process.env.NANOGPT_API_KEY?.trim() ?? '';
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const url = `${NANOGPT_BASE_URL}/models?detailed=true`;

  const res = await fetch(url, { method: 'GET', headers });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(
      `NanoGPT /models failed (${res.status}): ${redactSecret(raw.slice(0, 300), apiKey)}${
        !apiKey ? ' (NANOGPT_API_KEY is not set in this shell)' : ''
      }`
    );
  }

  const parsed = JSON.parse(raw);
  const catalogPath = path.resolve(projectRoot, 'work/smoke-test-nanogpt/models-catalog.json');
  writeJsonAtomic(catalogPath, parsed);

  const list = Array.isArray(parsed?.data) ? parsed.data : [];
  const candidates = list
    .filter((m) => CANDIDATE_REGEX.test(`${m.id ?? ''} ${m.name ?? ''}`))
    .map((m) => ({
      id: m.id,
      name: m.name ?? null,
      context_length: m.context_length ?? null,
      pricing: m.pricing ?? null,
    }))
    .sort((a, b) => {
      const pa = Number(a.pricing?.prompt ?? Infinity);
      const pb = Number(b.pricing?.prompt ?? Infinity);
      return pa - pb;
    });

  console.log(
    JSON.stringify(
      {
        apiKeyVisibleInEnv: Boolean(apiKey),
        totalModels: list.length,
        catalogSavedTo: catalogPath,
        matchingCandidatesCount: candidates.length,
        candidates,
      },
      null,
      2
    )
  );
}

function buildStaticGlossaryBlock(glossaryPath) {
  const doc = JSON.parse(fs.readFileSync(glossaryPath, 'utf8'));
  const terms = (doc.terms ?? [])
    .slice()
    .sort((a, b) => String(a.termId).localeCompare(String(b.termId)))
    .map((t) => `${t.source} => ${t.target} (${t.policy ?? 'keep'})`);
  const profiles = (doc.characterProfiles ?? [])
    .slice()
    .sort((a, b) => String(a.actorId).localeCompare(String(b.actorId)))
    .map((p) => `${p.actorId}: ${p.register} | ${p.addressingStyleNotes ?? ''}`);
  return [
    'Approved Glossary Terms:',
    ...terms,
    'Character Profiles:',
    ...profiles,
  ].join('\n');
}

function makeSmokeEnvelope({ packageId, modelId, promptVersion, items }) {
  return {
    schemaVersion: '5a.1.0',
    envelopeType: 'request',
    requestId: `req_${packageId}`,
    packageId,
    packageFingerprint: sha256Upper(packageId),
    providerId: 'nanogpt',
    modelId,
    modelVersion: 'unpinned',
    adapterVersion: '5a.1.0',
    promptVersion,
    packageContext: {
      wave: 'wave2_main_quest',
      category: 'quest_main',
      subCategory: null,
      kind: 'subtitle',
      registerPolicy: 'Bahasa Indonesia alami dan adaptif',
      overlapContextLines: [],
      matchedGlossaryTerms: [],
      matchedCharacterProfiles: [],
      referenceHints: [],
    },
    items: items.map((it) => ({
      entryKey: it.entryKey,
      field: it.field,
      sourceText: it.sourceText,
    })),
  };
}

async function runCacheTest(projectRoot, modelId) {
  const pipelineCfg = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'config/translation-pipeline.json'), 'utf8')
  );
  const glossaryPath = path.resolve(projectRoot, pipelineCfg.glossaryPath);
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'schemas/glossary.schema.json'), 'utf8')
  );
  loadGlossaryStore(glossaryPath, glossarySchema);
  const aiSchema = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'schemas/ai-envelope.schema.json'), 'utf8')
  );

  const staticGlossaryBlock = buildStaticGlossaryBlock(glossaryPath);
  const testDir = path.resolve(projectRoot, 'work/smoke-test-nanogpt/cache-test');
  const ledgerPath = path.join(testDir, 'usage-ledger.jsonl');
  const reportPath = path.join(testDir, 'report.json');
  fs.mkdirSync(testDir, { recursive: true });

  const quotaGuard = new UsageQuotaGuard({
    ledgerPath,
    quarantineDir: path.join(testDir, 'quarantine'),
    limits: {
      [`nanogpt::${modelId}`]: { maxTotalTokens: 20000, maxRequests: 4, rpm: 30, tpm: 60000, maxConcurrency: 1 },
    },
    requireExplicitBudget: true,
  });

  const adapter = new HttpAiAdapter({
    providerId: 'nanogpt',
    protocol: 'openai_compatible',
    baseUrl: NANOGPT_BASE_URL,
    modelId,
    apiKeyEnvVar: 'NANOGPT_API_KEY',
    maxOutputTokens: 1024,
    promptCaching: true,
    includeResponseFormat: false,
    staticGlossaryBlock,
    explicitSystemCacheControl: modelId.startsWith('anthropic/'),
    extraRequestBody: { caching: true, stickyProvider: true },
    quotaGuard,
  });

  const sharedBundle = {
    archive: 'base',
    depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_smoke.json',
    kind: 'subtitle',
    category: 'quest_main',
    contextConfidence: 'direct_verified_scene',
    sceneContext: {
      speakerActorName: 'Jackie',
      addresseeActorName: 'V',
      playerGenderTarget: 'both',
      selectedSceneFamily: 'q001',
    },
  };

  const pkg1Items = [
    { entryKey: 'base::smoke::1::0', field: 'femaleVariant', sourceText: 'Hey <Rich color="TooltipSlider">V</>, ready to hit Night City?' },
    { entryKey: 'base::smoke::2::0', field: 'femaleVariant', sourceText: 'Keep your iron close, choom.' },
  ];
  const pkg2Items = [
    { entryKey: 'base::smoke::3::0', field: 'femaleVariant', sourceText: 'Press <Input action="Jump"/> to clear the fence.' },
    { entryKey: 'base::smoke::4::0', field: 'femaleVariant', sourceText: 'The Fixer is waiting at Afterlife.' },
  ];

  const env1 = makeSmokeEnvelope({
    packageId: `smoke_cache_1_${Date.now()}`,
    modelId,
    promptVersion: pipelineCfg.versions.promptVersion,
    items: pkg1Items,
  });
  const env2 = makeSmokeEnvelope({
    packageId: `smoke_cache_2_${Date.now()}`,
    modelId,
    promptVersion: pipelineCfg.versions.promptVersion,
    items: pkg2Items,
  });

  const msg1 = compilePromptMessages(env1, { promptCaching: true, staticGlossaryBlock });
  const msg2 = compilePromptMessages(env2, { promptCaching: true, staticGlossaryBlock });
  const systemPrefixIdentical = msg1.systemPrompt === msg2.systemPrompt;

  const resp1 = await adapter.translateWorkPackage(env1);
  await new Promise((r) => setTimeout(r, 1500));
  const resp2 = await adapter.translateWorkPackage(env2);

  const allRuns = [
    { label: 'request_1', resp: resp1, items: pkg1Items },
    { label: 'request_2', resp: resp2, items: pkg2Items },
  ];

  const results = [];
  let totalQaPassed = 0;
  let totalItems = 0;

  for (const run of allRuns) {
    const schemaVal = validateAgainstSchema(aiSchema, run.resp);
    const trMap = new Map(run.resp.translations.map((t) => [`${t.entryKey}::${t.field}`, t]));
    const qaItems = [];
    for (const item of run.items) {
      totalItems++;
      const tr = trMap.get(`${item.entryKey}::${item.field}`);
      const qa = tr
        ? runPostAiQa({
            item,
            candidateTranslation: tr.translation,
            rawModelConfidence: tr.rawModelConfidence,
            uncertaintyReason: tr.uncertaintyReason,
            contextBundle: sharedBundle,
            glossaryHits: [],
            pipelineCfg,
            qaAttempt: 1,
          })
        : { hardGatePassed: false, findings: [{ code: 'MISSING_TRANSLATION' }] };
      if (qa.hardGatePassed) totalQaPassed++;
      qaItems.push({
        entryKey: item.entryKey,
        sourceText: item.sourceText,
        translation: tr?.translation ?? null,
        hardGatePassed: qa.hardGatePassed,
        findings: qa.findings.map((f) => f.code),
      });
    }
    results.push({
      label: run.label,
      packageId: run.resp.packageId,
      schemaValid: schemaVal.passed,
      tokenUsage: run.resp.tokenUsage,
      latencyMs: run.resp.latencyMs,
      qaItems,
    });
  }

  const report = {
    modelId,
    systemPrefixLengthChars: msg1.systemPrompt.length,
    systemPrefixIdentical,
    cacheHitObservedOnRequest2: (resp2.tokenUsage?.cachedInputTokens ?? 0) > 0,
    qaSummary: { passed: totalQaPassed, total: totalItems },
    ledgerPath,
    results,
  };
  writeJsonAtomic(reportPath, report);
  console.log(JSON.stringify(report, null, 2));
}

function setupIsolatedBatchDirs(projectRoot) {
  const testDir = path.resolve(projectRoot, 'work/smoke-test-nanogpt/batch-test');
  for (const sub of ['batches', 'patches', 'tm', 'reviews', 'quota', 'quarantine', 'schemas']) {
    fs.mkdirSync(path.join(testDir, sub), { recursive: true });
  }
  for (const s of [
    'ai-envelope.schema.json',
    'translation-patch.schema.json',
    'tm-record.schema.json',
    'review-queue-item.schema.json',
  ]) {
    fs.copyFileSync(
      path.resolve(projectRoot, 'schemas', s),
      path.join(testDir, 'schemas', s)
    );
  }
  const baseCfg = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'config/translation-pipeline.json'), 'utf8')
  );
  const isolatedCfg = {
    ...baseCfg,
    workDirs: {
      ...baseCfg.workDirs,
      translationRoot: testDir,
      tmDir: path.join(testDir, 'tm'),
      patchesDir: path.join(testDir, 'patches'),
      reviewsDir: path.join(testDir, 'reviews'),
      quarantineDir: path.join(testDir, 'quarantine'),
    },
  };
  return { testDir, isolatedCfg };
}

async function runIsolatedIngest(projectRoot, manifestPath) {
  const apiKey = process.env.NANOGPT_API_KEY?.trim() ?? '';
  if (!apiKey) throw new Error('NANOGPT_API_KEY is not set.');
  const { testDir, isolatedCfg } = setupIsolatedBatchDirs(projectRoot);
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'schemas/glossary.schema.json'), 'utf8')
  );
  const glossaryStore = loadGlossaryStore(
    path.resolve(projectRoot, isolatedCfg.glossaryPath),
    glossarySchema
  );
  const tmStore = loadTmStore({
    ledgerPath: path.join(testDir, 'tm/tm-ledger.jsonl'),
    quarantineDir: path.join(testDir, 'quarantine'),
  });
  const reviewQueue = loadReviewQueue({
    queuePath: path.join(testDir, 'reviews/review-queue.jsonl'),
    decisionsPath: path.join(testDir, 'reviews/decisions.jsonl'),
    quarantineDir: path.join(testDir, 'quarantine'),
  });
  const quotaGuard = new UsageQuotaGuard({
    ledgerPath: path.join(testDir, 'quota/usage-ledger.jsonl'),
    quarantineDir: path.join(testDir, 'quarantine'),
    requireExplicitBudget: false,
  });

  const textBaselineSha = '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE';
  const ingest1 = await ingestBatchResults({
    manifestPath,
    projectRoot: testDir,
    pipelineCfg: isolatedCfg,
    glossaryStore,
    tmStore,
    reviewQueue,
    quotaGuard,
    textBaselineSha,
    apiKey,
  });
  const ingest2 = await ingestBatchResults({
    manifestPath,
    projectRoot: testDir,
    pipelineCfg: isolatedCfg,
    glossaryStore,
    tmStore,
    reviewQueue,
    quotaGuard,
    textBaselineSha,
    apiKey,
  });
  return { ingest1, ingest2 };
}

async function runBatchTest(projectRoot, modelId, pollSeconds) {
  const apiKey = process.env.NANOGPT_API_KEY?.trim() ?? '';
  if (!apiKey) throw new Error('NANOGPT_API_KEY is not set in this shell.');

  const { testDir, isolatedCfg } = setupIsolatedBatchDirs(projectRoot);
  const glossaryPath = path.resolve(projectRoot, isolatedCfg.glossaryPath);
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'schemas/glossary.schema.json'), 'utf8')
  );
  const glossaryStore = loadGlossaryStore(glossaryPath, glossarySchema);
  const staticGlossaryBlock = buildStaticGlossaryBlock(glossaryPath);

  const sharedBundle = {
    archive: 'base',
    depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_smoke.json',
    entryId: '1',
    secondaryKey: null,
    kind: 'subtitle',
    contextConfidence: 'direct_verified_scene',
    sceneContext: {
      speakerActorName: 'Jackie',
      addresseeActorName: 'V',
      playerGenderTarget: 'both',
      selectedSceneFamily: 'q001',
    },
  };

  const makePkg = (packageId, items) => {
    const pkgFingerprint = sha256Upper(packageId);
    const workPackage = {
      packageId,
      packageFingerprint: pkgFingerprint,
      kind: 'subtitle',
      category: 'quest_main',
      overlapContextLines: [],
    };
    const chunkItems = items.map((it) => ({
      entryKey: it.entryKey,
      field: it.field,
      sourceText: it.sourceText,
      bundle: sharedBundle,
      glossaryHits: [],
    }));
    const reqEnv = compileWorkPackageRequest({
      workPackage,
      chunkItems,
      glossaryStore,
      pipelineCfg: isolatedCfg,
      adapter: { providerId: 'nanogpt', modelId, modelVersion: 'unpinned', adapterVersion: '5a.1.0' },
      requestId: `req_${packageId}`,
      wave: 'wave2_main_quest',
    });
    return {
      packageId,
      packageFingerprint: pkgFingerprint,
      shardName: 'base__quest_main.jsonl',
      requestEnvelope: reqEnv,
      itemsMeta: items.map((it) => ({
        entryKey: it.entryKey,
        field: it.field,
        sourceText: it.sourceText,
        category: 'quest_main',
        expectedOldSha256: sha256Upper(it.sourceText),
        entryFingerprint: sha256Upper(`${it.entryKey}|${it.sourceText}`),
        glossaryHits: [],
        bundle: sharedBundle,
      })),
    };
  };

  const ts = Date.now();
  const packages = [
    makePkg(`smoke_batch_1_${ts}`, [
      { entryKey: 'base::smoke_b::1::0', field: 'femaleVariant', sourceText: 'Hey <Rich color="TooltipSlider">V</>, ready to roll?' },
      { entryKey: 'base::smoke_b::2::0', field: 'femaleVariant', sourceText: 'Meet me at Afterlife tonight.' },
    ]),
    makePkg(`smoke_batch_2_${ts}`, [
      { entryKey: 'base::smoke_b::3::0', field: 'femaleVariant', sourceText: 'Press <Input action="Jump"/> to climb.' },
      { entryKey: 'base::smoke_b::4::0', field: 'femaleVariant', sourceText: 'Keep your chrome sharp, choom.' },
    ]),
  ];

  const supportsTemperature =
    isolatedCfg.providers?.registry?.nanogpt?.modelOverrides?.[modelId]?.supportsTemperature ?? true;

  const submitted = await submitBatch({
    providerId: 'nanogpt',
    protocol: 'openai_compatible',
    baseUrl: NANOGPT_BASE_URL,
    modelId,
    maxOutputTokens: 1024,
    supportsTemperature,
    promptCaching: true,
    includeResponseFormat: false,
    staticGlossaryBlock,
    packages,
    batchDir: path.join(testDir, 'batches'),
    localBatchId: `nanogpt_smoke_${ts}`,
    apiKey,
  });

  let manifest = submitted.manifest;
  const deadline = Date.now() + pollSeconds * 1000;
  while (Date.now() < deadline && manifest.status !== 'completed' && manifest.status !== 'failed' && manifest.status !== 'expired') {
    await new Promise((r) => setTimeout(r, 5000));
    manifest = await pollBatchStatus({ manifestPath: submitted.manifestPath, apiKey });
  }

  let ingestSummary = null;
  if (manifest.status === 'completed') {
    ingestSummary = await runIsolatedIngest(projectRoot, submitted.manifestPath);
  }

  const report = {
    modelId,
    manifestPath: submitted.manifestPath,
    inputFileId: manifest.inputFileId,
    providerBatchId: manifest.providerBatchId,
    finalPolledStatus: manifest.status,
    outputFileId: manifest.outputFileId,
    ingestSummary,
  };
  writeJsonAtomic(path.join(testDir, 'report.json'), report);
  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const command = argv[0];
  let projectRoot = PROJECT_ROOT;
  let modelId = command === 'batch-test' ? 'openai/gpt-6-luna' : 'deepseek/deepseek-v4.1-flash';
  let pollSeconds = 60;
  let manifestPath = null;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--project-root=')) projectRoot = path.resolve(a.slice('--project-root='.length));
    else if (a === '--model' && argv[i + 1]) modelId = argv[++i];
    else if (a.startsWith('--model=')) modelId = a.slice('--model='.length);
    else if (a === '--poll-seconds' && argv[i + 1]) pollSeconds = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--poll-seconds=')) pollSeconds = Number.parseInt(a.slice('--poll-seconds='.length), 10);
    else if (a === '--manifest' && argv[i + 1]) manifestPath = path.resolve(argv[++i]);
    else if (a.startsWith('--manifest=')) manifestPath = path.resolve(a.slice('--manifest='.length));
    else throw new Error(`Unknown argument: ${a}`);
  }

  if (command === 'models') {
    await fetchModelsCatalog(projectRoot);
    return;
  }
  if (command === 'cache-test') {
    await runCacheTest(projectRoot, modelId);
    return;
  }
  if (command === 'batch-test') {
    await runBatchTest(projectRoot, modelId, pollSeconds);
    return;
  }
  if (command === 'batch-poll') {
    if (!manifestPath) throw new Error('batch-poll requires --manifest=<path>');
    const apiKey = process.env.NANOGPT_API_KEY?.trim() ?? '';
    const updated = await pollBatchStatus({ manifestPath, apiKey });
    console.log(JSON.stringify(updated, null, 2));
    return;
  }
  if (command === 'batch-ingest') {
    if (!manifestPath) throw new Error('batch-ingest requires --manifest=<path>');
    const out = await runIsolatedIngest(projectRoot, manifestPath);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}".`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
