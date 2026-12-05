import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertSchemaSupported, validateAgainstSchema } from '../scripts/lib/schema-validator.mjs';
import { validateFormattingTokens } from '../scripts/lib/validation-rules.mjs';
import { loadGlossaryStore, resolveCharacterProfile } from '../scripts/lib/glossary-store.mjs';
import { checkTier1TmIntegrity, loadTmStore, recordTmEntry } from '../scripts/lib/tm-store.mjs';
import {
  evaluateDntHardGuard,
  inspectWemAudioEvidence,
  hasMappedWemAudio,
  isChickenTestFileDnt,
  isDebugPrefixEntryDnt,
  isValidWemResPath,
  isWemDebugTagP1Review,
  normalizeDepotPath,
  DEFERRED_DEBUG_REVIEW_FILES,
  runPreAiCheck,
  runPostAiQa,
} from '../scripts/lib/qa-engine.mjs';
import { assignProductionWave, compileWorkPackageRequest } from '../scripts/lib/prompt-compiler.mjs';
import { UsageQuotaGuard, QuotaExhaustedError } from '../scripts/lib/quota-guard.mjs';
import {
  HttpAiAdapter,
  redactSecret,
  resolveProviderBaseUrl,
  estimateConservativeInputTokens,
} from '../scripts/lib/http-ai-adapter.mjs';
import { invokeAdapterWithRetry } from '../scripts/lib/ai-adapter.mjs';
import { loadReviewQueue, enqueueReviewItem, recordReviewDecision, buildRejectionIndex } from '../scripts/lib/review-queue.mjs';
import { runTranslationPipeline } from '../scripts/lib/translation-orchestrator.mjs';
import { parsePositiveIntFlag } from '../scripts/run-translation-pipeline.mjs';
import { appendJsonlChecked } from '../scripts/lib/translation-storage.mjs';
import { resolveAssemblyPlan } from '../scripts/lib/assembly-resolver.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';
import { captureContextBaseline } from '../scripts/lib/context-baseline.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');

const tempDirs = [];
function makeTempDir(prefix = 'cp77-5a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readSchema(name) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, name), 'utf8'));
}

