import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertSchemaSupported, validateAgainstSchema } from '../scripts/lib/schema-validator.mjs';
import {
  CorruptedJsonlMidFileError,
  ActiveRunLockError,
  appendJsonlChecked,
  recoverJsonlLog,
  acquireRunLock,
  releaseRunLock,
  sha256Upper,
} from '../scripts/lib/translation-storage.mjs';
import {
  computeGlossaryVersion,
  loadGlossaryStore,
  findMatchingApprovedTerms,
  isKeepEnglishTermPresent,
  containsForbiddenTranslation,
  proposeGlossaryTerm,
  approveGlossaryTerm,
} from '../scripts/lib/glossary-store.mjs';
import {
  loadTmStore,
  recordTmEntry,
  lookupTmMatch,
} from '../scripts/lib/tm-store.mjs';
import { invokeAdapterWithRetry, AiAdapterError } from '../scripts/lib/ai-adapter.mjs';
import { MockAiAdapter } from '../scripts/lib/mock-ai-adapter.mjs';
import {
  validateTier1StructuralGate,
  runPreAiCheck,
  runPostAiQa,
} from '../scripts/lib/qa-engine.mjs';
import {
  shouldSampleForP3,
  loadReviewQueue,
  enqueueReviewItem,
  recordReviewDecision,
  listPendingReviewItems,
} from '../scripts/lib/review-queue.mjs';
import {
  computeEntryFingerprint,
  computePackageFingerprint,
  runTranslationPipeline,
} from '../scripts/lib/translation-orchestrator.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';
import { captureContextBaseline } from '../scripts/lib/context-baseline.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');

