import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildBatchCustomId,
  ingestBatchResults,
  pollBatchStatus,
  submitBatch,
} from '../scripts/lib/batch-orchestrator.mjs';
import { loadGlossaryStore } from '../scripts/lib/glossary-store.mjs';
import { extractCacheTokenUsage, HttpAiAdapter, redactSecret } from '../scripts/lib/http-ai-adapter.mjs';
import { PROJECT_ROOT } from '../scripts/lib/load-config.mjs';
import { UsageQuotaGuard } from '../scripts/lib/quota-guard.mjs';
import { loadReviewQueue } from '../scripts/lib/review-queue.mjs';
import { validateAgainstSchema } from '../scripts/lib/schema-validator.mjs';
import { loadTmStore } from '../scripts/lib/tm-store.mjs';
import {
  ActiveRunLockError,
  recoverJsonlLog,
  sha256Upper,
} from '../scripts/lib/translation-storage.mjs';

function makeRequestEnvelope(packageId = 'pkg_batch_1', entryKey = 'base::q001.json::1::0', sourceText = 'Hello <Rich color="TooltipSlider">V</>') {
  return {
    schemaVersion: '5a.1.0',
    envelopeType: 'request',
    requestId: `req_${packageId}`,
    packageId,
    packageFingerprint: 'B'.repeat(64),
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5-20251001',
    modelVersion: 'unpinned',
    adapterVersion: '5a.1.0',
    promptVersion: '4b.prompt.1.0',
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
    items: [
      {
        entryKey,
        field: 'femaleVariant',
        sourceText,
      },
    ],
  };
}

function makeBatchPackage({
  packageId,
  entryKey,
  sourceText,
  shardName = 'base__quest_main.jsonl',
}) {
  const pkgFingerprint = sha256Upper(packageId);
  const entryFingerprint = sha256Upper(`${entryKey}|${sourceText}`);
  return {
    packageId,
    packageFingerprint: pkgFingerprint,
    shardName,
    requestEnvelope: {
      ...makeRequestEnvelope(packageId, entryKey, sourceText),
      packageFingerprint: pkgFingerprint,
    },
    itemsMeta: [
      {
        entryKey,
        field: 'femaleVariant',
        sourceText,
        category: 'quest_main',
        expectedOldSha256: sha256Upper(sourceText),
        entryFingerprint,
        glossaryHits: [],
        bundle: {
          archive: 'base',
          depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001.json',
          entryId: '1',
          secondaryKey: null,
          kind: 'subtitle',
          contextConfidence: 'direct_verified_scene',
          sceneContext: {
            speakerActorName: 'Jackie',
            addresseeActorName: 'V',
            selectedSceneFamily: 'q001',
            playerGenderTarget: 'both',
          },
        },
      },
    ],
  };
}

function setupTempProject(tmpDir) {
  const pipelineCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'config/translation-pipeline.json'), 'utf8')
  );
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'schemas/glossary.schema.json'), 'utf8')
  );
  const glossaryStore = loadGlossaryStore(
    path.join(PROJECT_ROOT, pipelineCfg.glossaryPath),
    glossarySchema
  );
  for (const name of [
    'ai-envelope.schema.json',
    'translation-patch.schema.json',
    'tm-record.schema.json',
    'review-queue-item.schema.json',
  ]) {
    fs.mkdirSync(path.join(tmpDir, 'schemas'), { recursive: true });
    fs.copyFileSync(
      path.join(PROJECT_ROOT, 'schemas', name),
      path.join(tmpDir, 'schemas', name)
    );
  }
  const tmStore = loadTmStore({
    ledgerPath: path.join(tmpDir, pipelineCfg.workDirs.tmDir, 'tm-ledger.jsonl'),
    quarantineDir: path.join(tmpDir, pipelineCfg.workDirs.quarantineDir),
  });
  const reviewQueue = loadReviewQueue({
    queuePath: path.join(tmpDir, pipelineCfg.workDirs.reviewsDir, 'review-queue.jsonl'),
    decisionsPath: path.join(tmpDir, pipelineCfg.workDirs.reviewsDir, 'decisions.jsonl'),
    quarantineDir: path.join(tmpDir, pipelineCfg.workDirs.quarantineDir),
  });
  const quotaGuard = new UsageQuotaGuard({
    ledgerPath: path.join(tmpDir, pipelineCfg.providers.quotaLedgerPath),
    quarantineDir: path.join(tmpDir, pipelineCfg.workDirs.quarantineDir),
    requireExplicitBudget: false,
  });
  return { pipelineCfg, glossaryStore, tmStore, reviewQueue, quotaGuard };
}