async function buildIsolated5AFixture() {
  const root = makeTempDir('cp77-5a-e2e-');
  const gameRoot = path.join(root, 'game');
  const textArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
  fs.mkdirSync(path.dirname(textArch), { recursive: true });
  fs.writeFileSync(textArch, 'BASE_TEXT_5A', 'utf8');
  fs.writeFileSync(ctxArch, 'CTX_TEXT_5A', 'utf8');

  fs.mkdirSync(path.join(root, 'config', 'glossary'), { recursive: true });
  fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
  for (const sf of fs.readdirSync(SCHEMAS_DIR)) {
    fs.copyFileSync(path.join(SCHEMAS_DIR, sf), path.join(root, 'schemas', sf));
  }
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), path.join(root, 'config', 'translation-pipeline.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'), path.join(root, 'config', 'glossary', 'seed-glossary.json'));

  const cfg = {
    gameRoot,
    sourceArchives: { base: textArch },
    modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
    distDir: 'dist',
    workDirs: { reports: 'work/reports', inventoryJson: 'work/inventory/json', inventoryReports: 'work/reports/inventory' },
  };
  const contextCfg = {
    contextArchives: { base_audio: ctxArch },
    workDirs: { contextBundles: 'work/context/bundles', contextBaselineReport: 'work/reports/context-source-hashes.json' },
  };
  fs.writeFileSync(path.join(root, 'config', 'paths.json'), JSON.stringify(cfg, null, 2), 'utf8');
  fs.writeFileSync(path.join(root, 'config', 'context-sources.json'), JSON.stringify(contextCfg, null, 2), 'utf8');
  await captureSourceBaseline(cfg, root);
  await captureContextBaseline({ cfg, contextCfg, projectRoot: root });

  const onscreensRel = 'base\\onscreens\\onscreens.json';
  const subRel = 'base\\sub\\q.json';
  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'onscreens'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'reports', 'inventory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'context', 'bundles'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'work', 'reports', 'inventory-extraction.json'),
    JSON.stringify({
      status: 'completed',
      archives: {
        base: {
          pairedEntries: [
            { archiveEntry: onscreensRel, jsonRelativePath: 'onscreens\\onscreens.json.json', isNumericHash: false },
            { archiveEntry: subRel, jsonRelativePath: 'sub\\q.json.json', isNumericHash: false },
          ],
        },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'work', 'reports', 'inventory', 'file-inventory.json'),
    JSON.stringify({
      files: [
        { archive: 'base', resolvedPath: onscreensRel, rootType: 'localizationPersistenceOnScreenEntries', activeInRuntime: true, excludedFromActiveMetrics: false },
        { archive: 'base', resolvedPath: subRel, rootType: 'localizationPersistenceSubtitleEntries', activeInRuntime: true, excludedFromActiveMetrics: false },
      ],
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(root, 'work', 'inventory', 'json', 'base', 'onscreens', 'onscreens.json.json'),
    JSON.stringify({
      Data: {
        RootChunk: {
          root: {
            Data: {
              $type: 'localizationPersistenceOnScreenEntries',
              entries: [
                { primaryKey: '97053', secondaryKey: 'UI-EULA-EULAFullText', femaleVariant: 'CDPR EULA CONTRACT TEXT', maleVariant: '' },
                { primaryKey: '10', secondaryKey: 'UI-Settings-Audio', femaleVariant: 'Settings', maleVariant: '' },
              ],
            },
          },
        },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'work', 'inventory', 'json', 'base', 'sub', 'q.json.json'),
    JSON.stringify({
      Data: {
        RootChunk: {
          root: {
            Data: {
              $type: 'localizationPersistenceSubtitleEntries',
              entries: [
                { stringId: '100', femaleVariant: 'Hey V, nice Night City.', maleVariant: 'Hey man, nice Night City.' },
                { stringId: '101', femaleVariant: 'Meet me at Afterlife.', maleVariant: '' },
              ],
            },
          },
        },
      },
    }),
    'utf8'
  );

  const sha = 'A'.repeat(64);
  const mkB = (archive, depotPath, kind, cat, entryId, idx, sk, conf, speaker = null) =>
    JSON.stringify({
      schemaVersion: '4a.1.0',
      sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
      entryKey: `${archive}::${depotPath}::${entryId}::${idx}`,
      archive,
      depotPath,
      kind,
      category: cat,
      entryId,
      secondaryKey: sk,
      contextConfidence: conf,
      contextSourceKind: kind === 'onscreen' ? 'onscreen_secondary_key' : 'scene_resource',
      resolutionStatus: kind === 'onscreen' ? 'resolved_secondary_key' : 'resolved_direct',
      resolutionReason: 'fixture',
      evidence: [],
      sceneContext: speaker
        ? {
            selectedScenePath: 'base\\q.scene',
            selectedSceneFamily: 'base\\q.scene',
            multiSceneShared: false,
            isChoiceOption: false,
            speakerRawId: 1,
            speakerActorName: speaker,
            isPlayerSpeaker: false,
            addresseeRawId: 2,
            addresseeActorName: 'player',
            isPlayerAddressee: true,
            playerActorRawIds: [2],
            rawPlayerGenderMask: 3,
            playerGenderTarget: 'both',
            voParams: null,
            surroundingLocstringIds: { prev: [], next: [] },
            candidateScenes: [
              {
                archiveKey: 'base_gamedata',
                scenePath: 'base\\q.scene',
                sceneFamily: 'base\\q.scene',
                familyNormalized: true,
                versionTier: 'canonical',
                versionRank: 1,
                selected: true,
              },
            ],
          }
        : null,
      voiceoverContext: null,
      lengthContext: null,
      journalContext: null,
      conflicts: [],
    });

  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__onscreen_active.jsonl'),
    [
      mkB('base', onscreensRel, 'onscreen', 'onscreen_active', '97053', 0, 'UI-EULA-EULAFullText', 'secondary_key_only'),
      mkB('base', onscreensRel, 'onscreen', 'onscreen_active', '10', 1, 'UI-Settings-Audio', 'secondary_key_only'),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
    [
      mkB('base', subRel, 'subtitle', 'quest_main', '100', 0, null, 'direct_verified_scene', 'Johnny'),
      mkB('base', subRel, 'subtitle', 'quest_main', '101', 1, null, 'direct_verified_scene', 'Sobchak'),
    ].join('\n') + '\n',
    'utf8'
  );

  return root;
}

describe('5A Pre-Production Engineering & Linguistic Assets', () => {
  it('Tier 1 Markup Validator v2 protects <kiroshi>, <mothertongue>, </>, <Input>, <Image>, and ICU {COST,number,integer}', () => {
    // Valid Kiroshi (l and o verbatim, t translated)
    assert.equal(
      validateFormattingTokens(
        '<kiroshi l="jpn" o="もしもし、Vか" t="Good evening, V." b="" a=""/>',
        '<kiroshi l="jpn" o="もしもし、Vか" t="Selamat malam, V." b="" a=""/>'
      ).passed,
      true
    );
    // Modified Kiroshi o= attribute -> MUST FAIL
    assert.equal(
      validateFormattingTokens(
        '<kiroshi l="jpn" o="もしもし、Vか" t="Good evening, V." b="" a=""/>',
        '<kiroshi l="jpn" o="Halo, V" t="Selamat malam, V." b="" a=""/>'
      ).passed,
      false
    );

    // Valid Mothertongue (l and m verbatim)
    assert.equal(
      validateFormattingTokens(
        '<mothertongue l="jpn" m="kuso-ama" b="Rot in hell, " a="."/>',
        '<mothertongue l="jpn" m="kuso-ama" b="Mampus saja kau, " a="."/>'
      ).passed,
      true
    );
    // Modified Mothertongue m= -> MUST FAIL
    assert.equal(
      validateFormattingTokens(
        '<mothertongue l="jpn" m="kuso-ama" b="Rot in hell, " a="."/>',
        '<mothertongue l="jpn" m="brengsek" b="Mampus saja kau, " a="."/>'
      ).passed,
      false
    );

    // </> closing tag, <Input>, <Image>, ICU {COST,number,integer}
    assert.equal(
      validateFormattingTokens(
        '<Rich color="MainColors.Gold">Pay</> {COST,number,integer} <Input context="Combat" actionName="MeleeBlock" color="Tutorial.InputHint">',
        '<Rich color="MainColors.Gold">Bayar</> {COST,number,integer} <Input context="Combat" actionName="MeleeBlock" color="Tutorial.InputHint">'
      ).passed,
      true
    );
    assert.equal(
      validateFormattingTokens(
        '<Rich color="MainColors.Gold">Pay</>',
        '<Rich color="MainColors.Gold">Bayar</Rich>'
      ).passed,
      false
    );
    assert.equal(
      validateFormattingTokens('Cost: {COST,number,integer}', 'Biaya: {BIAYA,number,integer}').passed,
      false
    );
    assert.equal(
      validateFormattingTokens('<Image id="MappinIcons.QuestMappin" width="75">', '<Image id="Changed" width="75">').passed,
      false
    );
  });

  it('validates extended schemas, curated glossary, and distinguishes verified actorId vs alias', () => {
    assert.doesNotThrow(() => assertSchemaSupported(readSchema('glossary.schema.json')));
    assert.doesNotThrow(() => assertSchemaSupported(readSchema('ai-envelope.schema.json')));

    const gs = loadGlossaryStore(
      path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );
    assert.ok(gs.approvedTerms.length >= 40);
    assert.ok(gs.profileByActor.size >= 15);

    const exact = resolveCharacterProfile(gs, 'player');
    assert.equal(exact.matchedVia, 'verified_actor_id');
    const alias = resolveCharacterProfile(gs, 'Johnny Silverhand');
    assert.equal(alias.matchedVia, 'alias');
    assert.equal(alias.profile.actorId, 'johnny');
    const sobchak = resolveCharacterProfile(gs, 'River Ward');
    assert.equal(sobchak.matchedVia, 'alias');
    assert.equal(sobchak.profile.actorId, 'sobchak');
  });

  it('Legal EULA & Raw Debug JSON are hard-guarded as DNT in both QA and Assembly Resolver', async () => {
    const root = await buildIsolated5AFixture();
    const gs = loadGlossaryStore(
      path.join(root, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );

    const eulaDnt = evaluateDntHardGuard({
      entry: { entryKey: 'base::onscreens::97053::0', kind: 'onscreen', entryId: '97053', secondaryKey: 'UI-EULA-EULAFullText' },
      sourceText: 'CDPR EULA',
      glossaryStore: gs,
    });
    assert.equal(eulaDnt.blocked, true);
    assert.equal(eulaDnt.reason, 'LEGAL_EULA_DNT');

    const rawJsonDnt = evaluateDntHardGuard({
      entry: { entryKey: 'base::onscreens::1::1', kind: 'onscreen', entryId: '1', secondaryKey: 'UI-Other' },
      sourceText: '{\n "RootType": "toolsprvSingleElementClipboardHolder",\n "Data": {}\n}',
      glossaryStore: gs,
    });
    assert.equal(rawJsonDnt.blocked, true);
    assert.equal(rawJsonDnt.reason, 'RAW_DEBUG_JSON_DNT');

    // Also verified via resolveAssemblyPlan: EULA is counted in dntEvaluated
    const plan = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(plan.manifestPreview.counts.dntDecisions.evaluatedEntries, 1);
    assert.equal(plan.manifestPreview.dntAudit.evaluated, true);
  });

  it('Prompt Compiler, dual-variant co-batching, and wave reconciliation work deterministically', async () => {
    const root = await buildIsolated5AFixture();
    // Force maxEntries=1 on dialogue_conversational to prove dual-variant entry 100 (fv+mv) stays together!
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    pipeCfg.batchLimits.dialogue_conversational.maxEntries = 1;
    fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

    const res = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
    });

    assert.equal(res.waveReconciliation.reconciliationPassed, true);
    assert.equal(res.waveReconciliation.sumWaveUniqueEntries, 4);
    assert.equal(res.waveReconciliation.sumWaveSlots, 5);
    assert.equal(res.waveReconciliation.byWave.wave0_dnt_legal.breakdown.legalEulaDnt, 1);
    assert.equal(res.waveReconciliation.byWave.wave1_ui_systems.uniqueEntries, 1);
    assert.equal(res.waveReconciliation.byWave.wave2_main_quest.uniqueEntries, 2);

    // Check dual-variant co-batching: entry 100 (2 slots) + entry 101 (1 slot) + UI entry 10 (1 slot) = 3 packages (NOT 4!)
    assert.equal(res.totals.packagesPlanned, 3);
  });

  it('Absolute Rejection Memory blocks TM reuse & AI re-translation, and Review CLI v2 exports/imports batches with baseline+glossary', async () => {
    const root = await buildIsolated5AFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const tmSchema = readSchema('tm-record.schema.json');
    const reviewSchema = readSchema('review-queue-item.schema.json');

    const reviewsDir = path.join(root, pipeCfg.workDirs.reviewsDir);
    const tmDir = path.join(root, pipeCfg.workDirs.tmDir);
    const queue = loadReviewQueue({
      queuePath: path.join(reviewsDir, 'review-queue.jsonl'),
      decisionsPath: path.join(reviewsDir, 'decisions.jsonl'),
      reviewSchema,
    });
    const tmStore = loadTmStore({ ledgerPath: path.join(tmDir, 'tm-ledger.jsonl'), tmSchema });

    const item = enqueueReviewItem({
      queue,
      reviewSchema,
      priority: 'P1_INSUFFICIENT_CONTEXT',
      reasonCode: 'P1-A_unkeyed_onscreen',
      entryKey: 'base::base\\onscreens\\onscreens.json::10::1',
      field: 'femaleVariant',
      category: 'ui_menu_settings',
      sourceText: 'Settings',
      contextBundleRef: 'base__onscreen_active.jsonl#1',
      candidateTranslation: 'Setelan Buruk',
    });

    // Export via review-cli.mjs --export
    const batchFile = path.join(root, 'batch_out.json');
    const reviewCli = path.join(REPO_ROOT, 'scripts', 'review-cli.mjs');
    execFileSync(
      process.execPath,
      [reviewCli, '--project-root', root, '--export', batchFile, '--priority', 'P1_INSUFFICIENT_CONTEXT'],
      { encoding: 'utf8' }
    );
    const exported = JSON.parse(fs.readFileSync(batchFile, 'utf8'));
    assert.equal(exported.count, 1);
    exported.items[0].action = 'rejected';
    exported.items[0].note = 'Gunakan Pengaturan, bukan Setelan Buruk';
    fs.writeFileSync(batchFile, JSON.stringify(exported, null, 2), 'utf8');

    // Import via review-cli.mjs --import
    execFileSync(process.execPath, [reviewCli, '--project-root', root, '--import', batchFile], { encoding: 'utf8' });

    const reloadedQueue = loadReviewQueue({
      queuePath: path.join(reviewsDir, 'review-queue.jsonl'),
      decisionsPath: path.join(reviewsDir, 'decisions.jsonl'),
      reviewSchema,
    });
    const rejIdx = buildRejectionIndex([...reloadedQueue.decisionByReviewId.values()], reloadedQueue.items);
    const slotRej = rejIdx.get('base::base\\onscreens\\onscreens.json::10::1::femaleVariant');
    assert.ok(slotRej.rejectedHashes.size === 1);
    assert.equal(slotRej.latestNote, 'Gunakan Pengaturan, bukan Setelan Buruk');

    // TM reuse MUST be blocked when targetText matches rejectedHashes!
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: 'base::base\\onscreens\\onscreens.json::999::9',
        field: 'femaleVariant',
        sourceText: 'Settings',
        targetText: 'Setelan Buruk',
        category: 'ui_menu_settings',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'ai_qa_passed',
        humanApproved: false,
      },
    });
    const preBlocked = runPreAiCheck({
      entry: {
        entryKey: 'base::base\\onscreens\\onscreens.json::10::1',
        category: 'ui_menu_settings',
        kind: 'onscreen',
        secondaryKey: 'UI-Settings-Audio',
      },
      field: 'femaleVariant',
      sourceText: 'Settings',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      tmStore,
      pipelineCfg: pipeCfg,
      rejectionIndex: rejIdx,
    });
    assert.equal(preBlocked.action, 'translate_ai');

    // Post-AI QA MUST reject repeating the rejected candidate!
    const qa = runPostAiQa({
      item: { entryKey: 'base::base\\onscreens\\onscreens.json::10::1', field: 'femaleVariant', sourceText: 'Settings' },
      candidateTranslation: 'Setelan Buruk',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      pipelineCfg: pipeCfg,
      rejectedHashes: slotRej.rejectedHashes,
    });
    assert.equal(qa.hardGatePassed, false);
    assert.ok(qa.findings.some((f) => f.code === 'REJECTED_CANDIDATE_REPEAT'));
  });

  it('HttpAiAdapter (Qwen + Gemini) & Hard Quota Guard halt cleanly on mock fetch with zero paid fallback', async () => {
    const root = await buildIsolated5AFixture();

    let serverReqCount = 0;
    const mockFetchFn = async (url, init) => {
      serverReqCount++;
      const parsed = JSON.parse(init.body);
      if (String(url).includes('/chat/completions')) {
        assert.equal(parsed.max_tokens, 256);
        const promptLine = parsed.messages[0].content.split('\n').pop();
        const payload = JSON.parse(promptLine);
        const translations = payload.items.map((it) => ({
          entryKey: it.entryKey,
          field: it.field,
          translation: `(QWEN-MOCK) ${it.sourceText}`,
          rawModelConfidence: 0.95,
          uncertaintyReason: null,
          glossaryTermsUsed: [],
        }));
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ translations }) } }],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            }),
        };
      }
      if (String(url).includes(':generateContent')) {
        const promptLine = parsed.contents[0].parts[0].text.split('\n').pop();
        const payload = JSON.parse(promptLine);
        const translations = payload.items.map((it) => ({
          entryKey: it.entryKey,
          field: it.field,
          translation: `(GEMINI-MOCK) ${it.sourceText}`,
          rawModelConfidence: 0.94,
          uncertaintyReason: null,
          glossaryTermsUsed: [],
        }));
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ translations }) }] } }],
              usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 40 },
            }),
        };
      }
      return { ok: false, status: 404, text: async () => 'Not found' };
    };

    const prevQwenKey = process.env.TEST_QWEN_KEY;
    const prevGemKey = process.env.TEST_GEMINI_KEY;
    process.env.TEST_QWEN_KEY = 'secret-qwen-test-token-123';
    process.env.TEST_GEMINI_KEY = 'secret+gemini/key=456';

    try {
      assert.equal(
        redactSecret('Bearer secret-qwen-test-token-123 failed', 'secret-qwen-test-token-123'),
        'Bearer [REDACTED] failed'
      );
      assert.equal(
        redactSecret(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=${encodeURIComponent(process.env.TEST_GEMINI_KEY)}`,
          process.env.TEST_GEMINI_KEY
        ),
        'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent?key=[REDACTED]'
      );

      // Verify Gemini protocol adapter directly
      const gemAdapter = new HttpAiAdapter({
        providerId: 'gemini',
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        modelId: 'gemini-2.5-flash',
        apiKeyEnvVar: 'TEST_GEMINI_KEY',
        fetchFn: mockFetchFn,
      });
      const gemResp = await gemAdapter.translateWorkPackage({
        schemaVersion: '5a.1.0',
        requestId: 'req_gem_1',
        packageId: 'pkg_gem_1',
        packageFingerprint: 'A'.repeat(64),
        promptVersion: '4b.prompt.1.0',
        items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hello' }],
      });
      assert.equal(gemResp.translations[0].translation, '(GEMINI-MOCK) Hello');
      assert.equal(gemResp.tokenUsage.totalTokens, 120);

      // Verify Qwen + Hard Quota Guard halt inside runTranslationPipeline
      serverReqCount = 0;
      const ledgerPath = path.join(root, 'work', 'translation', 'quota', 'usage-ledger.jsonl');
      const quotaGuard = new UsageQuotaGuard({
        ledgerPath,
        limits: {
          'qwen::qwen-plus': { maxRequests: 1, maxTotalTokens: 2500, rpm: 60, tpm: 60000, maxConcurrency: 1 },
        },
        allowPaidFallback: false,
      });

      const qwenAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: 'openai_compatible',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        modelId: 'qwen-plus',
        apiKeyEnvVar: 'TEST_QWEN_KEY',
        maxOutputTokens: 256,
        quotaGuard,
        fetchFn: mockFetchFn,
      });

      // maxRequests=1 -> package 1 succeeds & checkpoints, package 2 hits Hard Quota Guard immediately (0 retries!)
      const res = await runTranslationPipeline({
        projectRoot: root,
        dryRun: false,
        provider: 'qwen',
        adapter: qwenAdapter,
        quotaGuard,
      });

      assert.equal(serverReqCount, 1);
      assert.equal(res.haltedReason, 'QUOTA_EXHAUSTED');
      assert.equal(res.totals.packagesExecuted, 1);
      assert.equal(fs.existsSync(path.join(root, 'work', 'translation', 'run.lock')), false);
      assert.equal(res.quotaSummary['qwen::qwen-plus'].requestsUsed, 1);
      assert.equal(res.quotaSummary['qwen::qwen-plus'].remainingRequests, 0);

      // Reloading UsageQuotaGuard from disk MUST remember the 1 used request and still block
      const reloadedGuard = new UsageQuotaGuard({
        ledgerPath,
        limits: { 'qwen::qwen-plus': { maxRequests: 1, maxTotalTokens: 1000 } },
      });
      assert.throws(() => reloadedGuard.assertWithinQuota('qwen', 'qwen-plus', 100), QuotaExhaustedError);
    } finally {
      if (prevQwenKey === undefined) delete process.env.TEST_QWEN_KEY;
      else process.env.TEST_QWEN_KEY = prevQwenKey;
      if (prevGemKey === undefined) delete process.env.TEST_GEMINI_KEY;
      else process.env.TEST_GEMINI_KEY = prevGemKey;
    }
  });

  it('compacts interleaved OnScreen sub-categories, aligns byCategory entries/slots/packages, and preserves waveReconciliation under --wave filter', async () => {
    const root = await buildIsolated5AFixture();
    const onscreensRel = 'base\\onscreens\\onscreens.json';
    const sha = 'A'.repeat(64);

    // Interleaved A-B-A-B OnScreen entries (ui_menu_settings and items_equipment alternating)
    fs.writeFileSync(
      path.join(root, 'work', 'inventory', 'json', 'base', 'onscreens', 'onscreens.json.json'),
      JSON.stringify({
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'localizationPersistenceOnScreenEntries',
                entries: [
                  { primaryKey: '10', secondaryKey: 'UI-Settings-Audio', femaleVariant: 'Audio', maleVariant: '' },
                  { primaryKey: '20', secondaryKey: 'Gameplay-Weapons-Rifle', femaleVariant: 'Rifle', maleVariant: '' },
                  { primaryKey: '11', secondaryKey: 'UI-Settings-Video', femaleVariant: 'Video', maleVariant: 'Video M' },
                  { primaryKey: '21', secondaryKey: 'Gameplay-Weapons-Pistol', femaleVariant: 'Pistol', maleVariant: '' },
                ],
              },
            },
          },
        },
      }),
      'utf8'
    );

    const mkOnscreenBundle = (id, idx, sk) =>
      JSON.stringify({
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
        entryKey: `base::${onscreensRel}::${id}::${idx}`,
        archive: 'base',
        depotPath: onscreensRel,
        kind: 'onscreen',
        category: 'onscreen_active',
        entryId: id,
        secondaryKey: sk,
        contextConfidence: 'secondary_key_only',
        contextSourceKind: 'onscreen_secondary_key',
        resolutionStatus: 'resolved_secondary_key',
        resolutionReason: 'fixture',
        evidence: [],
        sceneContext: null,
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      });

    fs.writeFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__onscreen_active.jsonl'),
      [
        mkOnscreenBundle('10', 0, 'UI-Settings-Audio'),
        mkOnscreenBundle('20', 1, 'Gameplay-Weapons-Rifle'),
        mkOnscreenBundle('11', 2, 'UI-Settings-Video'),
        mkOnscreenBundle('21', 3, 'Gameplay-Weapons-Pistol'),
      ].join('\n') + '\n',
      'utf8'
    );

    const res = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      waveFilter: 'wave1_ui_systems',
    });

    assert.equal(res.waveReconciliation.reconciliationPassed, true);
    assert.equal(res.waveReconciliation.totalBundlesStreamed, 6);
    assert.equal(res.waveReconciliation.sumWaveUniqueEntries, 6);
    assert.equal(res.waveReconciliation.totalSourceSlotsStreamed, 8);
    assert.equal(res.waveReconciliation.sumWaveSlots, 8);

    // Filtered totals should include only wave1_ui_systems (4 entries, 5 slots)
    assert.equal(res.totals.uniqueEntriesEvaluated, 4);
    assert.equal(res.totals.sourceSlotsEvaluated, 5);
    // Interleaved A-B-A-B compacted into 1 package per group = 2 packages total (NOT 4!)
    assert.equal(res.totals.packagesPlanned, 2);

    assert.equal(res.byCategory.onscreen_active, undefined);
    assert.equal(res.byCategory.quest_main, undefined);
    assert.deepEqual(
      {
        entries: res.byCategory.ui_menu_settings.entries,
        slots: res.byCategory.ui_menu_settings.slots,
        packages: res.byCategory.ui_menu_settings.packages,
      },
      { entries: 2, slots: 3, packages: 1 }
    );
    assert.deepEqual(
      {
        entries: res.byCategory.items_equipment.entries,
        slots: res.byCategory.items_equipment.slots,
        packages: res.byCategory.items_equipment.packages,
      },
      { entries: 2, slots: 2, packages: 1 }
    );
    assert.equal(fs.existsSync(path.join(root, 'work', 'translation')), false);
  });

  it('enforces in-flight token reservations, input+maxOutputTokens cap, fail-closed Qwen budget, 403 FreeTierOnly halt, and disabled DeepSeek/Gemini', async () => {
    // 1. In-flight reservation blocks concurrent callers past maxTotalTokens & maxRequests
    const concGuard = new UsageQuotaGuard({
      limits: { 'qwen::qwen-plus': { maxTotalTokens: 1000, maxRequests: 2, maxConcurrency: 2 } },
      requireExplicitBudget: true,
    });
    const r1 = await concGuard.acquireSlot('qwen', 'qwen-plus', 600);
    await assert.rejects(() => concGuard.acquireSlot('qwen', 'qwen-plus', 600), QuotaExhaustedError);
    concGuard.releaseSlot('qwen', 'qwen-plus', r1);
    const r2 = await concGuard.acquireSlot('qwen', 'qwen-plus', 600);
    concGuard.releaseSlot('qwen', 'qwen-plus', r2);

    const reqGuard = new UsageQuotaGuard({
      limits: { 'qwen::qwen-plus': { maxTotalTokens: 5000, maxRequests: 1, maxConcurrency: 2 } },
      requireExplicitBudget: true,
    });
    const rr1 = await reqGuard.acquireSlot('qwen', 'qwen-plus', 100);
    await assert.rejects(() => reqGuard.acquireSlot('qwen', 'qwen-plus', 100), QuotaExhaustedError);
    reqGuard.releaseSlot('qwen', 'qwen-plus', rr1);

    // 2. Missing/invalid Qwen budget fails closed
    const badGuard = new UsageQuotaGuard({
      limits: { 'qwen::qwen-plus': { maxTotalTokens: null } },
      requireExplicitBudget: true,
    });
    assert.throws(() => badGuard.assertWithinQuota('qwen', 'qwen-plus', 10), QuotaExhaustedError);

    const root = await buildIsolated5AFixture();
    const prevKey = process.env.TEST_AUDIT_QWEN_KEY;
    process.env.TEST_AUDIT_QWEN_KEY = 'audit-mock-key-123';
    try {
      // 3. Pre-flight input + maxOutputTokens cap blocks BEFORE fetchFn is called
      let fetchCalls = 0;
      const tightGuard = new UsageQuotaGuard({
        limits: { 'qwen::qwen-plus': { maxTotalTokens: 450, maxRequests: 5, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      const tightAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: 'openai_compatible',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        modelId: 'qwen-plus',
        apiKeyEnvVar: 'TEST_AUDIT_QWEN_KEY',
        maxOutputTokens: 500,
        quotaGuard: tightGuard,
        fetchFn: async () => {
          fetchCalls++;
          return { ok: true, status: 200, text: async () => '{}' };
        },
      });
      await assert.rejects(
        () =>
          tightAdapter.translateWorkPackage({
            schemaVersion: '5a.1.0',
            requestId: 'req_tight',
            packageId: 'pkg_tight',
            packageFingerprint: 'A'.repeat(64),
            promptVersion: '4b.prompt.1.0',
            items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hello' }],
          }),
        QuotaExhaustedError
      );
      assert.equal(fetchCalls, 0);

      // 4. Qwen HTTP 403 AllocationQuota.FreeTierOnly halts cleanly with 0 retries
      let freeTierCalls = 0;
      const freeTierGuard = new UsageQuotaGuard({
        limits: { 'qwen::qwen-plus': { maxTotalTokens: 10000, maxRequests: 5, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      const freeTierAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: 'openai_compatible',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        modelId: 'qwen-plus',
        apiKeyEnvVar: 'TEST_AUDIT_QWEN_KEY',
        maxOutputTokens: 256,
        quotaGuard: freeTierGuard,
        fetchFn: async () => {
          freeTierCalls++;
          return {
            ok: false,
            status: 403,
            text: async () =>
              JSON.stringify({
                error: { code: 'AllocationQuota.FreeTierOnly', message: 'Free tier quota exhausted' },
              }),
          };
        },
      });
      const haltRes = await runTranslationPipeline({
        projectRoot: root,
        dryRun: false,
        provider: 'qwen',
        adapter: freeTierAdapter,
        quotaGuard: freeTierGuard,
      });
      assert.equal(freeTierCalls, 1);
      assert.equal(haltRes.haltedReason, 'QUOTA_EXHAUSTED');
      assert.equal(fs.existsSync(path.join(root, 'work', 'translation', 'run.lock')), false);

      // 5. Disabled providers (deepseek, gemini) fail closed with no automatic fallback
      await assert.rejects(
        () => runTranslationPipeline({ projectRoot: root, dryRun: false, provider: 'deepseek' }),
        /disabled by configuration/
      );
      await assert.rejects(
        () => runTranslationPipeline({ projectRoot: root, dryRun: false, provider: 'gemini' }),
        /disabled by configuration/
      );

      // 6. Config with null Qwen maxTotalTokens fails closed before any HTTP call
      const cfgPath = path.join(root, 'config', 'translation-pipeline.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.providers.registry.qwen.freeTierQuota.maxTotalTokens = null;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
      await assert.rejects(
        () => runTranslationPipeline({ projectRoot: root, dryRun: false, provider: 'qwen' }),
        QuotaExhaustedError
      );
    } finally {
      if (prevKey === undefined) delete process.env.TEST_AUDIT_QWEN_KEY;
      else process.env.TEST_AUDIT_QWEN_KEY = prevKey;
    }
  });

  it('requires QwenCloud Singapore QWEN_BASE_URL (no legacy/Alibaba fallback), supports qwen3.7-plus + enable_thinking=false, and keeps DeepSeek/Gemini disabled', async () => {
    const realCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );
    const qwenCfg = realCfg.providers.registry.qwen;
    assert.equal(qwenCfg.defaultModel, 'qwen3.7-plus');
    assert.ok(qwenCfg.allowedModels.includes('qwen3.7-plus'));
    assert.equal(qwenCfg.baseUrl, null);
    assert.equal(qwenCfg.baseUrlEnvVar, 'QWEN_BASE_URL');
    assert.equal(qwenCfg.extraRequestBody?.enable_thinking, false);
    assert.equal(qwenCfg.maxOutputTokens, 4096);
    assert.equal(qwenCfg.freeTierQuota.maxConcurrency, 1);
    assert.equal(realCfg.providers.allowPaidFallback, false);
    assert.equal(realCfg.providers.registry.deepseek.enabled, false);
    assert.equal(realCfg.providers.registry.deepseek.autoFallback, false);
    assert.equal(realCfg.providers.registry.gemini.enabled, false);
    assert.equal(realCfg.providers.registry.gemini.autoFallback, false);

    const prevBaseUrl = process.env.QWEN_BASE_URL;
    const prevKey = process.env.TEST_QWEN_SGP_KEY;
    const root = await buildIsolated5AFixture();

    try {
      // 1. Missing QWEN_BASE_URL must fail closed (never fallback to legacy dashscope-intl)
      delete process.env.QWEN_BASE_URL;
      assert.throws(
        () =>
          resolveProviderBaseUrl({
            providerId: 'qwen',
            baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
            baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
            baseUrlPattern: qwenCfg.baseUrlPattern,
          }),
        /Missing required endpoint URL in environment variable "QWEN_BASE_URL"/
      );
      await assert.rejects(
        () => runTranslationPipeline({ projectRoot: root, dryRun: false, provider: 'qwen' }),
        /Missing required endpoint URL in environment variable "QWEN_BASE_URL"/
      );
      assert.equal(fs.existsSync(path.join(root, 'work', 'translation', 'run.lock')), false);

      // 2. Old Alibaba Cloud workspace-dedicated, legacy DashScope, token-plan, wrong-region, and non-HTTPS URLs must be rejected
      for (const badUrl of [
        'https://ws-pilot123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'http://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
        'https://cn-beijing.maas.qwencloudapi.com/compatible-mode/v1',
      ]) {
        process.env.QWEN_BASE_URL = badUrl;
        assert.throws(
          () =>
            resolveProviderBaseUrl({
              providerId: 'qwen',
              baseUrl: qwenCfg.baseUrl,
              baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
              baseUrlPattern: qwenCfg.baseUrlPattern,
            }),
          /Invalid base URL for provider "qwen"/
        );
      }

      // 3. Valid QwenCloud Singapore URL (with or without trailing slash) + qwen3.7-plus + enable_thinking=false + json_object + max_tokens
      process.env.QWEN_BASE_URL = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1';
      assert.equal(
        resolveProviderBaseUrl({
          providerId: 'qwen',
          baseUrl: qwenCfg.baseUrl,
          baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
          baseUrlPattern: qwenCfg.baseUrlPattern,
        }),
        'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1'
      );
      process.env.QWEN_BASE_URL = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1/';
      process.env.TEST_QWEN_SGP_KEY = 'mock-sgp-key-123';

      let capturedUrl = null;
      let capturedBody = null;
      const guard = new UsageQuotaGuard({
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 5, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });

      const adapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_SGP_KEY',
        maxOutputTokens: 512,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guard,
        fetchFn: async (url, init) => {
          capturedUrl = String(url);
          capturedBody = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        translations: [
                          {
                            entryKey: 'k1',
                            field: 'femaleVariant',
                            translation: 'Halo, V.',
                            rawModelConfidence: 0.96,
                            uncertaintyReason: null,
                            glossaryTermsUsed: [],
                          },
                        ],
                      }),
                    },
                  },
                ],
                usage: { prompt_tokens: 120, completion_tokens: 45 },
              }),
          };
        },
      });

      const resp = await adapter.translateWorkPackage({
        schemaVersion: '5a.1.0',
        requestId: 'req_sgp_1',
        packageId: 'pkg_sgp_1',
        packageFingerprint: 'A'.repeat(64),
        promptVersion: '4b.prompt.1.0',
        items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hello, V.' }],
      });

      assert.equal(
        capturedUrl,
        'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1/chat/completions'
      );
      assert.equal(capturedBody.model, 'qwen3.7-plus');
      assert.equal(capturedBody.enable_thinking, false);
      assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
      assert.equal(capturedBody.max_tokens, 512);
      assert.match(capturedBody.messages[0].content, /json/i);
      assert.equal(resp.translations[0].translation, 'Halo, V.');
      assert.equal(guard.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed, 165);
    } finally {
      if (prevBaseUrl === undefined) delete process.env.QWEN_BASE_URL;
      else process.env.QWEN_BASE_URL = prevBaseUrl;
      if (prevKey === undefined) delete process.env.TEST_QWEN_SGP_KEY;
      else process.env.TEST_QWEN_SGP_KEY = prevKey;
    }
  });

  it('defaults timeoutMs to 120000, reconciles timeout & HTTP error attempts, enforces max 2 attempts, and blocks total tokens > 10000', async () => {
    const realCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );
    const qwenCfg = realCfg.providers.registry.qwen;
    assert.equal(qwenCfg.timeoutMs, 120000);
    assert.equal(qwenCfg.defaultModel, 'qwen3.7-plus');
    assert.equal(qwenCfg.freeTierQuota.maxConcurrency, 1);
    assert.equal(realCfg.providers.allowPaidFallback, false);

    const prevBaseUrl = process.env.QWEN_BASE_URL;
    const prevKey = process.env.TEST_QWEN_QUOTA_KEY;
    process.env.QWEN_BASE_URL = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1';
    process.env.TEST_QWEN_QUOTA_KEY = 'mock-quota-key-123';

    try {
      const sampleReq = {
        schemaVersion: '5a.1.0',
        requestId: 'req_q_1',
        packageId: 'pkg_q_1',
        packageFingerprint: 'A'.repeat(64),
        promptVersion: '4b.prompt.1.0',
        items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Wake up, Samurai.' }],
      };

      // Default timeoutMs on HttpAiAdapter must be 120000
      const defaultAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_QUOTA_KEY',
      });
      assert.equal(defaultAdapter.timeoutMs, 120000);

      // 1. Timeout + retry enforces max 2 HTTP attempts and blocks 3rd BEFORE fetchFn is called
      const tmpDir1 = makeTempDir('cp77-5b-timeout-');
      const ledger1 = path.join(tmpDir1, 'usage-ledger.jsonl');
      const guard1 = new UsageQuotaGuard({
        ledgerPath: ledger1,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let timeoutFetchCalls = 0;
      const timeoutAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_QUOTA_KEY',
        maxOutputTokens: 256,
        timeoutMs: 30,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guard1,
        fetchFn: (_url, init) => {
          timeoutFetchCalls++;
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      });

      await assert.rejects(
        () =>
          invokeAdapterWithRetry(timeoutAdapter, sampleReq, {
            retryPolicy: { maxAdapterRetries: 5, baseBackoffMs: 1, maxBackoffMs: 5 },
          }),
        QuotaExhaustedError
      );
      assert.equal(timeoutFetchCalls, 2);
      assert.equal(guard1.getUsage('qwen', 'qwen3.7-plus').requestsUsed, 2);
      assert.equal(guard1.inFlight.get('qwen::qwen3.7-plus'), 0);
      assert.equal(guard1.inFlightReservedTokens.get('qwen::qwen3.7-plus'), 0);
      const ledger1Lines = fs.readFileSync(ledger1, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(ledger1Lines.length, 2);
      assert.ok(ledger1Lines.every((r) => r.outcome === 'timeout' && r.requests === 1));

      // 2. HTTP 500 error + retry enforces max 2 HTTP attempts and blocks 3rd BEFORE fetchFn is called
      const tmpDir2 = makeTempDir('cp77-5b-http500-');
      const ledger2 = path.join(tmpDir2, 'usage-ledger.jsonl');
      const guard2 = new UsageQuotaGuard({
        ledgerPath: ledger2,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let errFetchCalls = 0;
      const errAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_QUOTA_KEY',
        maxOutputTokens: 256,
        timeoutMs: 120000,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guard2,
        fetchFn: async () => {
          errFetchCalls++;
          return { ok: false, status: 500, text: async () => 'upstream error' };
        },
      });

      await assert.rejects(
        () =>
          invokeAdapterWithRetry(errAdapter, sampleReq, {
            retryPolicy: { maxAdapterRetries: 5, baseBackoffMs: 1, maxBackoffMs: 5 },
          }),
        QuotaExhaustedError
      );
      assert.equal(errFetchCalls, 2);
      assert.equal(guard2.getUsage('qwen', 'qwen3.7-plus').requestsUsed, 2);
      assert.equal(guard2.inFlight.get('qwen::qwen3.7-plus'), 0);
      assert.equal(guard2.inFlightReservedTokens.get('qwen::qwen3.7-plus'), 0);
      const ledger2Lines = fs.readFileSync(ledger2, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(ledger2Lines.length, 2);
      assert.ok(ledger2Lines.every((r) => r.outcome === 'http_error' && r.httpStatus === 500));

      // 3. Total tokens CANNOT exceed 10,000 across requests or retries
      const guard3 = new UsageQuotaGuard({
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 10, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let tokFetchCalls = 0;
      const tokAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_QUOTA_KEY',
        maxOutputTokens: 4096,
        timeoutMs: 120000,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guard3,
        fetchFn: async () => {
          tokFetchCalls++;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        translations: [
                          {
                            entryKey: 'k1',
                            field: 'femaleVariant',
                            translation: 'Bangun, Samurai.',
                            rawModelConfidence: 0.95,
                            uncertaintyReason: null,
                            glossaryTermsUsed: [],
                          },
                        ],
                      }),
                    },
                  },
                ],
                usage: { prompt_tokens: 4500, completion_tokens: 2000 },
              }),
          };
        },
      });

      await tokAdapter.translateWorkPackage(sampleReq);
      assert.equal(tokFetchCalls, 1);
      assert.equal(guard3.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed, 6500);
      // Next call needs estInput + 4096 > 3500 remaining -> MUST fail BEFORE fetchFn
      await assert.rejects(() => tokAdapter.translateWorkPackage(sampleReq), QuotaExhaustedError);
      assert.equal(tokFetchCalls, 1);
      assert.ok(guard3.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed <= 10000);
      assert.equal(guard3.inFlight.get('qwen::qwen3.7-plus'), 0);
      assert.equal(guard3.inFlightReservedTokens.get('qwen::qwen3.7-plus'), 0);
    } finally {
      if (prevBaseUrl === undefined) delete process.env.QWEN_BASE_URL;
      else process.env.QWEN_BASE_URL = prevBaseUrl;
      if (prevKey === undefined) delete process.env.TEST_QWEN_QUOTA_KEY;
      else process.env.TEST_QWEN_QUOTA_KEY = prevKey;
    }
  });

  it('charges full reservedTokens on timeout & network_error, blocks 2nd attempt past 10000 worst-case, and releases pre-dispatch failures', async () => {
    const realCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );
    const qwenCfg = realCfg.providers.registry.qwen;

    // 1. Verify conservative / 2.5 + 128 heuristic formula
    assert.equal(estimateConservativeInputTokens('a'.repeat(1000)), Math.ceil(1000 / 2.5) + 128);

    const prevBaseUrl = process.env.QWEN_BASE_URL;
    const prevKey = process.env.TEST_QWEN_CONS_KEY;
    process.env.QWEN_BASE_URL = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1';
    process.env.TEST_QWEN_CONS_KEY = 'mock-cons-key-123';

    try {
      // Large payload (~2500+ prompt chars -> estInput > 1100; + 4096 maxOutputTokens => reserved > 5200)
      // Two attempts would exceed 10000 -> Attempt 2 MUST be blocked BEFORE dispatch!
      const largeReq = {
        schemaVersion: '5a.1.0',
        requestId: 'req_large',
        packageId: 'pkg_large',
        packageFingerprint: 'A'.repeat(64),
        promptVersion: '4b.prompt.1.0',
        items: Array.from({ length: 12 }, (_, i) => ({
          entryKey: `base::base\\sub\\q.json::${i}::${i}`,
          field: 'femaleVariant',
          sourceText: `Line ${i}: Meet me at the Afterlife tonight, V. Bring the shard.`,
        })),
      };

      // A. Timeout charges full reservedTokens (estInput + maxOutputTokens) and blocks 2nd attempt
      const tmpTo = makeTempDir('cp77-cons-to-');
      const ledgerTo = path.join(tmpTo, 'usage-ledger.jsonl');
      const guardTo = new UsageQuotaGuard({
        ledgerPath: ledgerTo,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let toCalls = 0;
      const toAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_CONS_KEY',
        maxOutputTokens: 4096,
        timeoutMs: 30,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guardTo,
        fetchFn: (_url, init) => {
          toCalls++;
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      });

      await assert.rejects(
        () =>
          invokeAdapterWithRetry(toAdapter, largeReq, {
            retryPolicy: { maxAdapterRetries: 5, baseBackoffMs: 1, maxBackoffMs: 5 },
          }),
        QuotaExhaustedError
      );
      assert.equal(toCalls, 1); // 2nd and 3rd attempts NEVER dispatched!
      const toUsage = guardTo.getUsage('qwen', 'qwen3.7-plus');
      assert.equal(toUsage.requestsUsed, 1);
      assert.ok(toUsage.totalTokensUsed > 5000 && toUsage.totalTokensUsed <= 10000);
      assert.equal(toUsage.completionTokensUsed, 4096);
      assert.equal(
        guardTo.getSummary()['qwen::qwen3.7-plus'].remainingTokens,
        10000 - toUsage.totalTokensUsed
      );
      assert.equal(guardTo.inFlight.get('qwen::qwen3.7-plus'), 0);
      assert.equal(guardTo.inFlightReservedTokens.get('qwen::qwen3.7-plus'), 0);
      const toLedger = JSON.parse(fs.readFileSync(ledgerTo, 'utf8').trim());
      assert.equal(toLedger.outcome, 'timeout');
      assert.equal(toLedger.usageEstimated, true);

      // B. network_error after dispatch charges full reservedTokens and blocks 2nd attempt when > 10000
      const tmpNet = makeTempDir('cp77-cons-net-');
      const ledgerNet = path.join(tmpNet, 'usage-ledger.jsonl');
      const guardNet = new UsageQuotaGuard({
        ledgerPath: ledgerNet,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let netCalls = 0;
      const netAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_CONS_KEY',
        maxOutputTokens: 4096,
        timeoutMs: 120000,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guardNet,
        fetchFn: async () => {
          netCalls++;
          throw new Error('ECONNRESET');
        },
      });

      await assert.rejects(
        () =>
          invokeAdapterWithRetry(netAdapter, largeReq, {
            retryPolicy: { maxAdapterRetries: 5, baseBackoffMs: 1, maxBackoffMs: 5 },
          }),
        QuotaExhaustedError
      );
      assert.equal(netCalls, 1);
      const netUsage = guardNet.getUsage('qwen', 'qwen3.7-plus');
      assert.equal(netUsage.requestsUsed, 1);
      assert.equal(netUsage.completionTokensUsed, 4096);
      assert.equal(netUsage.totalTokensUsed, toUsage.totalTokensUsed);
      const netLedger = JSON.parse(fs.readFileSync(ledgerNet, 'utf8').trim());
      assert.equal(netLedger.outcome, 'network_error');
      assert.equal(netLedger.usageEstimated, true);

      // C. Smaller payload (2 * reservedTokens <= 10000) allows 2 identical network_error attempts and blocks 3rd
      const smallReq = {
        ...largeReq,
        requestId: 'req_small',
        packageId: 'pkg_small',
        items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hi.' }],
      };
      const guardSmall = new UsageQuotaGuard({
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      let smallCalls = 0;
      const smallAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_CONS_KEY',
        maxOutputTokens: 256,
        timeoutMs: 120000,
        extraRequestBody: qwenCfg.extraRequestBody,
        quotaGuard: guardSmall,
        fetchFn: async () => {
          smallCalls++;
          throw new Error('ECONNRESET');
        },
      });
      await assert.rejects(
        () =>
          invokeAdapterWithRetry(smallAdapter, smallReq, {
            retryPolicy: { maxAdapterRetries: 5, baseBackoffMs: 1, maxBackoffMs: 5 },
          }),
        QuotaExhaustedError
      );
      assert.equal(smallCalls, 2);
      assert.equal(guardSmall.getUsage('qwen', 'qwen3.7-plus').requestsUsed, 2);
      assert.ok(guardSmall.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed <= 10000);

      // D. Reliable pre-dispatch failure (fetchFn not callable after acquireSlot) releases slot with 0 token charge
      const guardPre = new UsageQuotaGuard({
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 2, maxConcurrency: 1 } },
        requireExplicitBudget: true,
      });
      const preAdapter = new HttpAiAdapter({
        providerId: 'qwen',
        protocol: qwenCfg.protocol,
        baseUrl: qwenCfg.baseUrl,
        baseUrlEnvVar: qwenCfg.baseUrlEnvVar,
        baseUrlPattern: qwenCfg.baseUrlPattern,
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_QWEN_CONS_KEY',
        maxOutputTokens: 256,
        quotaGuard: guardPre,
        fetchFn: null,
      });
      await assert.rejects(() => preAdapter.translateWorkPackage(smallReq), /fetchFn is not callable/);
      assert.equal(guardPre.getUsage('qwen', 'qwen3.7-plus').requestsUsed, 0);
      assert.equal(guardPre.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed, 0);
      assert.equal(guardPre.inFlight.get('qwen::qwen3.7-plus'), 0);
      assert.equal(guardPre.inFlightReservedTokens.get('qwen::qwen3.7-plus'), 0);
    } finally {
      if (prevBaseUrl === undefined) delete process.env.QWEN_BASE_URL;
      else process.env.QWEN_BASE_URL = prevBaseUrl;
      if (prevKey === undefined) delete process.env.TEST_QWEN_CONS_KEY;
      else process.env.TEST_QWEN_CONS_KEY = prevKey;
    }
  });

  it('enforces tightening-only --max-entries CLI & orchestrator limit without losing/duplicating items or altering in_progress checkpoints', async () => {
    const root = await buildIsolated5AFixture();
    const sha = 'A'.repeat(64);
    const subRel = 'base\\sub\\q.json';

    // Build 20 quest_main dialogue entries in one scene (config dialogue_conversational.maxEntries = 25, overlapLines = 3)
    const entries20 = Array.from({ length: 20 }, (_, i) => ({
      stringId: String(1000 + i),
      femaleVariant: `Dialogue line ${i} for V.`,
      maleVariant: '',
    }));
    fs.writeFileSync(
      path.join(root, 'work', 'inventory', 'json', 'base', 'sub', 'q.json.json'),
      JSON.stringify({
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'localizationPersistenceSubtitleEntries',
                entries: entries20,
              },
            },
          },
        },
      }),
      'utf8'
    );
    const bundles20 = entries20.map((e, idx) =>
      JSON.stringify({
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
        entryKey: `base::${subRel}::${e.stringId}::${idx}`,
        archive: 'base',
        depotPath: subRel,
        kind: 'subtitle',
        category: 'quest_main',
        entryId: e.stringId,
        secondaryKey: null,
        contextConfidence: 'direct_verified_scene',
        contextSourceKind: 'scene_resource',
        resolutionStatus: 'resolved_direct',
        resolutionReason: 'fixture',
        evidence: [],
        sceneContext: {
          selectedScenePath: 'base\\q.scene',
          selectedSceneFamily: 'base\\q.scene',
          multiSceneShared: false,
          isChoiceOption: false,
          speakerRawId: 1,
          speakerActorName: 'Johnny Silverhand',
          isPlayerSpeaker: false,
          addresseeRawId: 2,
          addresseeActorName: 'player',
          isPlayerAddressee: true,
          playerActorRawIds: [2],
          rawPlayerGenderMask: 3,
          playerGenderTarget: 'both',
          voParams: null,
        },
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      })
    );
    fs.writeFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
      bundles20.join('\n') + '\n',
      'utf8'
    );

    // 1. Without --max-entries: all 20 quest_main entries fit in 1 package (unchanged behavior)
    const defaultPlan = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      shardFilter: 'base__quest_main.jsonl',
      waveFilter: 'wave2_main_quest',
    });
    assert.equal(defaultPlan.totals.packagesPlanned, 1);

    // 2. With --max-entries 8 (CLI & orchestrator): splits into 3 packages (8, 8, 4) with overlap context
    const cliPath = path.join(REPO_ROOT, 'scripts', 'run-translation-pipeline.mjs');
    const cliDryOut = execFileSync(
      process.execPath,
      [
        cliPath,
        '--project-root',
        root,
        '--dry-run',
        '--shard',
        'base__quest_main.jsonl',
        '--wave',
        'wave2_main_quest',
        '--max-entries',
        '8',
      ],
      { encoding: 'utf8' }
    );
    const cliDrySummary = JSON.parse(cliDryOut);
    assert.equal(cliDrySummary.totals.packagesPlanned, 3);

    // 3. Invalid values (0, negative, decimal, non-numeric, empty) MUST be rejected
    for (const bad of ['0', '-5', '8.5', 'abc', '']) {
      assert.throws(() => parsePositiveIntFlag(bad, '--max-entries'), /must be a positive integer/);
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [cliPath, '--project-root', root, '--dry-run', `--max-entries=${bad}`],
            { encoding: 'utf8', stdio: 'pipe' }
          )
      );
    }
    for (const badVal of [0, -1, 8.5, '8']) {
      await assert.rejects(
        () => runTranslationPipeline({ projectRoot: root, dryRun: true, maxEntriesOverride: badVal }),
        /Invalid --max-entries/
      );
    }

    // 4. Values above configured batchLimits.*.maxEntries MUST be rejected (not silently accepted)
    await assert.rejects(
      () =>
        runTranslationPipeline({
          projectRoot: root,
          dryRun: true,
          shardFilter: 'base__quest_main.jsonl',
          waveFilter: 'wave2_main_quest',
          maxEntriesOverride: 26,
        }),
      /exceeds configured batchLimits/
    );
    await assert.rejects(
      () => runTranslationPipeline({ projectRoot: root, dryRun: true, maxEntriesOverride: 100 }),
      /exceeds configured batchLimits/
    );

    // 5. Execute with mock spy adapter + pre-existing in_progress checkpoint:
    //    verify package sizes [8, 8, 4], overlap [0, 3, 3], 0 lost/duplicated items, and prior in_progress preserved!
    const cpDir = path.join(root, 'work', 'translation', 'checkpoints');
    fs.mkdirSync(cpDir, { recursive: true });
    const cpPath = path.join(cpDir, 'checkpoints.jsonl');
    const priorRec = appendJsonlChecked(cpPath, {
      schemaVersion: '4b.1.0',
      runId: 'run_prior',
      packageId: 'pkg_prior',
      packageFingerprint: 'B'.repeat(64),
      state: 'in_progress',
      attempt: 1,
      errorClass: null,
      outputRecordCount: null,
      contentSha256: null,
      timestamp: '2026-11-26T00:00:00.000Z',
    });
    const priorInProgress = JSON.stringify(priorRec);

    const observedPackages = [];
    const spyAdapter = {
      providerId: 'mock',
      modelId: 'mock-id-v1',
      modelVersion: '1.0.0',
      adapterVersion: '4b.1.0',
      async translateWorkPackage(reqEnv) {
        observedPackages.push({
          packageId: reqEnv.packageId,
          itemCount: reqEnv.items.length,
          overlapCount: reqEnv.packageContext.overlapContextLines.length,
        });
        return {
          schemaVersion: reqEnv.schemaVersion,
          envelopeType: 'response',
          requestId: reqEnv.requestId,
          packageId: reqEnv.packageId,
          packageFingerprint: reqEnv.packageFingerprint,
          providerId: 'mock',
          modelId: 'mock-id-v1',
          modelVersion: '1.0.0',
          adapterVersion: '4b.1.0',
          promptVersion: reqEnv.promptVersion,
          translations: reqEnv.items.map((it) => ({
            entryKey: it.entryKey,
            field: it.field,
            translation: `(ID) ${it.sourceText}`,
            rawModelConfidence: 0.99,
            uncertaintyReason: null,
            glossaryTermsUsed: [],
          })),
          tokenUsage: { promptTokens: 10, completionTokens: 10, totalTokens: 20, estimatedCostUsd: 0 },
          latencyMs: 1,
        };
      },
    };

    const execSummary = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
      adapter: spyAdapter,
      shardFilter: 'base__quest_main.jsonl',
      waveFilter: 'wave2_main_quest',
      maxEntriesOverride: 8,
    });

    assert.equal(execSummary.totals.packagesExecuted, 3);
    assert.deepEqual(
      observedPackages.map((p) => p.itemCount),
      [8, 8, 4]
    );
    assert.deepEqual(
      observedPackages.map((p) => p.overlapCount),
      [0, 3, 3]
    );

    const patchLines = fs
      .readFileSync(path.join(root, 'work', 'translation', 'patches', 'base__quest_main.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(patchLines.length, 20);
    assert.equal(new Set(patchLines.map((p) => `${p.entryKey}::${p.field}`)).size, 20);

    const cpLinesAfter = fs.readFileSync(path.join(cpDir, 'checkpoints.jsonl'), 'utf8').trim().split('\n');
    assert.equal(cpLinesAfter[0], priorInProgress);
    assert.equal(cpLinesAfter.filter((l) => JSON.parse(l).state === 'completed').length, 3);
  });

  it('Debug DNT Hard Guard (T1-T9, T4a-T4c): chicken_test, [db_db], WEM evidence tiers, K4 deferral, and false-positive protection', async () => {
    const root = await buildIsolated5AFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const gs = loadGlossaryStore(
      path.join(root, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );

    const mkSubBundle = ({
      entryKey,
      depotPath,
      entryId = '100',
      category = 'quest_main',
      contextConfidence = 'direct_verified_scene',
      selectedScenePath = null,
      candidateScenes = null,
      voiceoverContext = null,
      lengthContext = null,
      evidence = [],
    }) => ({
      entryKey,
      archive: 'base',
      depotPath,
      kind: 'subtitle',
      category,
      entryId,
      secondaryKey: null,
      contextConfidence,
      evidence,
      sceneContext: selectedScenePath
        ? {
            selectedScenePath,
            selectedSceneFamily: selectedScenePath,
            multiSceneShared: false,
            isChoiceOption: true,
            speakerRawId: 0,
            speakerActorName: 'player',
            isPlayerSpeaker: true,
            addresseeRawId: null,
            addresseeActorName: null,
            isPlayerAddressee: false,
            playerActorRawIds: [0],
            rawPlayerGenderMask: 3,
            playerGenderTarget: 'both',
            voParams: null,
            surroundingLocstringIds: { prev: [], next: [] },
            candidateScenes:
              candidateScenes ??
              [
                {
                  archiveKey: 'base_gamedata',
                  scenePath: selectedScenePath,
                  sceneFamily: selectedScenePath,
                  familyNormalized: true,
                  versionTier: 'canonical',
                  versionRank: 3000000,
                  selected: true,
                },
              ],
          }
        : null,
      voiceoverContext,
      lengthContext,
    });

    // T1 & T2: CHICKEN_TEST_FILE_DNT positive cases (underscore and non-underscore variants) + pre-AI check
    const chicken1 = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json::1664748155167592448::0',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
    });
    const dntT1 = evaluateDntHardGuard({ entry: chicken1, sourceText: 'Start', glossaryStore: gs });
    assert.equal(dntT1.blocked, true);
    assert.equal(dntT1.reason, 'CHICKEN_TEST_FILE_DNT');
    const waveT1 = assignProductionWave({ bundle: chicken1, femaleVariant: 'Start', glossaryStore: gs });
    assert.equal(waveT1.wave, 'wave0_dnt_legal');
    assert.equal(waveT1.subReason, 'chickenTestFileDnt');
    const preT1 = runPreAiCheck({
      entry: chicken1,
      field: 'femaleVariant',
      sourceText: 'Start',
      contextBundle: chicken1,
      glossaryStore: gs,
      pipelineCfg: pipeCfg,
    });
    assert.equal(preT1.action, 'keep_english_credits');
    assert.equal(preT1.dnt.reason, 'CHICKEN_TEST_FILE_DNT');

    const chicken2 = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q115\\q115_00_chickentest.json::1::0',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q115\\q115_00_chickentest.json',
      selectedScenePath: 'base\\quest\\main_quests\\part1\\q115\\test\\q115_00_chickentest.scene',
    });
    assert.equal(evaluateDntHardGuard({ entry: chicken2, sourceText: 'Beginning', glossaryStore: gs }).reason, 'CHICKEN_TEST_FILE_DNT');

    // T3: DEBUG_PREFIX_ENTRY_DNT is entry-level only on mixed gameplay files
    const mixedGameplay = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json::10::27',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_00d_leaving.scene',
    });
    const dntT3Debug = evaluateDntHardGuard({ entry: mixedGameplay, sourceText: '[db_db]FULL SCREEN', glossaryStore: gs });
    assert.equal(dntT3Debug.blocked, true);
    assert.equal(dntT3Debug.reason, 'DEBUG_PREFIX_ENTRY_DNT');
    assert.equal(
      assignProductionWave({ bundle: mixedGameplay, femaleVariant: '[db_db]FULL SCREEN', glossaryStore: gs }).subReason,
      'debugPrefixEntryDnt'
    );
    const dntT3Normal = evaluateDntHardGuard({ entry: mixedGameplay, sourceText: 'Good work.', glossaryStore: gs });
    assert.equal(dntT3Normal.blocked, false);

    // T4a: voiceovermap WITHOUT valid .wem path is NOT valid WEM audio
    const voMapOnlyNoChunks = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json::11::28',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_00d_leaving.scene',
      evidence: [{ sourceKind: 'voiceovermap', relationType: 'stringId_exact_match', archiveKey: 'base_voice', resourcePath: 'standard', matchedKey: '11', detail: 'map only' }],
    });
    const evT4a1 = inspectWemAudioEvidence(voMapOnlyNoChunks);
    assert.equal(evT4a1.status, 'voiceovermap_without_wem');
    assert.equal(evT4a1.hasWemAudio, false);
    assert.equal(hasMappedWemAudio(voMapOnlyNoChunks), false);
    assert.equal(evaluateDntHardGuard({ entry: voMapOnlyNoChunks, sourceText: '[db_db]HOLOCALL', glossaryStore: gs }).reason, 'DEBUG_PREFIX_ENTRY_DNT');

    const voEmptyResPath = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json::12::1',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
      voiceoverContext: {
        stringId: '12',
        channels: ['standard'],
        hasGenderedVo: false,
        genderedVoConflict: false,
        inferredSpeakerHint: null,
        chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: '', maleResPath: 'not_a_wem.json', hasGenderedVo: false }],
      },
    });
    const evT4a2 = inspectWemAudioEvidence(voEmptyResPath);
    assert.equal(evT4a2.status, 'voiceovermap_without_wem');
    assert.equal(hasMappedWemAudio(voEmptyResPath), false);
    assert.equal(evaluateDntHardGuard({ entry: voEmptyResPath, sourceText: 'Radio Tower', glossaryStore: gs }).reason, 'CHICKEN_TEST_FILE_DNT');

    // T4b: WEM available (Tier A: mq062_15 style + Tier B: common style without lengthContext)
    const mq062WemEntry = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json::5504767098431107084::69',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json',
      category: 'quest_minor',
      contextConfidence: 'inferred_vo_only',
      voiceoverContext: {
        stringId: '5504767098431107084',
        channels: ['holocall', 'standard'],
        hasGenderedVo: false,
        genderedVoConflict: false,
        inferredSpeakerHint: null,
        chunkRecords: [
          {
            archiveKey: 'base_voice',
            channel: 'standard',
            femaleResPath: 'base\\localization\\en-us\\vo\\mq062_inmate_6_mq062_hook_briefing_audiocall_f_4c64dc82b13e700c.wem',
            maleResPath: 'base\\localization\\en-us\\vo\\mq062_inmate_6_mq062_hook_briefing_audiocall_f_4c64dc82b13e700c.wem',
            hasGenderedVo: false,
          },
        ],
      },
      lengthContext: { stringId: '5504767098431107084', femaleLength: 2.578, maleLength: 2.578, sourcePath: 'len.json', lengthConflict: false },
    });
    const evT4bTierA = inspectWemAudioEvidence(mq062WemEntry);
    assert.equal(evT4bTierA.status, 'wem_path_and_duration');
    assert.equal(hasMappedWemAudio(mq062WemEntry), true);
    assert.equal(evaluateDntHardGuard({ entry: mq062WemEntry, sourceText: '[pl_pl][db_db][PL][db_db]Who there?', glossaryStore: gs }).blocked, false);
    assert.equal(evaluateDntHardGuard({ entry: mq062WemEntry, sourceText: '[db_db]Who there?', glossaryStore: gs }).blocked, false);
    assert.equal(
      assignProductionWave({ bundle: mq062WemEntry, femaleVariant: '[pl_pl][db_db][PL][db_db]Who there?', glossaryStore: gs }).wave,
      'wave5_p1_risk'
    );
    const qaMq062 = runPostAiQa({
      item: { entryKey: mq062WemEntry.entryKey, field: 'femaleVariant', sourceText: '[pl_pl][db_db][PL][db_db]Who there?' },
      candidateTranslation: '[pl_pl][db_db][PL][db_db]Siapa di sana?',
      contextBundle: mq062WemEntry,
      pipelineCfg: pipeCfg,
    });
    assert.equal(qaMq062.routingDecision, 'route_human_review');
    assert.equal(qaMq062.reviewPriority, 'P1_INSUFFICIENT_CONTEXT');
    assert.ok(qaMq062.findings.some((f) => f.code === 'DEBUG_TAG_REQUIRES_HUMAN_REVIEW'));

    const tierBCommonWem = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\open_world\\voicesets\\vset_x.json::20::0',
      depotPath: 'base\\localization\\en-us\\subtitles\\open_world\\voicesets\\vset_x.json',
      category: 'dialogue_voiceset',
      voiceoverContext: {
        stringId: '20',
        channels: ['common'],
        hasGenderedVo: false,
        genderedVoConflict: false,
        inferredSpeakerHint: null,
        chunkRecords: [{ archiveKey: 'base_audio', channel: 'common', femaleResPath: 'base\\localization\\common\\vo\\line_f_1234.wem', maleResPath: '', hasGenderedVo: false }],
      },
      lengthContext: null,
    });
    assert.equal(inspectWemAudioEvidence(tierBCommonWem).status, 'wem_path_only');
    assert.equal(hasMappedWemAudio(tierBCommonWem), true);
    assert.equal(evaluateDntHardGuard({ entry: tierBCommonWem, sourceText: '[db_db]Line with common WEM', glossaryStore: gs }).blocked, false);

    // T4c: No voiceover evidence
    const noVoEntry = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json::21::29',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_00d_leaving.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_00d_leaving.scene',
      evidence: [{ sourceKind: 'scene', relationType: 'locstringId_ruid_choice_option', archiveKey: 'base_gamedata', resourcePath: 'q001_00d_leaving.scene', matchedKey: '21', detail: 'choice' }],
    });
    assert.equal(inspectWemAudioEvidence(noVoEntry).status, 'none');
    assert.equal(hasMappedWemAudio(noVoEntry), false);
    assert.equal(evaluateDntHardGuard({ entry: noVoEntry, sourceText: '[db_db]No VO', glossaryStore: gs }).reason, 'DEBUG_PREFIX_ENTRY_DNT');

    // T5: chicken_test entry with valid WEM audio must NOT be DNT-blocked
    const chickenWithWem = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json::30::2',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
      voiceoverContext: tierBCommonWem.voiceoverContext,
    });
    assert.equal(isChickenTestFileDnt(chickenWithWem), false);
    assert.equal(evaluateDntHardGuard({ entry: chickenWithWem, sourceText: 'Start', glossaryStore: gs }).blocked, false);

    // T6: chicken_test without sceneContext or with non-chicken candidateScenes must NOT trigger CHICKEN_TEST_FILE_DNT
    const chickenNoScene = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json::31::3',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      selectedScenePath: null,
    });
    assert.equal(isChickenTestFileDnt(chickenNoScene), false);

    const chickenMixedScene = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q003\\q003_chicken_test.json::32::91',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q003\\q003_chicken_test.json',
      selectedScenePath: 'base\\quest\\main_quests\\prologue\\q003\\test\\q003_chicken_test.scene',
      candidateScenes: [
        { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\main_quests\\prologue\\q003\\test\\q003_chicken_test.scene', sceneFamily: 'f1', familyNormalized: true, versionTier: 'canonical', versionRank: 3000000, selected: true },
        { archiveKey: 'base_gamedata', scenePath: 'base\\quest\\main_quests\\part1\\q105\\scenes\\q105_11_judys_evelyn.scene', sceneFamily: 'f2', familyNormalized: true, versionTier: 'canonical', versionRank: 3000000, selected: false },
      ],
    });
    assert.equal(isChickenTestFileDnt(chickenMixedScene), false);

    // T7: All 4 deferred K4 files stay out of automatic DNT and route to human review
    assert.equal(DEFERRED_DEBUG_REVIEW_FILES.size, 4);
    for (const k4Path of DEFERRED_DEBUG_REVIEW_FILES) {
      const k4Entry = mkSubBundle({
        entryKey: `base::${k4Path}::40::0`,
        depotPath: k4Path,
        category: 'quest_minor',
        selectedScenePath: 'base\\quest\\minor_quests\\mq000\\scenes\\mq000_02_decorations.scene',
      });
      assert.equal(isDebugPrefixEntryDnt(k4Entry, '[db_db]No Life 3'), false);
      assert.equal(evaluateDntHardGuard({ entry: k4Entry, sourceText: '[db_db]No Life 3', glossaryStore: gs }).blocked, false);
      const qaK4 = runPostAiQa({
        item: { entryKey: k4Entry.entryKey, field: 'femaleVariant', sourceText: '[db_db]No Life 3' },
        candidateTranslation: '[db_db]No Life 3',
        contextBundle: k4Entry,
        pipelineCfg: pipeCfg,
      });
      assert.equal(qaK4.routingDecision, 'route_human_review');
      assert.ok(qaK4.findings.some((f) => f.code === 'DEBUG_TAG_REQUIRES_HUMAN_REVIEW'));
    }

    // T8: False-positive protection (*_test.json, *_setup.json, K2 non-[db_db])
    const lakeTest = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\sq030\\sq030_05_lake_test.json::50::3',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\sq030\\sq030_05_lake_test.json',
      category: 'quest_side',
      selectedScenePath: 'base\\quest\\side_quests\\sq030\\scenes\\sq030_05_lake_test.scene',
    });
    assert.equal(evaluateDntHardGuard({ entry: lakeTest, sourceText: 'Next up – sound check.', glossaryStore: gs }).blocked, false);

    const q112Setup = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q112\\q112_000_setup.json::51::0',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q112\\q112_000_setup.json',
      selectedScenePath: 'base\\quest\\main_quests\\part1\\q112\\scenes\\q112_000_setup.scene',
    });
    assert.equal(evaluateDntHardGuard({ entry: q112Setup, sourceText: '[GT] Choose another part of the quest', glossaryStore: gs }).blocked, false);

    const cp77DebugNonDb = mkSubBundle({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\cp77\\cp77_debug_central.json::52::41',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\cp77\\cp77_debug_central.json',
      category: 'unknown',
      selectedScenePath: 'base\\quest\\test\\cp77_debug_central.scene',
    });
    assert.equal(evaluateDntHardGuard({ entry: cp77DebugNonDb, sourceText: '[pl_pl]Enable Open World', glossaryStore: gs }).blocked, false);

    // T9: Precedence preservation (LEGAL_EULA_DNT, RAW_DEBUG_JSON_DNT, CREDITS_PERSON_OR_CREW_DNT)
    assert.equal(
      evaluateDntHardGuard({
        entry: { entryKey: 'base::onscreens::97053::0', kind: 'onscreen', entryId: '97053', secondaryKey: 'UI-EULA-EULAFullText' },
        sourceText: '[db_db]EULA',
        glossaryStore: gs,
      }).reason,
      'LEGAL_EULA_DNT'
    );
    assert.equal(
      evaluateDntHardGuard({
        entry: { entryKey: 'base::onscreens::1::1', kind: 'onscreen', entryId: '1', secondaryKey: 'UI-Other' },
        sourceText: '{"RootType": "toolsprvSingleElementClipboardHolder"}',
        glossaryStore: gs,
      }).reason,
      'RAW_DEBUG_JSON_DNT'
    );
    assert.equal(
      evaluateDntHardGuard({
        entry: { entryKey: 'base::onscreens::2::2', kind: 'onscreen', category: 'ui_credits', entryId: '2', secondaryKey: 'UI-Credits-Crew' },
        sourceText: '[db_db]Jane Doe',
        glossaryStore: gs,
      }).reason,
      'CREDITS_PERSON_OR_CREW_DNT'
    );
  });

  it('Wave reconciliation (T11) tracks chickenTestFileDnt and debugPrefixEntryDnt cleanly in dry-run', async () => {
    const root = await buildIsolated5AFixture();

    // Add a chicken_test entry and a [db_db] entry in base__quest_main
    const q000Sub = {
      Data: {
        RootChunk: {
          root: {
            Data: {
              $type: 'localizationPersistenceSubtitleEntries',
              entries: [
                { $type: 'localizationPersistenceSubtitleEntry', stringId: '2001', femaleVariant: 'Start', maleVariant: '' },
              ],
            },
          },
        },
      },
    };
    const invJsonBase = path.join(root, 'work', 'inventory', 'json', 'base');
    fs.writeFileSync(
      path.join(invJsonBase, 'sub', 'q000_00_chicken_test.json.json'),
      JSON.stringify(q000Sub, null, 2),
      'utf8'
    );
    const invExtPath = path.join(root, 'work', 'reports', 'inventory-extraction.json');
    const invExt = JSON.parse(fs.readFileSync(invExtPath, 'utf8'));
    invExt.archives.base.pairedEntries.push({
      archiveEntry: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      isNumericHash: false,
      rawRelativePath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
      jsonRelativePath: 'sub\\q000_00_chicken_test.json.json',
    });
    fs.writeFileSync(invExtPath, JSON.stringify(invExt, null, 2), 'utf8');

    const qMainPath = path.join(invJsonBase, 'sub', 'q.json.json');
    const qMainDoc = JSON.parse(fs.readFileSync(qMainPath, 'utf8'));
    const dbIdx = qMainDoc.Data.RootChunk.root.Data.entries.length;
    qMainDoc.Data.RootChunk.root.Data.entries.push({
      $type: 'localizationPersistenceSubtitleEntry',
      stringId: '2002',
      femaleVariant: '[db_db]HOLOCALL',
      maleVariant: '',
    });
    fs.writeFileSync(qMainPath, JSON.stringify(qMainDoc, null, 2), 'utf8');

    const bundleSchema = readSchema('context-bundle.schema.json');
    const srcBaseline = JSON.parse(fs.readFileSync(path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'), 'utf8').trim().split('\n')[0]).sourceBaselineSha256;
    const extraBundles = [
      {
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: srcBaseline,
        entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json::2001::0',
        archive: 'base',
        depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json',
        kind: 'subtitle',
        category: 'quest_main',
        entryId: '2001',
        secondaryKey: null,
        contextConfidence: 'direct_verified_scene',
        contextSourceKind: 'scene_resource',
        resolutionStatus: 'resolved_direct',
        resolutionReason: 'Matched chicken_test scene',
        evidence: [],
        sceneContext: {
          selectedScenePath: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
          selectedSceneFamily: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
          multiSceneShared: false,
          isChoiceOption: true,
          speakerRawId: 0,
          speakerActorName: 'player',
          isPlayerSpeaker: true,
          addresseeRawId: null,
          addresseeActorName: null,
          isPlayerAddressee: false,
          playerActorRawIds: [0],
          rawPlayerGenderMask: 3,
          playerGenderTarget: 'both',
          voParams: null,
          surroundingLocstringIds: { prev: [], next: [] },
          candidateScenes: [
            {
              archiveKey: 'base_gamedata',
              scenePath: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
              sceneFamily: 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene',
              familyNormalized: true,
              versionTier: 'canonical',
              versionRank: 3000000,
              selected: true,
            },
          ],
        },
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      },
      {
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: srcBaseline,
        entryKey: `base::base\\sub\\q.json::2002::${dbIdx}`,
        archive: 'base',
        depotPath: 'base\\sub\\q.json',
        kind: 'subtitle',
        category: 'quest_main',
        entryId: '2002',
        secondaryKey: null,
        contextConfidence: 'direct_verified_scene',
        contextSourceKind: 'scene_resource',
        resolutionStatus: 'resolved_direct',
        resolutionReason: 'Matched scene',
        evidence: [],
        sceneContext: {
          selectedScenePath: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene',
          selectedSceneFamily: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene',
          multiSceneShared: false,
          isChoiceOption: true,
          speakerRawId: 0,
          speakerActorName: 'player',
          isPlayerSpeaker: true,
          addresseeRawId: null,
          addresseeActorName: null,
          isPlayerAddressee: false,
          playerActorRawIds: [0],
          rawPlayerGenderMask: 3,
          playerGenderTarget: 'both',
          voParams: null,
          surroundingLocstringIds: { prev: [], next: [] },
          candidateScenes: [
            {
              archiveKey: 'base_gamedata',
              scenePath: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene',
              sceneFamily: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene',
              familyNormalized: true,
              versionTier: 'canonical',
              versionRank: 3000000,
              selected: true,
            },
          ],
        },
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      },
    ];
    for (const eb of extraBundles) {
      assert.equal(validateAgainstSchema(bundleSchema, eb).passed, true);
      fs.appendFileSync(path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'), `${JSON.stringify(eb)}\n`, 'utf8');
    }

    const dry = await runTranslationPipeline({ projectRoot: root, dryRun: true, provider: 'mock' });
    assert.equal(dry.waveReconciliation.reconciliationPassed, true);
    assert.equal(dry.waveReconciliation.byWave.wave0_dnt_legal.breakdown.chickenTestFileDnt, 1);
    assert.equal(dry.waveReconciliation.byWave.wave0_dnt_legal.breakdown.debugPrefixEntryDnt, 1);
    assert.equal(dry.totals.dntSkippedByReason.CHICKEN_TEST_FILE_DNT, 1);
    assert.equal(dry.totals.dntSkippedByReason.DEBUG_PREFIX_ENTRY_DNT, 1);
  });

  it('Remediation (M1/M2/M3/H2/L1) rejects malformed WEM paths, non-finite durations, incomplete chicken_test scenes, K4 path variants, and enforces explicit P1 on WEM [db_db]', () => {
    const gs = loadGlossaryStore(
      path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8'));

    const mkSub = ({
      entryKey,
      depotPath,
      category = 'quest_main',
      contextConfidence = 'direct_verified_scene',
      sceneContext = null,
      voiceoverContext = null,
      lengthContext = null,
    }) => ({
      schemaVersion: '4a.1.0',
      entryKey,
      archive: 'base',
      depotPath,
      kind: 'subtitle',
      category,
      entryId: '1',
      secondaryKey: null,
      contextConfidence,
      sceneContext,
      voiceoverContext,
      lengthContext,
    });

    // M1: Malformed .wem paths rejected
    for (const badPath of [
      '',
      '   ',
      '.wem',
      '..wem',
      '...wem',
      'base\\vo\\.wem',
      'base\\vo\\ .wem',
      'base\\vo\\\t.wem',
      'base\\vo\\..wem',
      'base\\vo\\...wem',
      'base\\vo\\line.wem.bak',
      'base\\vo\\line.wav',
      'base\\vo\\line.wem ',
      ' base\\vo\\line.wem',
    ]) {
      assert.equal(isValidWemResPath(badPath), false, `Expected invalid .wem path: ${JSON.stringify(badPath)}`);
      const b = mkSub({
        entryKey: 'base::x.json::1::0',
        depotPath: 'base\\x.json',
        voiceoverContext: {
          stringId: '1',
          channels: ['standard'],
          hasGenderedVo: false,
          genderedVoConflict: false,
          chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: badPath, maleResPath: '' }],
        },
      });
      assert.equal(hasMappedWemAudio(b), false);
      assert.equal(inspectWemAudioEvidence(b).status, 'voiceovermap_without_wem');
    }
    assert.equal(isValidWemResPath('base\\localization\\en-us\\vo\\line_f_1234.wem'), true);

    // M2: Non-finite / non-positive / conflicting durations never classify as Tier A
    for (const badLen of [
      { femaleLength: Infinity, maleLength: -1, lengthConflict: false },
      { femaleLength: -Infinity, maleLength: -1, lengthConflict: false },
      { femaleLength: Number.NaN, maleLength: Number.NaN, lengthConflict: false },
      { femaleLength: 0, maleLength: -1, lengthConflict: false },
      { femaleLength: 2.5, maleLength: 2.5, lengthConflict: true },
    ]) {
      const b = mkSub({
        entryKey: 'base::x.json::2::0',
        depotPath: 'base\\x.json',
        voiceoverContext: {
          stringId: '2',
          channels: ['standard'],
          hasGenderedVo: false,
          genderedVoConflict: false,
          chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: 'base\\vo\\ok.wem', maleResPath: '' }],
        },
        lengthContext: { stringId: '2', ...badLen },
      });
      const ev = inspectWemAudioEvidence(b);
      assert.equal(ev.hasWemAudio, true);
      assert.equal(ev.hasPositiveLength, false);
      assert.equal(ev.status, 'wem_path_only');
    }

    // H2: Fail-closed chicken_test scene validation
    const chickenDepot = 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json';
    const chickenScene = 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene';
    const chickenScene2 = 'base\\quest\\main_quests\\prologue\\q003\\test\\q003_chicken_test.scene';
    const realScene = 'base\\quest\\main_quests\\part1\\q105\\scenes\\q105_11_judys_evelyn.scene';

    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k1',
          depotPath: chickenDepot,
          sceneContext: { selectedScenePath: chickenScene, multiSceneShared: false, candidateScenes: [] },
        })
      ),
      false
    );
    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k2',
          depotPath: chickenDepot,
          sceneContext: { selectedScenePath: chickenScene, multiSceneShared: false, candidateScenes: [{ scenePath: null }] },
        })
      ),
      false
    );
    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k3',
          depotPath: chickenDepot,
          sceneContext: {
            selectedScenePath: chickenScene,
            multiSceneShared: false,
            candidateScenes: [{ scenePath: chickenScene2 }],
          },
        })
      ),
      false
    );
    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k4',
          depotPath: chickenDepot,
          sceneContext: {
            selectedScenePath: chickenScene,
            multiSceneShared: true,
            candidateScenes: [{ scenePath: chickenScene }],
          },
        })
      ),
      false
    );
    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k5',
          depotPath: chickenDepot,
          sceneContext: {
            selectedScenePath: chickenScene,
            multiSceneShared: true,
            candidateScenes: [{ scenePath: chickenScene }, { scenePath: chickenScene2 }],
          },
        })
      ),
      true
    );
    assert.equal(
      isChickenTestFileDnt(
        mkSub({
          entryKey: 'k6',
          depotPath: chickenDepot,
          sceneContext: {
            selectedScenePath: chickenScene,
            multiSceneShared: true,
            candidateScenes: [{ scenePath: chickenScene }, { scenePath: realScene }],
          },
        })
      ),
      false
    );

    // M3: K4 depotPath normalization protects against leading slashes, duplicate separators, slash variants, archive prefixes
    const k4Base = 'base\\localization\\en-us\\subtitles\\quest\\mq000\\mq000_02_decorations.json';
    for (const variant of [
      `/${k4Base.replace(/\\/g, '/')}`,
      `\\\\${k4Base}`,
      `base//localization\\\\en-us/subtitles\\quest\\mq000\\\\mq000_02_decorations.json`,
      `BASE::/${k4Base.toUpperCase()}`,
      `ep1::\\\\${k4Base}`,
    ]) {
      assert.equal(normalizeDepotPath(variant), k4Base);
      const b = mkSub({ entryKey: `base::${variant}::1::0`, depotPath: variant, category: 'quest_minor' });
      assert.equal(isDebugPrefixEntryDnt(b, '[db_db]No Life 3'), false);
      assert.equal(evaluateDntHardGuard({ entry: b, sourceText: '[db_db]No Life 3', glossaryStore: gs }).blocked, false);
    }

    // L1: Explicit P1 priority on mq062_15 WEM [db_db] even when contextConfidence === 'direct_verified_scene'
    const mq062Direct = mkSub({
      entryKey: 'base::base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json::5504767098431107084::69',
      depotPath: 'base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json',
      category: 'quest_minor',
      contextConfidence: 'direct_verified_scene',
      voiceoverContext: {
        stringId: '5504767098431107084',
        channels: ['standard'],
        hasGenderedVo: false,
        genderedVoConflict: false,
        chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: 'base\\vo\\mq062_line.wem', maleResPath: '' }],
      },
    });
    assert.equal(isWemDebugTagP1Review(mq062Direct, '[pl_pl][db_db][PL][db_db]Who there?'), true);
    assert.equal(
      assignProductionWave({ bundle: mq062Direct, femaleVariant: '[pl_pl][db_db][PL][db_db]Who there?', glossaryStore: gs }).wave,
      'wave5_p1_risk'
    );
    const qaDirectMq062 = runPostAiQa({
      item: { entryKey: mq062Direct.entryKey, field: 'femaleVariant', sourceText: '[pl_pl][db_db][PL][db_db]Who there?' },
      candidateTranslation: '[pl_pl][db_db][PL][db_db]Siapa di sana?',
      contextBundle: mq062Direct,
      pipelineCfg: pipeCfg,
    });
    assert.equal(qaDirectMq062.routingDecision, 'route_human_review');
    assert.equal(qaDirectMq062.reviewPriority, 'P1_INSUFFICIENT_CONTEXT');

    // L1: Defensive missing secondaryKey/entryKey does not throw
    const noSkRes = evaluateDntHardGuard({
      entry: { kind: 'subtitle', depotPath: 'base\\sub\\q.json' },
      sourceText: '[db_db]No keys',
      glossaryStore: gs,
      dntExplicitExceptions: [{ entryKey: 'k', secondaryKey: 's', approvedBy: 'qa', reason: 'test' }],
    });
    assert.equal(noSkRes.blocked, true);
    assert.equal(noSkRes.reason, 'DEBUG_PREFIX_ENTRY_DNT');

    // H1: Asymmetric dual-variant wave assignment (both orientations)
    const mixedEntry = mkSub({
      entryKey: 'base::base\\sub\\q.json::77::0',
      depotPath: 'base\\sub\\q.json',
      category: 'quest_main',
    });
    const wAsym1 = assignProductionWave({
      bundle: mixedEntry,
      femaleVariant: '[db_db]TEMP',
      maleVariant: "Let's go.",
      glossaryStore: gs,
    });
    assert.equal(wAsym1.wave, 'wave2_main_quest');
    assert.equal(wAsym1.dntSlotCount, 1);
    assert.equal(wAsym1.eligibleSlotCount, 1);
    const wAsym2 = assignProductionWave({
      bundle: mixedEntry,
      femaleVariant: "Let's go.",
      maleVariant: '[db_db]TEMP',
      glossaryStore: gs,
    });
    assert.equal(wAsym2.wave, 'wave2_main_quest');
    assert.equal(wAsym2.dntSlotCount, 1);
    assert.equal(wAsym2.eligibleSlotCount, 1);
  });

  it('End-to-end (H1/M4/L1) dry-run and execute with mock provider protect DNT slots, preserve asymmetric sibling, and route mq062_15 & K4 to review without TM', async () => {
    const root = await buildIsolated5AFixture();
    const invJsonBase = path.join(root, 'work', 'inventory', 'json', 'base');
    const invExtPath = path.join(root, 'work', 'reports', 'inventory-extraction.json');
    const invExt = JSON.parse(fs.readFileSync(invExtPath, 'utf8'));

    const writeSubFile = (depotPath, jsonRelPath, entries) => {
      const abs = path.join(invJsonBase, jsonRelPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(
        abs,
        JSON.stringify(
          {
            Data: {
              RootChunk: {
                root: {
                  Data: {
                    $type: 'localizationPersistenceSubtitleEntries',
                    entries,
                  },
                },
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );
      invExt.archives.base.pairedEntries.push({
        archiveEntry: depotPath,
        isNumericHash: false,
        rawRelativePath: depotPath,
        jsonRelativePath: jsonRelPath,
      });
    };

    const chickenDepot = 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json';
    const mq062Depot = 'base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json';
    const k4Depot = 'base\\localization\\en-us\\subtitles\\quest\\mq000\\mq000_02_decorations.json';

    writeSubFile(chickenDepot, 'sub\\q000_00_chicken_test.json.json', [
      { $type: 'localizationPersistenceSubtitleEntry', stringId: '3001', femaleVariant: 'Start', maleVariant: '' },
    ]);
    writeSubFile(mq062Depot, 'sub\\mq062_15_escape_exit_cellblock.json.json', [
      { $type: 'localizationPersistenceSubtitleEntry', stringId: '3002', femaleVariant: '[pl_pl][db_db][PL][db_db]Who there?', maleVariant: '' },
    ]);
    writeSubFile(k4Depot, 'sub\\mq000_02_decorations.json.json', [
      { $type: 'localizationPersistenceSubtitleEntry', stringId: '3003', femaleVariant: '[db_db]No Life 3', maleVariant: '' },
    ]);
    fs.writeFileSync(invExtPath, JSON.stringify(invExt, null, 2), 'utf8');

    const qMainPath = path.join(invJsonBase, 'sub', 'q.json.json');
    const qMainDoc = JSON.parse(fs.readFileSync(qMainPath, 'utf8'));
    const dbIdx = qMainDoc.Data.RootChunk.root.Data.entries.length;
    qMainDoc.Data.RootChunk.root.Data.entries.push({
      $type: 'localizationPersistenceSubtitleEntry',
      stringId: '3004',
      femaleVariant: '[db_db]HOLOCALL',
      maleVariant: '',
    });
    const asymIdx = qMainDoc.Data.RootChunk.root.Data.entries.length;
    qMainDoc.Data.RootChunk.root.Data.entries.push({
      $type: 'localizationPersistenceSubtitleEntry',
      stringId: '3005',
      femaleVariant: '[db_db]TEMP_FEMALE',
      maleVariant: 'Normal male line.',
    });
    fs.writeFileSync(qMainPath, JSON.stringify(qMainDoc, null, 2), 'utf8');

    const bundlePath = path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl');
    const srcBaseline = JSON.parse(fs.readFileSync(bundlePath, 'utf8').trim().split('\n')[0]).sourceBaselineSha256;
    const bundleSchema = readSchema('context-bundle.schema.json');

    const mkBundle = (entryKey, depotPath, entryId, category, contextConfidence, scenePath, voCtx = null) => ({
      schemaVersion: '4a.1.0',
      sourceBaselineSha256: srcBaseline,
      entryKey,
      archive: 'base',
      depotPath,
      kind: 'subtitle',
      category,
      entryId,
      secondaryKey: null,
      contextConfidence,
      contextSourceKind: scenePath ? 'scene_resource' : 'voiceovermap_fallback',
      resolutionStatus: scenePath ? 'resolved_direct' : 'resolved_inferred_vo',
      resolutionReason: 'Test fixture',
      evidence: [],
      sceneContext: scenePath
        ? {
            selectedScenePath: scenePath,
            selectedSceneFamily: scenePath,
            multiSceneShared: false,
            isChoiceOption: true,
            speakerRawId: 0,
            speakerActorName: 'player',
            isPlayerSpeaker: true,
            addresseeRawId: null,
            addresseeActorName: null,
            isPlayerAddressee: false,
            playerActorRawIds: [0],
            rawPlayerGenderMask: 3,
            playerGenderTarget: 'both',
            voParams: null,
            surroundingLocstringIds: { prev: [], next: [] },
            candidateScenes: [
              {
                archiveKey: 'base_gamedata',
                scenePath,
                sceneFamily: scenePath,
                familyNormalized: true,
                versionTier: 'canonical',
                versionRank: 3000000,
                selected: true,
              },
            ],
          }
        : null,
      voiceoverContext: voCtx,
      lengthContext: null,
      journalContext: null,
      conflicts: [],
    });

    const chickenEk = `base::${chickenDepot}::3001::0`;
    const mq062Ek = `base::${mq062Depot}::3002::0`;
    const k4Ek = `base::${k4Depot}::3003::0`;
    const dbEk = `base::base\\sub\\q.json::3004::${dbIdx}`;
    const asymEk = `base::base\\sub\\q.json::3005::${asymIdx}`;

    const added = [
      mkBundle(chickenEk, chickenDepot, '3001', 'quest_main', 'direct_verified_scene', 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene'),
      mkBundle(mq062Ek, mq062Depot, '3002', 'quest_minor', 'direct_verified_scene', 'base\\quest\\minor_quests\\mq062\\scenes\\mq062_15.scene', {
        stringId: '3002',
        channels: ['standard'],
        hasGenderedVo: false,
        genderedVoConflict: false,
        inferredSpeakerHint: null,
        chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: 'base\\vo\\mq062_3002.wem', maleResPath: '', hasGenderedVo: false }],
      }),
      mkBundle(k4Ek, k4Depot, '3003', 'quest_minor', 'direct_verified_scene', 'base\\quest\\minor_quests\\mq000\\scenes\\mq000_02_decorations.scene'),
      mkBundle(dbEk, 'base\\sub\\q.json', '3004', 'quest_main', 'direct_verified_scene', 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene'),
      mkBundle(asymEk, 'base\\sub\\q.json', '3005', 'quest_main', 'direct_verified_scene', 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene'),
    ];
    for (const eb of added) {
      assert.equal(validateAgainstSchema(bundleSchema, eb).passed, true);
      fs.appendFileSync(bundlePath, `${JSON.stringify(eb)}\n`, 'utf8');
    }

    // 1. Dry-run: slot-level reconciliation + K4 P2 estimation + mq062_15 P1 estimation + waveFilter preserves asymmetric valid slot
    const dryAll = await runTranslationPipeline({ projectRoot: root, dryRun: true, provider: 'mock' });
    assert.equal(dryAll.waveReconciliation.reconciliationPassed, true);
    assert.equal(dryAll.waveReconciliation.sumWaveUniqueEntries, dryAll.totals.bundlesStreamed);
    assert.equal(dryAll.waveReconciliation.sumWaveSlots, dryAll.waveReconciliation.totalSourceSlotsStreamed);
    assert.equal(dryAll.totals.dntSkippedByReason.CHICKEN_TEST_FILE_DNT, 1);
    assert.equal(dryAll.totals.dntSkippedByReason.DEBUG_PREFIX_ENTRY_DNT, 2); // dbEk + asymEk femaleVariant
    assert.equal(dryAll.waveReconciliation.byWave.wave0_dnt_legal.slots, 4); // legalEula + chicken + dbEk + asymEk fv
    assert.ok(dryAll.totals.estimatedReviewQueueEntries.P1_INSUFFICIENT_CONTEXT >= 1);
    assert.equal(dryAll.totals.estimatedReviewQueueEntries.P2_HIGH_VISIBILITY, 1); // K4 entry

    const dryWave2 = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
      waveFilter: 'wave2_main_quest',
    });
    assert.equal(dryWave2.totals.dntSkippedByReason.DEBUG_PREFIX_ENTRY_DNT, 1); // asymEk fv skipped, mv planned!
    assert.equal(dryWave2.totals.dntSkippedByReason.CHICKEN_TEST_FILE_DNT, undefined);

    // 2. Execute (dryRun: false, provider: 'mock')
    const execSummary = await runTranslationPipeline({ projectRoot: root, dryRun: false, provider: 'mock' });
    assert.equal(execSummary.waveReconciliation.reconciliationPassed, true);

    const patches = fs
      .readFileSync(path.join(root, 'work', 'translation', 'patches', 'base__quest_main.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const tmRecords = fs
      .readFileSync(path.join(root, 'work', 'translation', 'tm', 'tm-ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const reviewItems = fs
      .readFileSync(path.join(root, 'work', 'translation', 'reviews', 'review-queue.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    // DNT entries & DNT slot must produce 0 patches, 0 TM, 0 reviews
    assert.equal(patches.some((p) => p.entryKey === chickenEk || p.entryKey === dbEk), false);
    assert.equal(patches.some((p) => p.entryKey === asymEk && p.field === 'femaleVariant'), false);
    assert.equal(tmRecords.some((t) => t.entryKey === chickenEk || t.entryKey === dbEk || (t.entryKey === asymEk && t.field === 'femaleVariant')), false);
    assert.equal(reviewItems.some((r) => r.entryKey === chickenEk || r.entryKey === dbEk || (r.entryKey === asymEk && r.field === 'femaleVariant')), false);

    // Asymmetric valid maleVariant sibling IS translated and patched
    const asymMalePatch = patches.find((p) => p.entryKey === asymEk && p.field === 'maleVariant');
    assert.equal(asymMalePatch?.status, 'qa_passed');

    // mq062_15 -> needs_human_review patch + P1_INSUFFICIENT_CONTEXT review + 0 TM
    const mq062Patch = patches.find((p) => p.entryKey === mq062Ek);
    assert.equal(mq062Patch?.status, 'needs_human_review');
    const mq062Rev = reviewItems.find((r) => r.entryKey === mq062Ek);
    assert.equal(mq062Rev?.priority, 'P1_INSUFFICIENT_CONTEXT');
    assert.ok(mq062Rev?.qaFindings?.some((f) => f.code === 'DEBUG_TAG_REQUIRES_HUMAN_REVIEW'));
    assert.equal(tmRecords.some((t) => t.entryKey === mq062Ek), false);

    // K4 -> needs_human_review patch + P2_HIGH_VISIBILITY review + 0 TM
    const k4Patch = patches.find((p) => p.entryKey === k4Ek);
    assert.equal(k4Patch?.status, 'needs_human_review');
    const k4Rev = reviewItems.find((r) => r.entryKey === k4Ek);
    assert.equal(k4Rev?.priority, 'P2_HIGH_VISIBILITY');
    assert.ok(k4Rev?.qaFindings?.some((f) => f.code === 'DEBUG_TAG_REQUIRES_HUMAN_REVIEW'));
    assert.equal(tmRecords.some((t) => t.entryKey === k4Ek), false);
  });

  it('supports Nomad playerProfile, playablePresets filtering (with exhaustive waveReconciliation), expanded Qwen free models, per-model quota isolation, and improved markup/gender prompt rules', async () => {
    const repoCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );
    assert.equal(repoCfg.playerProfile?.lifepath, 'nomad');
    assert.equal(repoCfg.playerProfile?.currentMainQuest, 'q004');
    for (const pName of ['q004_evelyn', 'from_evelyn', 'nomad_prologue', 'nomad_act1', 'nomad_main_quest', 'ui_core']) {
      assert.ok(repoCfg.playablePresets?.[pName], `Missing preset ${pName}`);
    }
    for (const mName of ['qwen3.7-plus', 'qwen4-max', 'kimi-k3.1-pro', 'deepseek-v4.1-flash', 'kimi-k2.7-code']) {
      assert.ok(repoCfg.providers.registry.qwen.allowedModels.includes(mName), `Missing model ${mName}`);
    }
    assert.equal(repoCfg.providers.allowPaidFallback, false);
    assert.equal(repoCfg.providers.registry.qwen.autoFallback, false);
    assert.equal(repoCfg.providers.registry.deepseek.enabled, false);
    assert.equal(repoCfg.providers.registry.gemini.enabled, false);

    // Per-model quota isolation under same provider
    const guard = new UsageQuotaGuard({
      limits: {
        'qwen::qwen3.7-plus': { maxTotalTokens: 1000, maxRequests: 5, maxConcurrency: 1 },
        'qwen::qwen4-max': { maxTotalTokens: 1000, maxRequests: 5, maxConcurrency: 1 },
      },
      allowPaidFallback: false,
    });
    guard.recordUsage({ providerId: 'qwen', modelId: 'qwen3.7-plus', promptTokens: 600, completionTokens: 300 });
    assert.equal(guard.getUsage('qwen', 'qwen3.7-plus').totalTokensUsed, 900);
    assert.equal(guard.getUsage('qwen', 'qwen4-max').totalTokensUsed, 0);
    assert.doesNotThrow(() => guard.assertWithinQuota('qwen', 'qwen4-max', 500));

    // Prompt contains explicit <kiroshi>/<mothertongue> & gender-neutrality rules
    let capturedPrompt = '';
    const adapter = new HttpAiAdapter({
      providerId: 'qwen',
      baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
      baseUrlPattern: repoCfg.providers.registry.qwen.baseUrlPattern,
      modelId: 'qwen4-max',
      apiKeyEnvVar: 'DASHSCOPE_API_KEY',
      fetchFn: async (_url, init) => {
        capturedPrompt = JSON.parse(init.body).messages[0].content;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        );
      },
    });
    const prevKey = process.env.DASHSCOPE_API_KEY;
    process.env.DASHSCOPE_API_KEY = 'test-key-nomad-check';
    try {
      await adapter.translateWorkPackage({ packageId: 'pkg_test', items: [] });
    } finally {
      if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
      else process.env.DASHSCOPE_API_KEY = prevKey;
    }
    assert.ok(capturedPrompt.includes('ALWAYS translate t (plus non-empty b/a) into Indonesian'));
    assert.ok(capturedPrompt.includes('ALWAYS translate non-empty b/a into Indonesian'));
    assert.ok(capturedPrompt.includes('NEVER use gendered honorifics'));

    // Preset filtering in runTranslationPipeline
    const root = await buildIsolated5AFixture();
    const invPath = path.join(root, 'work', 'reports', 'inventory-extraction.json');
    const invDoc = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    const nomadRel = 'base\\sub\\q000_nomad_01_garage.json';
    const corpoRel = 'base\\sub\\q000_corpo_01_security_gate.json';
    invDoc.archives.base.pairedEntries.push(
      { archiveEntry: nomadRel, jsonRelativePath: 'sub\\q000_nomad_01_garage.json.json', isNumericHash: false },
      { archiveEntry: corpoRel, jsonRelativePath: 'sub\\q000_corpo_01_security_gate.json.json', isNumericHash: false }
    );
    fs.writeFileSync(invPath, JSON.stringify(invDoc, null, 2), 'utf8');

    const mkSubFile = (rel, sid, text) =>
      fs.writeFileSync(
        path.join(root, 'work', 'inventory', 'json', 'base', `${rel}.json`),
        JSON.stringify({
          Data: {
            RootChunk: {
              root: {
                Data: {
                  $type: 'localizationPersistenceSubtitleEntries',
                  entries: [{ stringId: sid, femaleVariant: text, maleVariant: '' }],
                },
              },
            },
          },
        }),
        'utf8'
      );
    mkSubFile('sub\\q000_nomad_01_garage.json', '5001', 'Nomad garage line.');
    mkSubFile('sub\\q000_corpo_01_security_gate.json', '5002', 'Corpo gate line.');

    const qmPath = path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl');
    const sha = 'A'.repeat(64);
    const mkSubBundle = (depotPath, sid, scenePath) =>
      JSON.stringify({
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
        entryKey: `base::${depotPath}::${sid}::0`,
        archive: 'base',
        depotPath,
        kind: 'subtitle',
        category: 'quest_main',
        entryId: sid,
        secondaryKey: null,
        contextConfidence: 'direct_verified_scene',
        contextSourceKind: 'scene_resource',
        resolutionStatus: 'resolved_direct',
        resolutionReason: 'fixture',
        evidence: [],
        sceneContext: {
          selectedScenePath: scenePath,
          selectedSceneFamily: scenePath,
          multiSceneShared: false,
          isChoiceOption: false,
          speakerRawId: 1,
          speakerActorName: 'Jackie',
          isPlayerSpeaker: false,
          addresseeRawId: 2,
          addresseeActorName: 'player',
          isPlayerAddressee: true,
          playerActorRawIds: [2],
          rawPlayerGenderMask: 3,
          playerGenderTarget: 'both',
          voParams: null,
          surroundingLocstringIds: { prev: [], next: [] },
          candidateScenes: [
            {
              archiveKey: 'base_gamedata',
              scenePath,
              sceneFamily: scenePath,
              familyNormalized: true,
              versionTier: 'canonical',
              versionRank: 1,
              selected: true,
            },
          ],
        },
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      });
    fs.appendFileSync(
      qmPath,
      `${mkSubBundle(nomadRel, '5001', 'base\\q000_nomad.scene')}\n${mkSubBundle(corpoRel, '5002', 'base\\q000_corpo.scene')}\n`,
      'utf8'
    );

    const nomadOnly = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
      preset: 'nomad_prologue',
    });
    assert.equal(nomadOnly.preset, 'nomad_prologue');
    assert.equal(nomadOnly.waveReconciliation.reconciliationPassed, true);
    assert.equal(nomadOnly.totals.uniqueEntriesEvaluated, 1);

    const nomadMain = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
      preset: 'nomad_main_quest',
    });
    assert.equal(nomadMain.preset, 'nomad_main_quest');
    assert.equal(nomadMain.waveReconciliation.reconciliationPassed, true);
    // base__quest_main has 2 fixture entries + 5001 (nomad) + 5002 (corpo excluded) => 3 evaluated
    assert.equal(nomadMain.totals.uniqueEntriesEvaluated, 3);

    const uiCore = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
      preset: 'ui_core',
    });
    assert.equal(uiCore.preset, 'ui_core');
    assert.equal(uiCore.totals.uniqueEntriesEvaluated, 1); // UI-Settings-Audio (UI-EULA is wave0 DNT)

    await assert.rejects(
      () => runTranslationPipeline({ projectRoot: root, dryRun: true, provider: 'mock', preset: 'unknown_preset' }),
      /Unknown --preset "unknown_preset"/
    );
  });
});