const tempDirs = [];
function makeTempDir(prefix = 'cp77-4b-') {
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

const VALID_SHA = 'B'.repeat(64);

describe('4B.1 Schemas, Storage Recovery, Glossary, & TM', () => {
  it('validates all 9 schemas with assertSchemaSupported and validates seed glossary', () => {
    const names = [
      'context-bundle.schema.json',
      'glossary.schema.json',
      'tm-record.schema.json',
      'translation-patch.schema.json',
      'review-queue-item.schema.json',
      'work-package.schema.json',
      'checkpoint-record.schema.json',
      'ai-envelope.schema.json',
      'qa-audit.schema.json',
    ];
    for (const n of names) {
      assert.doesNotThrow(() => assertSchemaSupported(readSchema(n)));
    }

    const seed = loadGlossaryStore(
      path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );
    assert.ok(seed.approvedTerms.length >= 10);
    assert.ok(seed.profileByActor.has('johnny'));
    const hits = findMatchingApprovedTerms(seed, 'Welcome to Night City, Netrunner.');
    assert.equal(hits.length, 2);
  });

  it('computes canonical glossaryVersion invariant to key order, timestamps, and changeLog', () => {
    const g1 = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'), 'utf8')
    );
    const v1 = computeGlossaryVersion(g1);

    const g2 = {
      changeLog: [{ changeId: 'c1', termId: 'lore_relic', action: 'approve', actor: 'x', timestamp: '2026-12-01T00:00:00Z' }],
      characterProfiles: [...g1.characterProfiles].reverse(),
      terms: [...g1.terms].reverse().map((t) => ({ notes: 'extra', approvedAt: '2026-12-01T00:00:00Z', ...t })),
      stylePolicies: { creditsPolicy: g1.stylePolicies.creditsPolicy, dialogueRegister: g1.stylePolicies.dialogueRegister, uiRegister: g1.stylePolicies.uiRegister },
      languagePair: g1.languagePair,
      glossaryVersion: 'different-label',
      schemaVersion: g1.schemaVersion,
    };
    const v2 = computeGlossaryVersion(g2);
    assert.equal(v1, v2);

    const proposed = proposeGlossaryTerm(g1, {
      termId: 'lore_bd',
      domain: 'lore',
      source: 'Braindance',
      target: 'Braindance',
      policy: 'keep_english',
    });
    const approved = approveGlossaryTerm(proposed, 'lore_bd', 'reviewer');
    assert.notEqual(computeGlossaryVersion(approved), v1);
  });

  it('recovers torn trailing JSONL line into quarantine while failing closed on mid-file corruption', () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, 'checkpoints.jsonl');
    const quarantineDir = path.join(dir, 'quarantine');

    appendJsonlChecked(logPath, { id: 1, state: 'completed' });
    appendJsonlChecked(logPath, { id: 2, state: 'completed' });
    // Simulate torn trailing write
    fs.appendFileSync(logPath, '{"id":3,"state":"in_prog', 'utf8');

    const recov = recoverJsonlLog(logPath, { quarantineDir });
    assert.equal(recov.recoveredTornTrailingLine, true);
    assert.equal(recov.records.length, 2);
    assert.ok(fs.existsSync(recov.quarantinePath));

    // Mid-file corruption MUST fail closed
    const midLog = path.join(dir, 'mid_corrupt.jsonl');
    const r1 = appendJsonlChecked(midLog, { id: 1, val: 'a' });
    appendJsonlChecked(midLog, { id: 2, val: 'b' });
    const lines = fs.readFileSync(midLog, 'utf8').trim().split('\n');
    const tampered = JSON.stringify({ ...r1, val: 'TAMPERED' });
    fs.writeFileSync(midLog, [tampered, lines[1]].join('\n') + '\n', 'utf8');

    assert.throws(
      () => recoverJsonlLog(midLog, { quarantineDir }),
      (err) => err instanceof CorruptedJsonlMidFileError
    );
  });

  it('enforces Windows-safe run.lock (blocks live PID & foreign host, reclaims ESRCH dead PID)', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, 'run.lock');

    const first = acquireRunLock(lockPath, { runId: 'run-1', pid: process.pid });
    assert.equal(first.acquired, true);

    assert.throws(
      () => acquireRunLock(lockPath, { runId: 'run-2', pid: process.pid }),
      (err) => err instanceof ActiveRunLockError
    );
    releaseRunLock(lockPath, 'run-1');

    // Foreign host must fail closed
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: 'other-host', runId: 'run-x' }),
      'utf8'
    );
    assert.throws(
      () => acquireRunLock(lockPath, { runId: 'run-3' }),
      /another host/
    );

    // Dead local PID (ESRCH) can be safely reclaimed
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, hostname: os.hostname(), runId: 'run-dead' }),
      'utf8'
    );
    const reclaimed = acquireRunLock(lockPath, { runId: 'run-4', pid: process.pid });
    assert.equal(reclaimed.reclaimedStaleLock, true);
    assert.equal(reclaimed.previousLock.runId, 'run-dead');
    releaseRunLock(lockPath, 'run-4');
  });

  it('enforces TM Tier 1 gate, human override precedence, dialogue context scoping, and stale rejection', () => {
    const dir = makeTempDir();
    const tmSchema = readSchema('tm-record.schema.json');
    const store = loadTmStore({
      ledgerPath: path.join(dir, 'tm.jsonl'),
      quarantineDir: path.join(dir, 'quarantine'),
      tmSchema,
    });

    // Rejects broken placeholder even on human_override
    assert.throws(
      () =>
        recordTmEntry({
          store,
          tmSchema,
          entry: {
            entryKey: 'base::onscreens::1::0',
            field: 'femaleVariant',
            sourceText: 'Price: {int_0} eddies',
            targetText: 'Harga: eddies',
            category: 'ui_menu_settings',
            reusePolicy: 'safe_exact_auto_reuse',
            origin: 'human_override',
            humanApproved: true,
            sourceBaselineSha256: VALID_SHA,
          },
        }),
      /Tier 1 structural gate/
    );

    // Dialogue TM recorded for victor -> player
    recordTmEntry({
      store,
      tmSchema,
      entry: {
        entryKey: 'base::sub1::10::0',
        field: 'femaleVariant',
        sourceText: 'Sure.',
        targetText: 'Tentu, Nak.',
        category: 'quest_main',
        reusePolicy: 'reference_hint_only',
        origin: 'ai_qa_passed',
        humanApproved: false,
        sourceBaselineSha256: VALID_SHA,
        speakerActorName: 'victor',
        addresseeActorName: 'player',
        sceneFamily: 'base\\quest\\q001\\s1.scene',
        playerGenderTarget: 'both',
        glossaryVersion: 'G1',
      },
    });

    // Different speaker (johnny) MUST NOT auto-reuse dialogue TM -> returns referenceHint only
    const diffSpeaker = lookupTmMatch(store, {
      entryKey: 'base::sub2::20::0',
      field: 'femaleVariant',
      sourceText: 'Sure.',
      category: 'quest_main',
      kind: 'subtitle',
      contextBundle: {
        contextConfidence: 'direct_verified_scene',
        sceneContext: {
          speakerActorName: 'johnny',
          addresseeActorName: 'player',
          selectedSceneFamily: 'base\\quest\\q101\\s2.scene',
          playerGenderTarget: 'both',
        },
      },
      expectedBaselineSha256: VALID_SHA,
      glossaryVersion: 'G1',
    });
    assert.equal(diffSpeaker.hit, false);
    assert.equal(diffSpeaker.referenceHints.length, 1);

    // Same UI text with safe_exact_auto_reuse works for UI, but rejects stale baseline
    recordTmEntry({
      store,
      tmSchema,
      entry: {
        entryKey: 'base::onscreens::100::0',
        field: 'femaleVariant',
        sourceText: 'Continue',
        targetText: 'Lanjutkan',
        category: 'ui_menu_settings',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'ai_qa_passed',
        humanApproved: false,
        sourceBaselineSha256: VALID_SHA,
        glossaryVersion: 'G1',
      },
    });

    const uiHit = lookupTmMatch(store, {
      entryKey: 'base::onscreens::101::1',
      field: 'femaleVariant',
      sourceText: 'Continue',
      category: 'ui_menu_settings',
      kind: 'onscreen',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      expectedBaselineSha256: VALID_SHA,
      glossaryVersion: 'G1',
    });
    assert.equal(uiHit.hit, true);
    assert.equal(uiHit.matchType, 'safe_exact_auto_reuse');

    const staleUi = lookupTmMatch(store, {
      entryKey: 'base::onscreens::101::1',
      field: 'femaleVariant',
      sourceText: 'Continue',
      category: 'ui_menu_settings',
      kind: 'onscreen',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      expectedBaselineSha256: 'C'.repeat(64),
      glossaryVersion: 'G1',
    });
    assert.equal(staleUi.hit, false);
    assert.ok(staleUi.staleRejectedCount >= 1);

    // Human override flags glossary drift without being overwritten
    recordTmEntry({
      store,
      tmSchema,
      entry: {
        entryKey: 'base::onscreens::200::2',
        field: 'femaleVariant',
        sourceText: 'Settings',
        targetText: 'Pengaturan',
        category: 'ui_menu_settings',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'human_override',
        humanApproved: true,
        sourceBaselineSha256: VALID_SHA,
        glossaryVersion: 'G1',
      },
    });
    const ovHit = lookupTmMatch(store, {
      entryKey: 'base::onscreens::200::2',
      field: 'femaleVariant',
      sourceText: 'Settings',
      category: 'ui_menu_settings',
      kind: 'onscreen',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      expectedBaselineSha256: VALID_SHA,
      glossaryVersion: 'G2_UPDATED',
    });
    assert.equal(ovHit.hit, true);
    assert.equal(ovHit.matchType, 'human_override');
    assert.equal(ovHit.staleGlossaryDrift, true);
  });
});