describe('WS-2: Multi-Provider Adapter & Batch API State Machine', () => {
  it('HttpAiAdapter supports anthropic protocol with cache_control, fence stripping, and x-api-key redaction', async () => {
    assert.equal(
      redactSecret('Error with x-api-key=sk-ant-secret123 in log', 'sk-ant-secret123'),
      'Error with x-api-key=[REDACTED] in log'
    );

    let capturedUrl = null;
    let capturedHeaders = null;
    let capturedBody = null;

    const adapter = new HttpAiAdapter({
      providerId: 'anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-haiku-4-5-20251001',
      apiKeyEnvVar: 'TEST_ANTHROPIC_KEY',
      promptCaching: true,
      anthropicVersion: '2023-06-01',
      fetchFn: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            id: 'msg_123',
            type: 'message',
            content: [
              {
                type: 'text',
                text: '```json\n' + JSON.stringify({
                  translations: [
                    {
                      entryKey: 'base::q001.json::1::0',
                      field: 'femaleVariant',
                      translation: 'Halo <Rich color="TooltipSlider">V</>',
                      rawModelConfidence: 0.96,
                      uncertaintyReason: null,
                      glossaryTermsUsed: [],
                    },
                  ],
                }) + '\n```',
              },
            ],
            usage: {
              input_tokens: 180,
              output_tokens: 45,
              cache_read_input_tokens: 140,
              cache_creation_input_tokens: 20,
            },
          }),
          { status: 200 }
        );
      },
    });

    process.env.TEST_ANTHROPIC_KEY = 'sk-ant-test-key';
    let resp;
    try {
      resp = await adapter.translateWorkPackage(makeRequestEnvelope());
    } finally {
      delete process.env.TEST_ANTHROPIC_KEY;
    }

    assert.equal(capturedUrl, 'https://api.anthropic.com/v1/messages');
    assert.equal(capturedHeaders['x-api-key'], 'sk-ant-test-key');
    assert.equal(capturedHeaders['anthropic-version'], '2023-06-01');
    assert.ok(Array.isArray(capturedBody.system));
    assert.deepEqual(capturedBody.system[0].cache_control, { type: 'ephemeral' });
    assert.equal(capturedBody.messages.length, 1);
    assert.equal(capturedBody.messages[0].role, 'user');

    assert.equal(resp.tokenUsage.promptTokens, 180);
    assert.equal(resp.tokenUsage.completionTokens, 45);
    assert.equal(resp.tokenUsage.cachedInputTokens, 140);
    assert.equal(resp.tokenUsage.cacheCreationTokens, 20);

    const aiSchema = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'schemas/ai-envelope.schema.json'), 'utf8')
    );
    const val = validateAgainstSchema(aiSchema, resp);
    assert.equal(val.passed, true, JSON.stringify(val.errors));
  });

  it('HttpAiAdapter supports openai protocol and keeps anthropic/openai disabled in pipeline config', async () => {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'config/translation-pipeline.json'), 'utf8')
    );
    for (const id of ['anthropic', 'openai']) {
      assert.equal(cfg.providers.registry[id].enabled, false);
      assert.equal(cfg.providers.registry[id].autoFallback, false);
      assert.equal(cfg.providers.registry[id].requiresExplicitApproval, true);
    }

    let capturedUrl = null;
    let capturedHeaders = null;
    let capturedBody = null;
    const adapter = new HttpAiAdapter({
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4o-mini',
      apiKeyEnvVar: 'TEST_OPENAI_KEY',
      promptCaching: true,
      fetchFn: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init.headers;
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
            usage: {
              prompt_tokens: 200,
              completion_tokens: 30,
              prompt_tokens_details: { cached_tokens: 150 },
            },
          }),
          { status: 200 }
        );
      },
    });

    process.env.TEST_OPENAI_KEY = 'sk-openai-test';
    let resp;
    try {
      resp = await adapter.translateWorkPackage(makeRequestEnvelope());
    } finally {
      delete process.env.TEST_OPENAI_KEY;
    }

    assert.equal(capturedUrl, 'https://api.openai.com/v1/chat/completions');
    assert.equal(capturedHeaders.Authorization, 'Bearer sk-openai-test');
    assert.equal(capturedBody.messages.length, 2);
    assert.equal(capturedBody.messages[0].role, 'system');
    assert.equal(resp.tokenUsage.cachedInputTokens, 150);
  });

  it('batch-orchestrator executes Anthropic submit -> poll -> idempotent ingest through QA, TM, Patch, and QuotaGuard', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws2-ant-batch-'));
    try {
      const { pipelineCfg, glossaryStore, tmStore, reviewQueue, quotaGuard } = setupTempProject(tmpDir);
      const batchDir = path.join(tmpDir, 'work/translation/batches');

      const pkgGood = makeBatchPackage({
        packageId: 'pkg_good',
        entryKey: 'base::q001.json::1::0',
        sourceText: 'Hey <Rich color="TooltipSlider">V</>, ready?',
      });
      const pkgBadMarkup = makeBatchPackage({
        packageId: 'pkg_bad_markup',
        entryKey: 'base::q001.json::2::0',
        sourceText: 'Press <Input action="Jump"/> now.',
      });

      // Dry-run check
      const dry = await submitBatch({
        providerId: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        modelId: 'claude-haiku-4-5-20251001',
        packages: [pkgGood, pkgBadMarkup],
        batchDir,
        localBatchId: 'batch_dry',
        dryRun: true,
      });
      assert.equal(dry.manifest.status, 'prepared');
      assert.equal(dry.manifest.providerBatchId, null);

      const customGood = buildBatchCustomId(pkgGood.packageId, pkgGood.packageFingerprint);
      const customBad = buildBatchCustomId(pkgBadMarkup.packageId, pkgBadMarkup.packageFingerprint);

      const resultsJsonl = [
        JSON.stringify({
          custom_id: customGood,
          result: {
            type: 'succeeded',
            message: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    translations: [
                      {
                        entryKey: 'base::q001.json::1::0',
                        field: 'femaleVariant',
                        translation: 'Hei <Rich color="TooltipSlider">V</>, siap?',
                        rawModelConfidence: 0.95,
                        uncertaintyReason: null,
                        glossaryTermsUsed: [],
                      },
                    ],
                  }),
                },
              ],
              usage: {
                input_tokens: 300,
                output_tokens: 40,
                cache_read_input_tokens: 250,
                cache_creation_input_tokens: 0,
              },
            },
          },
        }),
        JSON.stringify({
          custom_id: customBad,
          result: {
            type: 'succeeded',
            message: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    translations: [
                      {
                        entryKey: 'base::q001.json::2::0',
                        field: 'femaleVariant',
                        // Intentionally broken markup (missing <Input .../>) -> must fail Tier-1 Hard Gate
                        translation: 'Tekan tombol sekarang.',
                        rawModelConfidence: 0.9,
                        uncertaintyReason: null,
                        glossaryTermsUsed: [],
                      },
                    ],
                  }),
                },
              ],
              usage: {
                input_tokens: 280,
                output_tokens: 35,
                cache_read_input_tokens: 250,
                cache_creation_input_tokens: 0,
              },
            },
          },
        }),
      ].join('\n');

      const mockFetch = async (url, init) => {
        if (url === 'https://api.anthropic.com/v1/messages/batches' && init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'msgbatch_001', processing_status: 'in_progress' }), {
            status: 200,
          });
        }
        if (url === 'https://api.anthropic.com/v1/messages/batches/msgbatch_001' && init.method === 'GET') {
          return new Response(
            JSON.stringify({
              id: 'msgbatch_001',
              processing_status: 'ended',
              results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch_001/results',
            }),
            { status: 200 }
          );
        }
        if (url === 'https://api.anthropic.com/v1/messages/batches/msgbatch_001/results') {
          return new Response(resultsJsonl, { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const submitted = await submitBatch({
        providerId: 'anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        modelId: 'claude-haiku-4-5-20251001',
        packages: [pkgGood, pkgBadMarkup],
        batchDir,
        localBatchId: 'batch_ant_1',
        apiKey: 'sk-ant-batch',
        fetchFn: mockFetch,
      });
      assert.equal(submitted.manifest.status, 'submitted');
      assert.equal(submitted.manifest.providerBatchId, 'msgbatch_001');

      const polled = await pollBatchStatus({
        manifestPath: submitted.manifestPath,
        apiKey: 'sk-ant-batch',
        fetchFn: mockFetch,
      });
      assert.equal(polled.status, 'completed');

      const textBaselineSha = '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE';
      const ingest1 = await ingestBatchResults({
        manifestPath: submitted.manifestPath,
        projectRoot: tmpDir,
        pipelineCfg,
        glossaryStore,
        tmStore,
        reviewQueue,
        quotaGuard,
        textBaselineSha,
        apiKey: 'sk-ant-batch',
        fetchFn: mockFetch,
      });

      assert.equal(ingest1.ingestedPackages, 2);
      assert.equal(ingest1.patchedSlots, 2);
      assert.equal(ingest1.tmRecorded, 1); // Only pkgGood passed Tier-1 Hard Gate
      assert.equal(ingest1.reviewEnqueued, 1); // pkgBadMarkup routed to human review
      assert.equal(ingest1.tokenTotals.cachedInputTokens, 500);

      const patchShardPath = path.join(tmpDir, pipelineCfg.workDirs.patchesDir, 'base__quest_main.jsonl');
      const patchLines = fs.readFileSync(patchShardPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(patchLines[0].status, 'qa_passed');
      assert.equal(patchLines[1].status, 'needs_human_review');

      const usage = quotaGuard.getUsage('anthropic', 'claude-haiku-4-5-20251001');
      assert.equal(usage.cachedInputTokensUsed, 500);
      assert.equal(usage.requestsUsed, 2);

      // Idempotency check: second ingest skips all packages and writes 0 duplicates
      const ingest2 = await ingestBatchResults({
        manifestPath: submitted.manifestPath,
        projectRoot: tmpDir,
        pipelineCfg,
        glossaryStore,
        tmStore,
        reviewQueue,
        quotaGuard,
        textBaselineSha,
        apiKey: 'sk-ant-batch',
        fetchFn: mockFetch,
      });
      assert.equal(ingest2.ingestedPackages, 0);
      assert.equal(ingest2.skippedAlreadyIngested, 2);
      assert.equal(ingest2.patchedSlots, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('batch-orchestrator executes OpenAI /files + /batches submit -> poll -> ingest lifecycle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws2-oai-batch-'));
    try {
      const { pipelineCfg, glossaryStore, tmStore, reviewQueue, quotaGuard } = setupTempProject(tmpDir);
      const batchDir = path.join(tmpDir, 'work/translation/batches');
      const pkg = makeBatchPackage({
        packageId: 'pkg_oai_1',
        entryKey: 'base::q001.json::3::0',
        sourceText: 'Night City never sleeps.',
      });
      const customId = buildBatchCustomId(pkg.packageId, pkg.packageFingerprint);

      const resultsJsonl = JSON.stringify({
        custom_id: customId,
        response: {
          status_code: 200,
          body: {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    translations: [
                      {
                        entryKey: 'base::q001.json::3::0',
                        field: 'femaleVariant',
                        translation: 'Night City tidak pernah tidur.',
                        rawModelConfidence: 0.97,
                        uncertaintyReason: null,
                        glossaryTermsUsed: [],
                      },
                    ],
                  }),
                },
              },
            ],
            usage: {
              prompt_tokens: 220,
              completion_tokens: 25,
              prompt_tokens_details: { cached_tokens: 180 },
            },
          },
        },
      });

      const mockFetch = async (url, init) => {
        if (url === 'https://api.openai.com/v1/files' && init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'file_in_123' }), { status: 200 });
        }
        if (url === 'https://api.openai.com/v1/batches' && init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'batch_oai_001', status: 'validating' }), {
            status: 200,
          });
        }
        if (url === 'https://api.openai.com/v1/batches/batch_oai_001' && init.method === 'GET') {
          return new Response(
            JSON.stringify({ id: 'batch_oai_001', status: 'completed', output_file_id: 'file_out_456' }),
            { status: 200 }
          );
        }
        if (url === 'https://api.openai.com/v1/files/file_out_456/content') {
          return new Response(resultsJsonl, { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const submitted = await submitBatch({
        providerId: 'openai',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o-mini',
        packages: [pkg],
        batchDir,
        localBatchId: 'batch_oai_local',
        apiKey: 'sk-oai-batch',
        fetchFn: mockFetch,
      });
      assert.equal(submitted.manifest.inputFileId, 'file_in_123');
      assert.equal(submitted.manifest.providerBatchId, 'batch_oai_001');

      const polled = await pollBatchStatus({
        manifestPath: submitted.manifestPath,
        apiKey: 'sk-oai-batch',
        fetchFn: mockFetch,
      });
      assert.equal(polled.status, 'completed');
      assert.equal(polled.outputFileId, 'file_out_456');

      const ingest = await ingestBatchResults({
        manifestPath: submitted.manifestPath,
        projectRoot: tmpDir,
        pipelineCfg,
        glossaryStore,
        tmStore,
        reviewQueue,
        quotaGuard,
        textBaselineSha: '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE',
        apiKey: 'sk-oai-batch',
        fetchFn: mockFetch,
      });

      assert.equal(ingest.ingestedPackages, 1);
      assert.equal(ingest.tmRecorded, 1);
      assert.equal(ingest.tokenTotals.cachedInputTokens, 180);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports nanogpt config template, cache_read_input_tokens fallback, and explicitSystemCacheControl', async () => {
    const cfg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'config/translation-pipeline.json'), 'utf8')
    );
    const nano = cfg.providers.registry.nanogpt;
    assert.equal(nano.enabled, false);
    assert.equal(nano.autoFallback, false);
    assert.equal(nano.requiresExplicitApproval, true);
    assert.equal(nano.baseUrl, 'https://api.nano-gpt.com/api/v1');

    assert.deepEqual(
      extractCacheTokenUsage('openai_compatible', {
        usage: { cache_read_input_tokens: 123, cache_creation_input_tokens: 10 },
      }),
      { cachedInputTokens: 123, cacheCreationTokens: 10 }
    );

    let capturedBody = null;
    const adapter = new HttpAiAdapter({
      providerId: 'nanogpt',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.nano-gpt.com/api/v1',
      modelId: 'anthropic/claude-haiku-4.5',
      apiKeyEnvVar: 'TEST_NANOGPT_KEY',
      promptCaching: true,
      explicitSystemCacheControl: true,
      fetchFn: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
            usage: { prompt_tokens: 150, completion_tokens: 20, cache_read_input_tokens: 100 },
          }),
          { status: 200 }
        );
      },
    });

    process.env.TEST_NANOGPT_KEY = 'sk-nano-test';
    let resp;
    try {
      resp = await adapter.translateWorkPackage(makeRequestEnvelope());
    } finally {
      delete process.env.TEST_NANOGPT_KEY;
    }

    assert.ok(Array.isArray(capturedBody.messages[0].content));
    assert.deepEqual(capturedBody.messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.equal(resp.tokenUsage.cachedInputTokens, 100);
  });

  it('enforces run.lock on ingestBatchResults, recovers torn patch lines, and skips duplicate patchId writes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp77-batch-lock-'));
    try {
      const { pipelineCfg, glossaryStore, tmStore, reviewQueue, quotaGuard } = setupTempProject(tmpDir);
      const pkg = makeBatchPackage({
        packageId: 'pkg_lock_1',
        entryKey: 'base::q001.json::1::0',
        sourceText: 'Hello V',
      });
      const batchDir = path.join(tmpDir, 'work/translation/batches/run_lock_test');
      fs.mkdirSync(batchDir, { recursive: true });
      const resultsPath = path.join(batchDir, 'results.jsonl');
      const manifestPath = path.join(batchDir, 'batch-manifest.json');
      const customId = buildBatchCustomId(pkg.packageId, pkg.packageFingerprint);

      const writeManifest = () => {
        fs.writeFileSync(
          manifestPath,
          JSON.stringify(
            {
              schemaVersion: '5a.1.0',
              localBatchId: 'batch_lock_test',
              providerBatchId: 'msgbatch_lock',
              providerId: 'anthropic',
              protocol: 'anthropic',
              baseUrl: 'https://api.anthropic.com/v1',
              modelId: 'claude-haiku-4-5-20251001',
              adapterVersion: '5a.1.0',
              status: 'completed',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              ingestedPackageIds: [],
              failedPackages: [],
              packages: [
                {
                  packageId: pkg.packageId,
                  packageFingerprint: pkg.packageFingerprint,
                  requestId: pkg.requestEnvelope.requestId,
                  customId,
                  shardName: pkg.shardName,
                  promptVersion: pkg.requestEnvelope.promptVersion,
                  itemsMeta: pkg.itemsMeta,
                },
              ],
            },
            null,
            2
          ),
          'utf8'
        );
      };
      writeManifest();

      fs.writeFileSync(
        resultsPath,
        JSON.stringify({
          custom_id: customId,
          result: {
            type: 'succeeded',
            message: {
              usage: { input_tokens: 100, output_tokens: 20 },
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    translations: [
                      {
                        entryKey: 'base::q001.json::1::0',
                        field: 'femaleVariant',
                        translation: 'Halo V',
                        rawModelConfidence: 0.99,
                        uncertaintyReason: null,
                        glossaryTermsUsed: [],
                      },
                    ],
                  }),
                },
              ],
            },
          },
        }) + '\n',
        'utf8'
      );

      // 1. Active run.lock blocks ingestBatchResults
      const lockPath = path.join(tmpDir, pipelineCfg.workDirs.translationRoot, 'run.lock');
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, hostname: os.hostname(), runId: 'other_run', command: 'translate:mock' }),
        'utf8'
      );
      await assert.rejects(
        () =>
          ingestBatchResults({
            manifestPath,
            projectRoot: tmpDir,
            pipelineCfg,
            glossaryStore,
            tmStore,
            reviewQueue,
            quotaGuard,
            textBaselineSha: '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE',
            localResultsPath: resultsPath,
          }),
        ActiveRunLockError
      );
      fs.rmSync(lockPath, { force: true });

      // 2. Torn trailing line in patch shard is recovered, lock is released after run
      const patchShardPath = path.join(tmpDir, pipelineCfg.workDirs.patchesDir, pkg.shardName);
      fs.mkdirSync(path.dirname(patchShardPath), { recursive: true });
      fs.writeFileSync(patchShardPath, '{"torn_batch_patch": true', 'utf8');

      const first = await ingestBatchResults({
        manifestPath,
        projectRoot: tmpDir,
        pipelineCfg,
        glossaryStore,
        tmStore,
        reviewQueue,
        quotaGuard,
        textBaselineSha: '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE',
        localResultsPath: resultsPath,
      });
      assert.equal(first.patchedSlots, 1);
      assert.equal(fs.existsSync(lockPath), false);

      // 3. Simulate crash between patch append and manifest update -> patchId guard skips duplicate write
      writeManifest();
      const second = await ingestBatchResults({
        manifestPath,
        projectRoot: tmpDir,
        pipelineCfg,
        glossaryStore,
        tmStore,
        reviewQueue,
        quotaGuard,
        textBaselineSha: '5D311F42090AA4190186B00B45B06852832F3A3754F63E72AA77B4EBEB9A0DAE',
        localResultsPath: resultsPath,
      });
      assert.equal(second.patchedSlots, 0);
      assert.equal(recoverJsonlLog(patchShardPath).records.length, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