describe('4B.2 Mock AI Adapter, Two-Phase QA Engine, & Human Review Queue', () => {
  it('retries retryable adapter errors with backoff and fails fast on non-retryable auth errors', async () => {
    const aiSchema = readSchema('ai-envelope.schema.json');
    const req = {
      schemaVersion: '4b.1.0',
      envelopeType: 'request',
      requestId: 'req-1',
      packageId: 'pkg-1',
      packageFingerprint: VALID_SHA,
      providerId: 'mock',
      modelId: 'mock-id-v1',
      modelVersion: '1.0.0',
      adapterVersion: '4b.1.0',
      promptVersion: '4b.prompt.1.0',
      items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hello V.', qaFeedback: null }],
    };

    const timeoutAdapter = new MockAiAdapter({ mode: 'inject_timeout_then_succeed', failUntilAttempt: 3 });
    const res = await invokeAdapterWithRetry(timeoutAdapter, req, {
      aiEnvelopeSchema: aiSchema,
      retryPolicy: { maxAdapterRetries: 3, baseBackoffMs: 0, maxBackoffMs: 0 },
    });
    assert.equal(res.attempts, 3);
    assert.equal(res.response.translations[0].translation, '(ID-MOCK) Hello V.');

    const malformedAdapter = new MockAiAdapter({ mode: 'inject_malformed_json', failUntilAttempt: 2 });
    const res2 = await invokeAdapterWithRetry(malformedAdapter, req, {
      aiEnvelopeSchema: aiSchema,
      retryPolicy: { maxAdapterRetries: 2, baseBackoffMs: 0, maxBackoffMs: 0 },
    });
    assert.equal(res2.attempts, 2);

    const authAdapter = new MockAiAdapter({ mode: 'inject_auth_error' });
    await assert.rejects(
      () =>
        invokeAdapterWithRetry(authAdapter, req, {
          aiEnvelopeSchema: aiSchema,
          retryPolicy: { maxAdapterRetries: 3, baseBackoffMs: 0, maxBackoffMs: 0 },
        }),
      (err) => err instanceof AiAdapterError && err.retryable === false && authAdapter.callCount === 1
    );
  });

  it('enforces Tier 1 hard gate, treats CPS/length as soft warnings, and never auto-passes low-context/inferred entries', () => {
    const seed = loadGlossaryStore(
      path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'),
      readSchema('glossary.schema.json')
    );
    const pipelineCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );

    // 1. Credits DNT check
    const credPre = runPreAiCheck({
      entry: { entryKey: 'k-cred', category: 'ui_credits', kind: 'onscreen', secondaryKey: 'UI-Credits-Name-1' },
      field: 'femaleVariant',
      sourceText: 'Jane Doe',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      glossaryStore: seed,
      pipelineCfg,
    });
    assert.equal(credPre.action, 'keep_english_credits');

    // 2. Broken <Rich> triggers retry_with_feedback then P0_BLOCKED
    const badToken = runPostAiQa({
      item: { entryKey: 'k1', field: 'femaleVariant', sourceText: '<Rich color="red">Alert</>' },
      candidateTranslation: 'Peringatan',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      pipelineCfg,
      qaAttempt: 1,
    });
    assert.equal(badToken.hardGatePassed, false);
    assert.equal(badToken.routingDecision, 'retry_with_feedback');

    const badTokenExhausted = runPostAiQa({
      item: { entryKey: 'k1', field: 'femaleVariant', sourceText: '<Rich color="red">Alert</>' },
      candidateTranslation: 'Peringatan',
      contextBundle: { contextConfidence: 'secondary_key_only' },
      pipelineCfg,
      qaAttempt: 3,
    });
    assert.equal(badTokenExhausted.routingDecision, 'route_human_review');
    assert.equal(badTokenExhausted.reviewPriority, 'P0_BLOCKED');

    // 3. CPS / length ratio is ONLY Tier 2 soft warning (hardGatePassed remains true!)
    const softCps = runPostAiQa({
      item: { entryKey: 'k2', field: 'femaleVariant', sourceText: 'Short line here.' },
      candidateTranslation: 'Kalimat terjemahan yang sangat panjang sekali untuk durasi audio satu detik saja.',
      rawModelConfidence: 0.99,
      contextBundle: {
        contextConfidence: 'direct_verified_scene',
        lengthContext: { femaleLength: 1.0, maleLength: 1.0 },
      },
      pipelineCfg,
      qaAttempt: 1,
    });
    assert.equal(softCps.hardGatePassed, true);
    assert.equal(softCps.routingDecision, 'route_human_review');
    assert.equal(softCps.reviewPriority, 'P2_HIGH_VISIBILITY');
    assert.ok(softCps.findings.some((f) => f.code === 'SOFT_SUBTITLE_CPS' && f.severity === 'warning'));

    // 4. inferred_vo_only MUST ALWAYS go to P1_INSUFFICIENT_CONTEXT even with rawModelConfidence=0.99
    const inferredVo = runPostAiQa({
      item: { entryKey: 'k3', field: 'femaleVariant', sourceText: 'Hey.' },
      candidateTranslation: 'Hei.',
      rawModelConfidence: 0.99,
      contextBundle: { contextConfidence: 'inferred_vo_only', lengthContext: { femaleLength: -1, maleLength: 1.5 } },
      pipelineCfg,
      qaAttempt: 1,
    });
    assert.equal(inferredVo.hardGatePassed, true);
    assert.equal(inferredVo.routingDecision, 'route_human_review');
    assert.equal(inferredVo.reviewPriority, 'P1_INSUFFICIENT_CONTEXT');

    // 5. Keep-English glossary allowedVariants are accepted (e.g. "The Mox" -> "Mox")
    const moxTerm = {
      termId: 'lore_gang_mox',
      domain: 'lore',
      source: 'The Mox',
      target: 'The Mox',
      policy: 'keep_english',
      allowedVariants: ['The Mox', 'Mox', 'Moxes'],
      forbiddenTranslations: [],
    };
    const allowedVariant = runPostAiQa({
      item: { entryKey: 'k4', field: 'femaleVariant', sourceText: "We're with the Mox." },
      candidateTranslation: 'Kita dari Mox.',
      contextBundle: { contextConfidence: 'direct_verified_scene' },
      glossaryHits: [moxTerm],
      pipelineCfg,
      qaAttempt: 1,
    });
    assert.equal(allowedVariant.findings.some((f) => f.code === 'GLOSSARY_DNT_MISSING'), false);

    const missingVariant = runPostAiQa({
      item: { entryKey: 'k5', field: 'femaleVariant', sourceText: "We're with the Mox." },
      candidateTranslation: 'Kita dari geng itu.',
      contextBundle: { contextConfidence: 'direct_verified_scene' },
      glossaryHits: [moxTerm],
      pipelineCfg,
      qaAttempt: 1,
    });
    assert.equal(missingVariant.findings.some((f) => f.code === 'GLOSSARY_DNT_MISSING'), true);
  });

  it('does not flag ordinary words as glossary hits and requires whole-word forbidden matches', () => {
    const iceTerm = {
      termId: 'lore_ice',
      domain: 'lore',
      source: 'ICE',
      target: 'ICE',
      policy: 'keep_english',
      forbiddenTranslations: ['Es'],
    };
    const animalsTerm = {
      termId: 'lore_gang_animals',
      domain: 'lore',
      source: 'Animals',
      target: 'Animals',
      policy: 'keep_english',
      allowedVariants: ['Animals', 'Animal'],
      forbiddenTranslations: ['Hewan', 'Binatang'],
    };
    const store = { approvedTerms: [iceTerm, animalsTerm] };

    // "ice" in ordinary lowercase prose is not the all-caps jargon acronym.
    assert.deepEqual(findMatchingApprovedTerms(store, 'The lake froze to ice overnight.'), []);
    assert.equal(findMatchingApprovedTerms(store, 'Watch out for ICE ahead.').length, 1);
    // Mixed-case proper nouns still match in any casing (dialogue writes them lowercase).
    assert.equal(findMatchingApprovedTerms(store, 'Wild animals roam the badlands.').length, 1);

    // Substring collisions must not count as forbidden usage.
    assert.equal(containsForbiddenTranslation(iceTerm, 'DINO DINOVIC: beres.'), null);
    assert.equal(containsForbiddenTranslation(iceTerm, 'Jalan di atas es tipis.'), 'Es');
    assert.equal(containsForbiddenTranslation(animalsTerm, 'Pesta hewan ternak.'), 'Hewan');

    // Keep-English presence must accept the target form and word inflections.
    assert.equal(isKeepEnglishTermPresent(animalsTerm, 'Kami dari Animals.'), true);
    assert.equal(isKeepEnglishTermPresent(animalsTerm, 'Satu Animal di sini.'), true);
    assert.equal(isKeepEnglishTermPresent(animalsTerm, 'Kami dari geng itu.'), false);

    // A candidate that already keeps the term must not be flagged forbidden by its own substring.
    const locCfg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), 'utf8')
    );
    const kept = runPostAiQa({
      item: { entryKey: 'k6', field: 'femaleVariant', sourceText: 'Watch out for ICE ahead.' },
      candidateTranslation: 'Awas, ada ICE di depan.',
      contextBundle: { contextConfidence: 'direct_verified_scene' },
      glossaryHits: [iceTerm],
      pipelineCfg: locCfg,
      qaAttempt: 1,
    });
    assert.equal(kept.findings.some((f) => f.code === 'GLOSSARY_DNT_MISSING'), false);
    assert.equal(kept.findings.some((f) => f.code === 'GLOSSARY_FORBIDDEN_TERM'), false);
  });

  it('samples P3 deterministically (~1% default), gates human overrides with Tier 1, and writes permanent TM + audit', () => {
    const dir = makeTempDir();
    const reviewSchema = readSchema('review-queue-item.schema.json');
    const tmSchema = readSchema('tm-record.schema.json');

    // Verify 1% deterministic P3 sampling across 2000 keys
    let sampled = 0;
    for (let i = 0; i < 2000; i++) {
      if (shouldSampleForP3(`base::onscreens::${i}::${i}`, 'ui_menu_settings', { default: 0.01, overrides: {} })) {
        sampled++;
      }
    }
    assert.ok(sampled >= 5 && sampled <= 45, `Expected ~20/2000 at 1%, got ${sampled}`);
    assert.equal(
      shouldSampleForP3('base::onscreens::1::1', 'quest_main', { default: 0.01, overrides: { quest_main: 1 } }),
      true
    );

    const queue = loadReviewQueue({
      queuePath: path.join(dir, 'queue.jsonl'),
      decisionsPath: path.join(dir, 'decisions.jsonl'),
      quarantineDir: path.join(dir, 'quarantine'),
      reviewSchema,
    });
    const tmStore = loadTmStore({
      ledgerPath: path.join(dir, 'tm.jsonl'),
      quarantineDir: path.join(dir, 'quarantine'),
      tmSchema,
    });

    const item = enqueueReviewItem({
      queue,
      reviewSchema,
      priority: 'P1_INSUFFICIENT_CONTEXT',
      reasonCode: 'INSUFFICIENT_CONTEXT',
      entryKey: 'base::onscreens::99::0',
      field: 'femaleVariant',
      category: 'needs_review_unkeyed',
      sourceText: 'Pay {int_0} eddies',
      contextBundleRef: 'bundles/base__onscreen_active.jsonl#0',
      candidateTranslation: 'Bayar {int_0} eddie',
    });
    assert.equal(listPendingReviewItems(queue).length, 1);

    // Human override CANNOT bypass Tier 1 Hard Structural Gate
    assert.throws(
      () =>
        recordReviewDecision({
          queue,
          tmStore,
          tmSchema,
          reviewId: item.reviewId,
          action: 'edited',
          finalTranslation: 'Bayar eddie', // missing {int_0}!
        }),
      /Tier 1 Hard Structural Gate/
    );

    const dec = recordReviewDecision({
      queue,
      tmStore,
      tmSchema,
      auditPath: path.join(dir, 'audit.jsonl'),
      reviewId: item.reviewId,
      action: 'edited',
      finalTranslation: 'Bayar {int_0} eddies',
      sourceBaselineSha256: VALID_SHA,
    });
    assert.equal(dec.tmRecord.origin, 'human_override');
    assert.equal(dec.tmRecord.humanApproved, true);
    assert.equal(listPendingReviewItems(queue).length, 0);
  });
});

async function buildIsolated4BFixture() {
  const root = makeTempDir('cp77-4b-e2e-');
  const gameRoot = path.join(root, 'game');
  const textArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
  fs.mkdirSync(path.dirname(textArch), { recursive: true });
  fs.writeFileSync(textArch, 'TEXT_ARCHIVE', 'utf8');
  fs.writeFileSync(ctxArch, 'CTX_ARCHIVE', 'utf8');

  fs.mkdirSync(path.join(root, 'config', 'glossary'), { recursive: true });
  fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
  for (const sf of fs.readdirSync(SCHEMAS_DIR)) {
    fs.copyFileSync(path.join(SCHEMAS_DIR, sf), path.join(root, 'schemas', sf));
  }
  fs.copyFileSync(
    path.join(REPO_ROOT, 'config', 'translation-pipeline.json'),
    path.join(root, 'config', 'translation-pipeline.json')
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'),
    path.join(root, 'config', 'glossary', 'seed-glossary.json')
  );

  const cfg = {
    gameRoot,
    sourceArchives: { base: textArch },
    modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
    workDirs: {
      reports: 'work/reports',
      inventoryJson: 'work/inventory/json',
      inventoryReports: 'work/reports/inventory',
    },
  };
  const contextCfg = {
    contextArchives: { base_audio: ctxArch },
    workDirs: {
      contextBundles: 'work/context/bundles',
      contextBaselineReport: 'work/reports/context-source-hashes.json',
    },
  };
  fs.writeFileSync(path.join(root, 'config', 'paths.json'), JSON.stringify(cfg, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(root, 'config', 'context-sources.json'),
    JSON.stringify({ contextArchives: { base_audio: ctxArch }, workDirs: contextCfg.workDirs }, null, 2),
    'utf8'
  );

  await captureSourceBaseline(cfg, root);
  await captureContextBaseline({ cfg, contextCfg, projectRoot: root });

  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'context', 'bundles'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'work', 'reports', 'inventory-extraction.json'),
    JSON.stringify({
      status: 'completed',
      archives: { base: { pairedEntries: [{ archiveEntry: 'base\\sub\\q.json', jsonRelativePath: 'sub\\q.json.json' }] } },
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
              entries: [
                { stringId: '1', femaleVariant: 'Line one', maleVariant: '' },
                { stringId: '2', femaleVariant: 'Line two', maleVariant: '' },
                { stringId: '3', femaleVariant: 'Line three', maleVariant: '' },
              ],
            },
          },
        },
      },
    }),
    'utf8'
  );

  const sha = 'D'.repeat(64);
  const bundles = [0, 1, 2].map((idx) =>
    JSON.stringify({
      schemaVersion: '4a.1.0',
      sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
      entryKey: `base::base\\sub\\q.json::${idx + 1}::${idx}`,
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      kind: 'subtitle',
      category: idx < 2 ? 'quest_main' : 'quest_minor',
      entryId: String(idx + 1),
      secondaryKey: null,
      contextConfidence: idx < 2 ? 'direct_verified_scene' : 'insufficient_context',
      contextSourceKind: idx < 2 ? 'scene_resource' : 'none',
      resolutionStatus: idx < 2 ? 'resolved_direct' : 'insufficient_context',
      resolutionReason: 'fixture',
      evidence: [],
      sceneContext: null,
      voiceoverContext: null,
      lengthContext: null,
      journalContext: null,
      conflicts: [],
    })
  );
  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
    bundles.slice(0, 2).join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__quest_minor.jsonl'),
    bundles[2] + '\n',
    'utf8'
  );

  // Set maxEntries=1 for dialogue_conversational so we get 2 separate packages for crash+resume test
  const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
  pipeCfg.batchLimits.dialogue_conversational.maxEntries = 1;
  pipeCfg.batchLimits.low_context_or_ambiguous.maxEntries = 1;
  fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

  return root;
}

describe('4B.3 Orchestrator E2E: Two-Level Fingerprints, Dry-Run, & Crash Recovery', () => {
  it('invalidates entryFingerprint and packageFingerprint on version or model changes', () => {
    const base = {
      entryKey: 'k1',
      expectedOldSha256: VALID_SHA,
      contextBundleSha256: VALID_SHA,
      glossaryVersion: 'G1',
      promptVersion: 'P1',
      stylePolicyHash: 'S1',
      providerId: 'mock',
      modelId: 'mock-id-v1',
      modelVersion: '1.0.0',
      adapterVersion: '4b.1.0',
      qaPolicyVersion: '4b.qa.1.0',
      schemaVersion: '4b.1.0',
    };
    const fp1 = computeEntryFingerprint(base);
    assert.notEqual(computeEntryFingerprint({ ...base, modelVersion: '2.0.0' }), fp1);
    assert.notEqual(computeEntryFingerprint({ ...base, qaPolicyVersion: '4b.qa.2.0' }), fp1);

    const pkg1 = computePackageFingerprint({
      packageId: 'pkg_1',
      groupingAlgorithmVersion: '4b.group.1.0',
      batchLimitsApplied: { maxEntries: 25, maxChars: 3000, overlapLines: 3 },
      overlapContextSha256: VALID_SHA,
      orderedEntryFingerprints: [fp1],
    });
    const pkg2 = computePackageFingerprint({
      packageId: 'pkg_1',
      groupingAlgorithmVersion: '4b.group.2.0',
      batchLimitsApplied: { maxEntries: 25, maxChars: 3000, overlapLines: 3 },
      overlapContextSha256: VALID_SHA,
      orderedEntryFingerprints: [fp1],
    });
    assert.notEqual(pkg1, pkg2);
  });

  it('performs read-only dry-run without creating work/translation/ files, and resumes cleanly after mid-batch crash', async () => {
    const root = await buildIsolated4BFixture();

    // 1. Dry-run creates ZERO files under work/translation/
    const drySummary = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
    });
    assert.equal(drySummary.mode, 'dry_run');
    assert.equal(drySummary.totals.bundlesStreamed, 3);
    assert.equal(drySummary.totals.packagesPlanned, 3);
    assert.equal(drySummary.totals.estimatedReviewQueue.P1_INSUFFICIENT_CONTEXT, 1);
    assert.equal(fs.existsSync(path.join(root, 'work', 'translation')), false);

    // 2. Simulate mid-batch crash after 1 package
    await assert.rejects(
      () =>
        runTranslationPipeline({
          projectRoot: root,
          dryRun: false,
          provider: 'mock',
          simulateCrashAfterPackages: 1,
        }),
      /SIMULATED_MID_BATCH_CRASH/
    );
    // Lock must be cleanly released on crash
    assert.equal(fs.existsSync(path.join(root, 'work', 'translation', 'run.lock')), false);

    // 3. Resume reuses 1 pre-crash qa_passed entry from TM and executes ONLY the remaining 2
    const resumed = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
      resume: true,
    });
    assert.equal(resumed.totals.tmReused, 1);
    assert.equal(resumed.totals.packagesExecuted, 2);

    // 4. Second full resume reuses 2 qa_passed entries from TM and skips 1 via checkpoint (0 AI calls!)
    const secondRun = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
      resume: true,
    });
    assert.equal(secondRun.totals.tmReused, 2);
    assert.equal(secondRun.totals.packagesSkippedCheckpoint, 1);
    assert.equal(secondRun.totals.packagesExecuted, 0);
  });
});
