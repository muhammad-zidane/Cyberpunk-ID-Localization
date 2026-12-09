import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertSchemaSupported, validateAgainstSchema } from '../scripts/lib/schema-validator.mjs';
import {
  CorruptedJsonlMidFileError,
  appendJsonlChecked,
  sha256Upper,
} from '../scripts/lib/translation-storage.mjs';
import {
  checkTier1TmIntegrity,
  loadTmStore,
  recordTmEntry,
} from '../scripts/lib/tm-store.mjs';
import { runTranslationPipeline } from '../scripts/lib/translation-orchestrator.mjs';
import {
  resolveAssemblyPlan,
  readJsonlCheckedReadOnly,
} from '../scripts/lib/assembly-resolver.mjs';
import {
  assertSafeAssemblyCleanTarget,
  assertSafeOutputDir,
} from '../scripts/lib/assembly-reconstructor.mjs';
import {
  publishArchivesAtomically,
  recoverInterruptedPublishTransaction,
  executeAssemblyBuild,
} from '../scripts/lib/assembly-packer.mjs';
import { buildAssemblyMarkdownReport } from '../scripts/lib/assembly-report.mjs';
import { parseAssembleCliArgs } from '../scripts/assemble-localization.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';
import { captureContextBaseline } from '../scripts/lib/context-baseline.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');

const tempDirs = [];
function makeTempDir(prefix = 'cp77-4c1-') {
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

async function buildIsolated4CFixture({ includeEp1 = true } = {}) {
  const root = makeTempDir('cp77-4c-res-');
  const gameRoot = path.join(root, 'game');
  const baseTextArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ep1TextArch = path.join(gameRoot, 'archive', 'pc', 'ep1', 'lang_en_text.archive');
  const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
  fs.mkdirSync(path.dirname(baseTextArch), { recursive: true });
  fs.mkdirSync(path.dirname(ep1TextArch), { recursive: true });
  fs.writeFileSync(baseTextArch, 'BASE_TEXT', 'utf8');
  fs.writeFileSync(ep1TextArch, 'EP1_TEXT', 'utf8');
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

  const sourceArchives = includeEp1
    ? { base: baseTextArch, ep1: ep1TextArch }
    : { base: baseTextArch };
  const cfg = {
    gameRoot,
    sourceArchives,
    modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
    distDir: 'dist',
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
    JSON.stringify(contextCfg, null, 2),
    'utf8'
  );

  await captureSourceBaseline(cfg, root);
  await captureContextBaseline({ cfg, contextCfg, projectRoot: root });

  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'onscreens'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'base', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'inventory', 'json', 'ep1', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'reports', 'inventory'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'context', 'bundles'), { recursive: true });

  const baseOnscreensRel = 'base\\onscreens\\onscreens.json';
  const baseSubRel = 'base\\sub\\q.json';
  const ep1SubRel = 'ep1\\sub\\ep1_q.json';

  const pairedBase = [
    { archiveEntry: baseOnscreensRel, jsonRelativePath: 'onscreens\\onscreens.json.json', isNumericHash: false },
    { archiveEntry: baseSubRel, jsonRelativePath: 'sub\\q.json.json', isNumericHash: false },
  ];
  const pairedEp1 = includeEp1
    ? [{ archiveEntry: ep1SubRel, jsonRelativePath: 'sub\\ep1_q.json.json', isNumericHash: false }]
    : [];

  fs.writeFileSync(
    path.join(root, 'work', 'reports', 'inventory-extraction.json'),
    JSON.stringify({
      status: 'completed',
      archives: {
        base: { pairedEntries: pairedBase },
        ...(includeEp1 ? { ep1: { pairedEntries: pairedEp1 } } : {}),
      },
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(root, 'work', 'reports', 'inventory', 'file-inventory.json'),
    JSON.stringify({
      files: [
        {
          archive: 'base',
          resolvedPath: baseOnscreensRel,
          rootType: 'localizationPersistenceOnScreenEntries',
          activeInRuntime: true,
          excludedFromActiveMetrics: false,
          pathResolutionSource: 'wolvenkit_hash_db',
        },
        {
          archive: 'base',
          resolvedPath: 'base\\onscreens\\onscreens_final.json',
          rootType: 'localizationPersistenceOnScreenEntries',
          activeInRuntime: false,
          excludedFromActiveMetrics: true,
          pathResolutionSource: 'wolvenkit_hash_db',
        },
        {
          archive: 'base',
          resolvedPath: baseSubRel,
          rootType: 'localizationPersistenceSubtitleEntries',
          activeInRuntime: true,
          excludedFromActiveMetrics: false,
          pathResolutionSource: 'wolvenkit_hash_db',
        },
        ...(includeEp1
          ? [
              {
                archive: 'ep1',
                resolvedPath: ep1SubRel,
                rootType: 'localizationPersistenceSubtitleEntries',
                activeInRuntime: true,
                excludedFromActiveMetrics: false,
                pathResolutionSource: 'wolvenkit_hash_db',
              },
            ]
          : []),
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
                { primaryKey: '10', secondaryKey: 'UI-Settings-Audio', femaleVariant: 'Audio', maleVariant: '' },
                { primaryKey: '11', secondaryKey: 'UI-Credits-Crew-1', femaleVariant: 'Jane Doe', maleVariant: '' },
                { primaryKey: '12', secondaryKey: 'UI-Menus-Save', femaleVariant: 'Save Game', maleVariant: '' },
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
                { stringId: '100', femaleVariant: 'Hey V.', maleVariant: 'Hey man.' },
                { stringId: '101', femaleVariant: 'Wait here.', maleVariant: '' },
                { stringId: '102', femaleVariant: 'Keep original.', maleVariant: '' },
              ],
            },
          },
        },
      },
    }),
    'utf8'
  );

  if (includeEp1) {
    fs.writeFileSync(
      path.join(root, 'work', 'inventory', 'json', 'ep1', 'sub', 'ep1_q.json.json'),
      JSON.stringify({
        Data: {
          RootChunk: {
            root: {
              Data: {
                $type: 'localizationPersistenceSubtitleEntries',
                entries: [{ stringId: '200', femaleVariant: 'Welcome to Dogtown.', maleVariant: '' }],
              },
            },
          },
        },
      }),
      'utf8'
    );
  }

  const sha = 'A'.repeat(64);
  const mkBundle = (archive, depotPath, kind, category, entryId, idx, secondaryKey, conf) =>
    JSON.stringify({
      schemaVersion: '4a.1.0',
      sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
      entryKey: `${archive}::${depotPath}::${entryId}::${idx}`,
      archive,
      depotPath,
      kind,
      category,
      entryId,
      secondaryKey,
      contextConfidence: conf,
      contextSourceKind: kind === 'onscreen' ? 'onscreen_secondary_key' : conf === 'insufficient_context' ? 'none' : 'scene_resource',
      resolutionStatus: kind === 'onscreen' ? 'resolved_secondary_key' : conf === 'insufficient_context' ? 'insufficient_context' : 'resolved_direct',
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
      mkBundle('base', baseOnscreensRel, 'onscreen', 'ui_menu_settings', '10', 0, 'UI-Settings-Audio', 'secondary_key_only'),
      mkBundle('base', baseOnscreensRel, 'onscreen', 'ui_credits', '11', 1, 'UI-Credits-Crew-1', 'secondary_key_only'),
      mkBundle('base', baseOnscreensRel, 'onscreen', 'ui_menu_settings', '12', 2, 'UI-Menus-Save', 'secondary_key_only'),
    ].join('\n') + '\n',
    'utf8'
  );

  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
    [
      mkBundle('base', baseSubRel, 'subtitle', 'quest_main', '100', 0, null, 'insufficient_context'),
      mkBundle('base', baseSubRel, 'subtitle', 'quest_main', '101', 1, null, 'direct_verified_scene'),
      mkBundle('base', baseSubRel, 'subtitle', 'quest_main', '102', 2, null, 'direct_verified_scene'),
    ].join('\n') + '\n',
    'utf8'
  );

  if (includeEp1) {
    fs.writeFileSync(
      path.join(root, 'work', 'context', 'bundles', 'ep1__quest_main.jsonl'),
      mkBundle('ep1', ep1SubRel, 'subtitle', 'quest_main', '200', 0, null, 'direct_verified_scene') + '\n',
      'utf8'
    );
  }

  return root;
}

describe('4C.1 Foundation Hardening, Schema, & Assembly Resolver', () => {
  it('validates assembly-manifest.schema.json with assertSchemaSupported', () => {
    assert.doesNotThrow(() => assertSchemaSupported(readSchema('assembly-manifest.schema.json')));
  });

  it('Observation 2: enforces newline parity directly in checkTier1TmIntegrity and recordTmEntry', () => {
    const dir = makeTempDir();
    const res = checkTier1TmIntegrity('Line 1\nLine 2', 'Baris 1 Baris 2');
    assert.equal(res.passed, false);
    assert.ok(res.errors.some((e) => e.includes('newline count mismatch')));

    const tmSchema = readSchema('tm-record.schema.json');
    const store = loadTmStore({
      ledgerPath: path.join(dir, 'tm.jsonl'),
      quarantineDir: path.join(dir, 'quarantine'),
      tmSchema,
    });
    assert.throws(
      () =>
        recordTmEntry({
          store,
          tmSchema,
          entry: {
            entryKey: 'base::sub::1::0',
            field: 'femaleVariant',
            sourceText: 'Line 1\nLine 2',
            targetText: 'Baris 1 Baris 2',
            category: 'quest_main',
            reusePolicy: 'reference_hint_only',
            origin: 'human_override',
            humanApproved: true,
          },
        }),
      /newline count mismatch/
    );
  });

  it('Observation 1 & Dry-Run Transparency: emits TM patches and separates uniqueEntries vs fieldSlots', async () => {
    const root = await buildIsolated4CFixture({ includeEp1: false });

    // Dry-run transparency: base__quest_main entry 100 has BOTH fv and mv + insufficient_context
    const dry = await runTranslationPipeline({
      projectRoot: root,
      dryRun: true,
      provider: 'mock',
    });
    assert.equal(dry.totals.uniqueEntriesEvaluated, 6); // 6 active entries (5 non-DNT + 1 DNT)
    assert.equal(dry.totals.creditsDntSkipped, 1);
    assert.equal(dry.totals.creditsDntSkippedEntries, 1);
    assert.equal(dry.totals.estimatedReviewQueueSlots.P1_INSUFFICIENT_CONTEXT, 2); // entry 100 fv + mv
    assert.equal(dry.totals.estimatedReviewQueueEntries.P1_INSUFFICIENT_CONTEXT, 1); // entry 100 counted ONCE

    // Run 1 (mock) populates TM + patches
    const run1 = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
    });
    assert.ok(run1.totals.actualPatched >= 4);

    // Run 2 (no resume, TM reuse active) MUST emit patch records on TM hit (Observation 1)
    const run2 = await runTranslationPipeline({
      projectRoot: root,
      dryRun: false,
      provider: 'mock',
      resume: false,
    });
    assert.ok(run2.totals.tmReused >= 2);
    assert.equal(run2.totals.tmPatchesEmitted, run2.totals.tmReused);
  });

  it('DNT Hard Guard blocks patch, TM, and human override unless explicit human exception exists', async () => {
    const root = await buildIsolated4CFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const tmSchema = readSchema('tm-record.schema.json');
    const baselineSha = sha256Upper(
      [sha256Upper('BASE_TEXT'), sha256Upper('EP1_TEXT')].sort().join(':')
    );

    const dntEntryKey = 'base::base\\onscreens\\onscreens.json::11::1';
    const dntPatchPath = path.join(root, pipeCfg.workDirs.patchesDir, 'base__onscreen_active.jsonl');
    appendJsonlChecked(dntPatchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_dnt_attempt',
      entryKey: dntEntryKey,
      archive: 'base',
      depotPath: 'base\\onscreens\\onscreens.json',
      entryId: '11',
      secondaryKey: 'UI-Credits-Crew-1',
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Jane Doe'),
      newValue: 'Jane Doe Diterjemahkan',
      status: 'qa_passed',
      contextConfidence: 'secondary_key_only',
      sourceBaselineSha256: baselineSha,
      updatedAt: new Date().toISOString(),
    });

    const tmStore = loadTmStore({
      ledgerPath: path.join(root, pipeCfg.workDirs.tmDir, 'tm-ledger.jsonl'),
      quarantineDir: path.join(root, pipeCfg.workDirs.quarantineDir),
      tmSchema,
    });
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: dntEntryKey,
        field: 'femaleVariant',
        sourceText: 'Jane Doe',
        targetText: 'Jane Doe Versi Manusia',
        category: 'ui_credits',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'human_override',
        humanApproved: true,
        sourceBaselineSha256: baselineSha,
      },
    });

    const planBlocked = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(planBlocked.resolvedEdits.length, 0);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.evaluatedEntries, 1);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.evaluatedSlots, 1);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.blockedEntries, 1);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.blockedSlots, 1);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.suppressedHumanOverrides, 1);
    assert.equal(planBlocked.manifestPreview.counts.dntDecisions.suppressedPatches, 1);
    assert.equal(planBlocked.dntAudit.evaluated, true);
    assert.equal(planBlocked.dntAudit.blockedCandidates.length, 1);
    assert.equal(planBlocked.dntAudit.blockedCandidates[0].suppressedPatchIds[0], 'pat_dnt_attempt');

    // Now configure an explicit human-approved DNT exception
    pipeCfg.assembly.dntExplicitExceptions = [
      { entryKey: dntEntryKey, approvedBy: 'lead_reviewer', reason: 'Verified translatable role label' },
    ];
    fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

    const planAllowed = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(planAllowed.resolvedEdits.length, 1);
    assert.equal(planAllowed.resolvedEdits[0].newValue, 'Jane Doe Versi Manusia');
    assert.equal(planAllowed.manifestPreview.counts.dntDecisions.explicitExceptionsUsedEntries, 1);
    assert.equal(planAllowed.manifestPreview.counts.dntDecisions.explicitExceptionsUsedSlots, 1);
    assert.equal(planAllowed.dntAudit.explicitExceptionsUsed.length, 1);
  });

  it('DNT Preconditions: separates entry vs slot counters on dual-variant DNT and emits complete read-only audit when 0 candidates blocked', async () => {
    const root = await buildIsolated4CFixture({ includeEp1: false });
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const tmSchema = readSchema('tm-record.schema.json');
    const baselineSha = sha256Upper(sha256Upper('BASE_TEXT'));

    // Make entry 11 (UI-Credits-Crew-1) dual-variant in onscreens.json.json
    const onscreensPath = path.join(root, 'work', 'inventory', 'json', 'base', 'onscreens', 'onscreens.json.json');
    const doc = JSON.parse(fs.readFileSync(onscreensPath, 'utf8'));
    doc.Data.RootChunk.root.Data.entries[1].maleVariant = 'John Doe';
    fs.writeFileSync(onscreensPath, JSON.stringify(doc, null, 2), 'utf8');

    // 1. DNT entry with ZERO candidates -> read-only audit must still prove DNT evaluated
    const planNoCand = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly')), false);
    const dntNoCand = planNoCand.manifestPreview.counts.dntDecisions;
    assert.equal(dntNoCand.evaluatedEntries, 1);
    assert.equal(dntNoCand.evaluatedSlots, 2);
    assert.equal(dntNoCand.blockedEntries, 0);
    assert.equal(dntNoCand.blockedSlots, 0);
    assert.equal(planNoCand.dntAudit.evaluated, true);
    assert.equal(planNoCand.dntAudit.blockedCandidates.length, 0);
    assert.match(planNoCand.dntAudit.evaluatedEntryKeysDigestSha256, /^[A-F0-9]{64}$/);
    assert.ok(planNoCand.dntAudit.summaryNote.includes('1 unique entries (2 slots)'));

    // 2. Add patch on femaleVariant AND TM auto-reuse on maleVariant -> 1 blockedEntry, 2 blockedSlots
    const dntEntryKey = 'base::base\\onscreens\\onscreens.json::11::1';
    appendJsonlChecked(path.join(root, pipeCfg.workDirs.patchesDir, 'base__onscreen_active.jsonl'), {
      schemaVersion: '4b.1.0',
      patchId: 'pat_dnt_fv',
      entryKey: dntEntryKey,
      archive: 'base',
      depotPath: 'base\\onscreens\\onscreens.json',
      entryId: '11',
      secondaryKey: 'UI-Credits-Crew-1',
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Jane Doe'),
      newValue: 'Jane Doe Patch',
      status: 'qa_passed',
      contextConfidence: 'secondary_key_only',
      sourceBaselineSha256: baselineSha,
      updatedAt: new Date().toISOString(),
    });
    const tmStore = loadTmStore({
      ledgerPath: path.join(root, pipeCfg.workDirs.tmDir, 'tm-ledger.jsonl'),
      quarantineDir: path.join(root, pipeCfg.workDirs.quarantineDir),
      tmSchema,
    });
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: 'base::base\\onscreens\\onscreens.json::999::9',
        field: 'maleVariant',
        sourceText: 'John Doe',
        targetText: 'John Doe TM',
        category: 'ui_credits',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'ai_qa_passed',
        humanApproved: false,
        sourceBaselineSha256: baselineSha,
      },
    });

    const planDualBlocked = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly')), false);
    const dntDual = planDualBlocked.manifestPreview.counts.dntDecisions;
    assert.equal(dntDual.evaluatedEntries, 1);
    assert.equal(dntDual.evaluatedSlots, 2);
    assert.equal(dntDual.blockedEntries, 1);
    assert.equal(dntDual.blockedSlots, 2);
    assert.equal(dntDual.suppressedPatches, 1);
    assert.equal(dntDual.suppressedTm, 1);
    assert.equal(planDualBlocked.manifestPreview.counts.uniqueEntries.dntBlocked, dntDual.blockedEntries);
    assert.equal(planDualBlocked.manifestPreview.counts.uniqueEntries.dntEvaluated, dntDual.evaluatedEntries);
    assert.ok(dntDual.evaluatedSlots >= dntDual.evaluatedEntries);
    assert.ok(dntDual.blockedEntries <= dntDual.evaluatedEntries);
    assert.ok(dntDual.blockedSlots <= dntDual.evaluatedSlots);
    assert.equal(planDualBlocked.dntAudit.blockedCandidates.length, 2);
  });

  it('enforces precedence (human_override > patch > TM), policies (qa_and_human vs human_approved_only), and split/combined archive modes', async () => {
    const root = await buildIsolated4CFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const tmSchema = readSchema('tm-record.schema.json');
    const baselineSha = sha256Upper(
      [sha256Upper('BASE_TEXT'), sha256Upper('EP1_TEXT')].sort().join(':')
    );

    const patchBase = path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl');
    const patchEp1 = path.join(root, pipeCfg.workDirs.patchesDir, 'ep1__quest_main.jsonl');

    // 1. qa_passed patch + human_override TM on entry 100 -> human_override MUST win
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_100_ai',
      entryKey: 'base::base\\sub\\q.json::100::0',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '100',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Hey V.'),
      newValue: 'Hai V (AI)',
      status: 'qa_passed',
      contextConfidence: 'insufficient_context',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    // 2. needs_human_review on entry 100 maleVariant -> MUST be excluded
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_100_mv_needs_rev',
      entryKey: 'base::base\\sub\\q.json::100::0',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '100',
      secondaryKey: null,
      field: 'maleVariant',
      expectedOldSha256: sha256Upper('Hey man.'),
      newValue: 'Hai bung (unreviewed)',
      status: 'needs_human_review',
      contextConfidence: 'insufficient_context',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    // 3. qa_passed on ep1 entry 200
    appendJsonlChecked(patchEp1, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_200_ep1',
      entryKey: 'ep1::ep1\\sub\\ep1_q.json::200::0',
      archive: 'ep1',
      depotPath: 'ep1\\sub\\ep1_q.json',
      entryId: '200',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Welcome to Dogtown.'),
      newValue: 'Selamat datang di Dogtown.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    // 4. qa_passed on entry 102, but human decision = keep_english -> must NOT be edited
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_102_ai',
      entryKey: 'base::base\\sub\\q.json::102::2',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '102',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Keep original.'),
      newValue: 'Harusnya tidak dipakai',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });

    const decisionsPath = path.join(root, pipeCfg.workDirs.reviewsDir, 'decisions.jsonl');
    appendJsonlChecked(decisionsPath, {
      schemaVersion: '4b.1.0',
      reviewId: 'rev_102',
      entryKey: 'base::base\\sub\\q.json::102::2',
      field: 'femaleVariant',
      action: 'keep_english',
      finalTranslation: 'Keep original.',
      reviewer: 'human',
      decidedAt: '2026-11-26T11:00:00Z',
    });

    const tmStore = loadTmStore({
      ledgerPath: path.join(root, pipeCfg.workDirs.tmDir, 'tm-ledger.jsonl'),
      quarantineDir: path.join(root, pipeCfg.workDirs.quarantineDir),
      tmSchema,
    });
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: 'base::base\\sub\\q.json::100::0',
        field: 'femaleVariant',
        sourceText: 'Hey V.',
        targetText: 'Hei V (Manusia)',
        category: 'quest_main',
        reusePolicy: 'reference_hint_only',
        origin: 'human_override',
        humanApproved: true,
        sourceBaselineSha256: baselineSha,
        glossaryVersion: 'OLD_GLOSSARY',
      },
    });
    // TM fallback for UI entry 10 (Audio -> Audio ID)
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: 'base::base\\onscreens\\onscreens.json::10::0',
        field: 'femaleVariant',
        sourceText: 'Audio',
        targetText: 'Suara',
        category: 'ui_menu_settings',
        reusePolicy: 'safe_exact_auto_reuse',
        origin: 'ai_qa_passed',
        humanApproved: false,
        sourceBaselineSha256: baselineSha,
      },
    });

    // Default: policy='qa_and_human', archiveMode='split'
    const splitPlan = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(splitPlan.manifestPreview.policy, 'qa_and_human');
    assert.equal(splitPlan.manifestPreview.archiveMode, 'split');
    assert.equal(splitPlan.resolvedEdits.length, 3); // entry 100 fv (human_override), entry 10 fv (tm_fallback), ep1 200 fv (qa_passed)
    assert.equal(splitPlan.warnings.length, 1); // HUMAN_OVERRIDE_GLOSSARY_DRIFT warning
    assert.equal(splitPlan.warnings[0].code, 'HUMAN_OVERRIDE_GLOSSARY_DRIFT');
    assert.equal(splitPlan.manifestPreview.archiveOutputs.length, 2);
    assert.equal(splitPlan.manifestPreview.archiveOutputs[0].archiveFileName, 'CyberpunkID_Base.archive');
    assert.equal(splitPlan.manifestPreview.archiveOutputs[0].editCount, 2);
    assert.equal(splitPlan.manifestPreview.archiveOutputs[1].archiveFileName, 'CyberpunkID_EP1.archive');
    assert.equal(splitPlan.manifestPreview.archiveOutputs[1].editCount, 1);

    // Policy: human_approved_only excludes qa_passed and tm_fallback
    const humanOnlyPlan = await resolveAssemblyPlan({
      projectRoot: root,
      policy: 'human_approved_only',
      archiveMode: 'combined',
      dryRun: true,
    });
    assert.equal(humanOnlyPlan.resolvedEdits.length, 1);
    assert.equal(humanOnlyPlan.resolvedEdits[0].provenanceId.startsWith('tm_'), true);
    assert.equal(humanOnlyPlan.manifestPreview.archiveOutputs.length, 1);
    assert.equal(humanOnlyPlan.manifestPreview.archiveOutputs[0].archiveFileName, 'CyberpunkID_Localization.archive');

    // strictGlossaryDrift=true rejects glossary drift on human_override
    await assert.rejects(
      () => resolveAssemblyPlan({ projectRoot: root, dryRun: true, strictGlossaryDrift: true }),
      /HUMAN_OVERRIDE_GLOSSARY_DRIFT/
    );
  });

  it('accepts stale-glossary patches whose keep-English term uses an allowed variant', async () => {
    const root = await buildIsolated4CFixture({ includeEp1: false });
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const baselineSha = sha256Upper(sha256Upper('BASE_TEXT'));
    const sourceRel = 'base\\sub\\q.json';
    const sourceAbs = path.join(root, 'work', 'inventory', 'json', 'base', 'sub', 'q.json.json');

    const doc = JSON.parse(fs.readFileSync(sourceAbs, 'utf8'));
    const entries = doc.Data.RootChunk.root.Data.entries;
    entries.push({ stringId: '103', femaleVariant: "We're with the Mox.", maleVariant: '' });
    entries.push({ stringId: '104', femaleVariant: "We're with the Mox.", maleVariant: '' });
    fs.writeFileSync(sourceAbs, JSON.stringify(doc), 'utf8');

    const sha = 'A'.repeat(64);
    const mkBundle = (entryId, idx) =>
      JSON.stringify({
        schemaVersion: '4a.1.0',
        sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
        entryKey: `base::${sourceRel}::${entryId}::${idx}`,
        archive: 'base',
        depotPath: sourceRel,
        kind: 'subtitle',
        category: 'quest_main',
        entryId,
        secondaryKey: null,
        contextConfidence: 'direct_verified_scene',
        contextSourceKind: 'scene_resource',
        resolutionStatus: 'resolved_direct',
        resolutionReason: 'fixture',
        evidence: [],
        sceneContext: null,
        voiceoverContext: null,
        lengthContext: null,
        journalContext: null,
        conflicts: [],
      });
    fs.appendFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
      [mkBundle('103', 3), mkBundle('104', 4)].join('\n') + '\n',
      'utf8'
    );

    const patchBase = path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl');
    const mkPatch = (patchId, entryId, idx, newValue) =>
      appendJsonlChecked(patchBase, {
        schemaVersion: '4b.1.0',
        patchId,
        entryKey: `base::${sourceRel}::${entryId}::${idx}`,
        archive: 'base',
        depotPath: sourceRel,
        entryId,
        secondaryKey: null,
        field: 'femaleVariant',
        expectedOldSha256: sha256Upper("We're with the Mox."),
        newValue,
        status: 'qa_passed',
        contextConfidence: 'direct_verified_scene',
        sourceBaselineSha256: baselineSha,
        glossaryVersion: 'OLD_GLOSSARY',
        updatedAt: '2026-11-26T10:00:00Z',
      });
    mkPatch('pat_103_mox_variant', '103', 3, 'Kita dari Mox.');
    mkPatch('pat_104_mox_missing', '104', 4, 'Kita dari geng itu.');

    const relaxed = await resolveAssemblyPlan({ projectRoot: root, dryRun: true, allowPriorGlossary: true });
    assert.equal(relaxed.resolvedEdits.some((e) => e.entryKey === 'base::base\\sub\\q.json::103::3'), true);
    assert.equal(relaxed.resolvedEdits.some((e) => e.entryKey === 'base::base\\sub\\q.json::104::4'), false);
    assert.equal(relaxed.manifestPreview.counts.excludedByReason.stale_glossary_version, 1);

    const strict = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(strict.resolvedEdits.some((e) => e.entryKey === 'base::base\\sub\\q.json::103::3'), false);
    assert.equal(strict.manifestPreview.counts.excludedByReason.stale_glossary_version, 2);
  });

  it('fails closed on conflicting patches, stale source, inactive targets, orphan entries, and corrupted JSONL', async () => {
    const root = await buildIsolated4CFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const baselineSha = sha256Upper(
      [sha256Upper('BASE_TEXT'), sha256Upper('EP1_TEXT')].sort().join(':')
    );
    const patchBase = path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl');

    // 1. Conflicting eligible patches with same entryFingerprint -> FAIL-CLOSED
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_c1',
      entryKey: 'base::base\\sub\\q.json::101::1',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '101',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Wait here.'),
      newValue: 'Tunggu di sini.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      entryFingerprint: 'F'.repeat(64),
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_c2',
      entryKey: 'base::base\\sub\\q.json::101::1',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '101',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Wait here.'),
      newValue: 'Tunggu sebentar.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      entryFingerprint: 'F'.repeat(64),
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:01:00Z',
    });
    await assert.rejects(
      () => resolveAssemblyPlan({ projectRoot: root, dryRun: true }),
      /CONFLICTING_PATCH_VALUES/
    );

    // 2. Stale expectedOldSha256 -> FAIL-CLOSED
    fs.rmSync(patchBase);
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_stale',
      entryKey: 'base::base\\sub\\q.json::101::1',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '101',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: '0'.repeat(64),
      newValue: 'Tunggu di sini.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    await assert.rejects(
      () => resolveAssemblyPlan({ projectRoot: root, dryRun: true }),
      /STALE_SOURCE/
    );

    // 3. Inactive target (onscreens_final.json) -> FAIL-CLOSED
    fs.rmSync(patchBase);
    appendJsonlChecked(patchBase, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_inactive',
      entryKey: 'base::base\\onscreens\\onscreens_final.json::10::0',
      archive: 'base',
      depotPath: 'base\\onscreens\\onscreens_final.json',
      entryId: '10',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Audio'),
      newValue: 'Suara',
      status: 'qa_passed',
      contextConfidence: 'secondary_key_only',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    await assert.rejects(
      () => resolveAssemblyPlan({ projectRoot: root, dryRun: true }),
      /NON_PATCHABLE_TARGET/
    );

    // 4. Read-only JSONL corruption detection -> CorruptedJsonlMidFileError
    fs.writeFileSync(patchBase, '{"broken_json":\n', 'utf8');
    assert.throws(
      () => readJsonlCheckedReadOnly(patchBase),
      (err) => err instanceof CorruptedJsonlMidFileError
    );
  });
});

describe('4C.2 Reconstructor, Packer, Atomic Crash/Rollback, & Real WolvenKit 41-.bin Verification', () => {
  it('enforces assertSafeAssemblyCleanTarget and blocks gameRoot/modDir in assertSafeOutputDir', () => {
    const root = makeTempDir('cp77-4c2-guard-');
    const asmRoot = path.join(root, 'work', 'assembly');
    fs.mkdirSync(path.join(asmRoot, 'runs', 'b1'), { recursive: true });

    assert.throws(() => assertSafeAssemblyCleanTarget(root, root), /protected directory/);
    assert.throws(() => assertSafeAssemblyCleanTarget(path.join(root, 'work'), root), /protected directory/);
    assert.throws(() => assertSafeAssemblyCleanTarget(asmRoot, root), /protected directory/);
    assert.throws(() => assertSafeAssemblyCleanTarget(path.join(root, 'dist'), root), /out-of-scope/);
    assert.doesNotThrow(() => assertSafeAssemblyCleanTarget(path.join(asmRoot, 'runs', 'b1'), root));

    const gameRoot = path.join(root, 'game');
    const externalMod = path.join(root, 'external_mod');
    const cfg = { gameRoot, modDir: externalMod };
    assert.throws(() => assertSafeOutputDir(gameRoot, cfg, root), /gameRoot/);
    assert.throws(() => assertSafeOutputDir(externalMod, cfg, root), /modDir/);
    assert.throws(() => assertSafeOutputDir(path.join(gameRoot, 'archive', 'pc', 'mod'), cfg, root), /gameRoot/);
    assert.throws(() => assertSafeOutputDir(path.join(root, 'work', 'inventory'), cfg, root), /work\/inventory/);
    assert.doesNotThrow(() => assertSafeOutputDir(path.join(root, 'dist'), cfg, root));
  });

  it('guarantees crash-safe atomic publish and full rollback on every swap point', () => {
    const root = makeTempDir('cp77-4c2-tx-');
    const stageDir = path.join(root, 'stage');
    const outDir = path.join(root, 'dist');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const oldBase = path.join(outDir, 'CyberpunkID_Base.archive');
    const oldEp1 = path.join(outDir, 'CyberpunkID_EP1.archive');
    fs.writeFileSync(oldBase, 'OLD_BASE_V1', 'utf8');
    fs.writeFileSync(oldEp1, 'OLD_EP1_V1', 'utf8');

    const newBase = path.join(stageDir, 'CyberpunkID_Base.archive');
    const newEp1 = path.join(stageDir, 'CyberpunkID_EP1.archive');
    fs.writeFileSync(newBase, 'NEW_BASE_V2', 'utf8');
    fs.writeFileSync(newEp1, 'NEW_EP1_V2', 'utf8');

    const stagedArchives = [
      {
        archiveTarget: 'base',
        archiveFileName: 'CyberpunkID_Base.archive',
        builtArchivePath: newBase,
        sha256: sha256Upper('NEW_BASE_V2'),
        sizeBytes: Buffer.byteLength('NEW_BASE_V2'),
      },
      {
        archiveTarget: 'ep1',
        archiveFileName: 'CyberpunkID_EP1.archive',
        builtArchivePath: newEp1,
        sha256: sha256Upper('NEW_EP1_V2'),
        sizeBytes: Buffer.byteLength('NEW_EP1_V2'),
      },
    ];

    for (const crashPoint of [
      'after_stage',
      'after_backup_before_swap',
      'mid_multi_archive_swap',
      'after_swap_before_commit',
    ]) {
      assert.throws(
        () =>
          publishArchivesAtomically({
            stagedArchives,
            outDir,
            buildId: `crash_${crashPoint}`,
            simulateCrashAt: crashPoint,
          }),
        new RegExp(`SIMULATED_PUBLISH_CRASH:${crashPoint}`)
      );
      assert.equal(fs.readFileSync(oldBase, 'utf8'), 'OLD_BASE_V1');
      assert.equal(fs.readFileSync(oldEp1, 'utf8'), 'OLD_EP1_V1');
      assert.deepEqual(fs.readdirSync(outDir).sort(), [
        'CyberpunkID_Base.archive',
        'CyberpunkID_EP1.archive',
      ]);
    }

    // Simulate hard process kill leaving an uncommitted .publish-tx journal -> auto-recovery on next run
    fs.renameSync(oldBase, path.join(outDir, 'CyberpunkID_Base.archive.bak.hardkill.tmp'));
    fs.writeFileSync(oldBase, 'HALF_SWAPPED_NEW', 'utf8');
    fs.writeFileSync(
      path.join(outDir, '.publish-tx.hardkill.json'),
      JSON.stringify({
        buildId: 'hardkill',
        state: 'swapped',
        operations: [
          {
            finalPath: oldBase,
            stagedPath: path.join(outDir, 'CyberpunkID_Base.archive.new.hardkill.tmp'),
            backupPath: path.join(outDir, 'CyberpunkID_Base.archive.bak.hardkill.tmp'),
            hadExisting: true,
          },
        ],
      }),
      'utf8'
    );
    const rec = recoverInterruptedPublishTransaction(outDir);
    assert.equal(rec.recoveredCount, 1);
    assert.equal(fs.readFileSync(oldBase, 'utf8'), 'OLD_BASE_V1');

    // Clean publish succeeds and replaces both atomically
    const pub = publishArchivesAtomically({ stagedArchives, outDir, buildId: 'clean_v2' });
    assert.equal(pub.publishedCount, 2);
    assert.equal(fs.readFileSync(oldBase, 'utf8'), 'NEW_BASE_V2');
    assert.equal(fs.readFileSync(oldEp1, 'utf8'), 'NEW_EP1_V2');
  });

  it('resumes chunked CR2W deserialization cleanly after mid-chunk crash', async () => {
    const root = await buildIsolated4CFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    pipeCfg.assembly.deserializeChunkSize = 1; // force 3 separate chunks
    fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

    // Create a minimal mock WolvenKit CLI .mjs in root/tools/
    const mockCli = path.join(root, 'mock-wkit.mjs');
    fs.writeFileSync(
      mockCli,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
if (args[0] === 'convert' && args[1] === 'deserialize') {
  const target = args[2];
  for (const f of walk(target)) {
    if (f.endsWith('.json')) fs.writeFileSync(f.slice(0, -5), fs.readFileSync(f, 'utf8'));
  }
} else if (args[0] === 'pack') {
  const src = args[1]; const outIdx = args.indexOf('-o'); const outDir = args[outIdx + 1];
  fs.mkdirSync(outDir, { recursive: true });
  const files = {};
  for (const f of walk(src)) files[path.relative(src, f)] = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(path.join(outDir, path.basename(src) + '.archive'), JSON.stringify(files));
} else if (args[0] === 'unbundle') {
  const arch = args[1]; const outIdx = args.indexOf('-o'); const outDir = args[outIdx + 1];
  const files = JSON.parse(fs.readFileSync(arch, 'utf8'));
  for (const [rel, content] of Object.entries(files)) {
    const dst = path.join(outDir, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, content);
  }
} else if (args[0] === 'convert' && args[1] === 'serialize') {
  const target = args[2];
  for (const f of walk(target)) fs.writeFileSync(f + '.json', fs.readFileSync(f, 'utf8'));
}`,
      'utf8'
    );
    const pathsCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'paths.json'), 'utf8'));
    pathsCfg.wolvenkitCli = mockCli;
    fs.writeFileSync(path.join(root, 'config', 'paths.json'), JSON.stringify(pathsCfg, null, 2), 'utf8');

    const baselineSha = sha256Upper([sha256Upper('BASE_TEXT'), sha256Upper('EP1_TEXT')].sort().join(':'));
    appendJsonlChecked(path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl'), {
      schemaVersion: '4b.1.0',
      patchId: 'pat_res_1',
      entryKey: 'base::base\\sub\\q.json::101::1',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '101',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Wait here.'),
      newValue: 'Tunggu di sini.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    appendJsonlChecked(path.join(root, pipeCfg.workDirs.patchesDir, 'base__onscreen_active.jsonl'), {
      schemaVersion: '4b.1.0',
      patchId: 'pat_res_2',
      entryKey: 'base::base\\onscreens\\onscreens.json::10::0',
      archive: 'base',
      depotPath: 'base\\onscreens\\onscreens.json',
      entryId: '10',
      secondaryKey: 'UI-Settings-Audio',
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Audio'),
      newValue: 'Suara',
      status: 'qa_passed',
      contextConfidence: 'secondary_key_only',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });

    await assert.rejects(
      () =>
        executeAssemblyBuild({
          projectRoot: root,
          resumeBuildId: 'res_test_01',
          simulateDeserializeCrashAfterChunk: 1,
        }),
      /SIMULATED_DESERIALIZE_CRASH/
    );
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly', 'assembly.lock')), false);

    const resumed = await executeAssemblyBuild({
      projectRoot: root,
      resumeBuildId: 'res_test_01',
      verifyMode: 'full_archive',
    });
    assert.equal(resumed.deserStats.chunksSkippedCheckpoint, 1);
    assert.equal(resumed.deserStats.chunksExecuted, 1);
    assert.equal(resumed.manifest.roundTripVerification.passed, true);
  });

  it('Real WolvenKit.CLI.exe integration: packs & round-trip verifies OnScreen, Subtitle, and ALL 41 numeric-hash .bin files (full_archive vs per_file_direct)', async () => {
    const cliPath = path.join(REPO_ROOT, 'tools', 'wolvenkit-cli', 'WolvenKit.CLI.exe');
    const realFileInvPath = path.join(REPO_ROOT, 'work', 'reports', 'inventory', 'file-inventory.json');
    const realInvExtPath = path.join(REPO_ROOT, 'work', 'reports', 'inventory-extraction.json');
    assert.ok(fs.existsSync(cliPath), 'WolvenKit.CLI.exe must exist');
    assert.ok(fs.existsSync(realFileInvPath), 'Real file-inventory.json must exist');

    const realFileInv = JSON.parse(fs.readFileSync(realFileInvPath, 'utf8'));
    const realInvExt = JSON.parse(fs.readFileSync(realInvExtPath, 'utf8'));
    const pairLookupReal = new Map();
    for (const [arch, info] of Object.entries(realInvExt.archives)) {
      for (const p of info.pairedEntries) {
        pairLookupReal.set(`${arch}::${String(p.archiveEntry).toLowerCase()}`, p.jsonRelativePath);
      }
    }

    const bin41 = realFileInv.files.filter((f) => f.pathResolutionSource === 'subtitle_map_fnv1a64');
    assert.equal(bin41.length, 41);

    const sampleTargets = [
      realFileInv.files.find(
        (f) => f.archive === 'base' && f.resolvedPath.toLowerCase() === 'base\\localization\\en-us\\onscreens\\onscreens.json'
      ),
      realFileInv.files.find(
        (f) => f.archive === 'base' && f.resolvedPath.toLowerCase() === 'base\\localization\\en-us\\subtitles\\quest\\q203\\q203_01_wakeup.json'
      ),
      realFileInv.files.find(
        (f) => f.archive === 'ep1' && f.resolvedPath.toLowerCase() === 'ep1\\localization\\en-us\\subtitles\\quest\\q301\\q301_00_holocall_hook.json'
      ),
      ...bin41,
    ];
    assert.equal(sampleTargets.length, 44);

    // Build isolated temp fixture copying ONLY these 44 real JSON files read-only
    const root = makeTempDir('cp77-4c2-real-');
    const gameRoot = path.join(root, 'game');
    const baseTextArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
    const ep1TextArch = path.join(gameRoot, 'archive', 'pc', 'ep1', 'lang_en_text.archive');
    const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
    fs.mkdirSync(path.dirname(baseTextArch), { recursive: true });
    fs.mkdirSync(path.dirname(ep1TextArch), { recursive: true });
    fs.writeFileSync(baseTextArch, 'REAL_BASE_STUB', 'utf8');
    fs.writeFileSync(ep1TextArch, 'REAL_EP1_STUB', 'utf8');
    fs.writeFileSync(ctxArch, 'REAL_CTX_STUB', 'utf8');

    fs.mkdirSync(path.join(root, 'config', 'glossary'), { recursive: true });
    fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
    for (const sf of fs.readdirSync(SCHEMAS_DIR)) {
      fs.copyFileSync(path.join(SCHEMAS_DIR, sf), path.join(root, 'schemas', sf));
    }
    fs.copyFileSync(path.join(REPO_ROOT, 'config', 'translation-pipeline.json'), path.join(root, 'config', 'translation-pipeline.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'config', 'glossary', 'seed-glossary.json'), path.join(root, 'config', 'glossary', 'seed-glossary.json'));

    const cfg = {
      gameRoot,
      sourceArchives: { base: baseTextArch, ep1: ep1TextArch },
      modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
      wolvenkitCli: cliPath,
      distDir: 'dist',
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
    fs.writeFileSync(path.join(root, 'config', 'context-sources.json'), JSON.stringify(contextCfg, null, 2), 'utf8');
    await captureSourceBaseline(cfg, root);
    await captureContextBaseline({ cfg, contextCfg, projectRoot: root });

    const baselineSha = sha256Upper([sha256Upper('REAL_BASE_STUB'), sha256Upper('REAL_EP1_STUB')].sort().join(':'));
    const pairedByArch = { base: [], ep1: [] };
    const bundleLines = [];
    const patchLines = [];
    const explicitDntExceptions = [];

    for (const f of sampleTargets) {
      const jsonRel =
        pairLookupReal.get(`${f.archive}::${f.resolvedPath.toLowerCase()}`) ??
        pairLookupReal.get(`${f.archive}::${String(f.hashDecimal).toLowerCase()}`);
      const srcAbs = path.join(REPO_ROOT, 'work', 'inventory', 'json', f.archive, jsonRel);
      const dstAbs = path.join(root, 'work', 'inventory', 'json', f.archive, jsonRel);
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(srcAbs, dstAbs);

      pairedByArch[f.archive].push({
        archiveEntry: f.pathResolutionSource === 'subtitle_map_fnv1a64' ? f.hashDecimal : f.resolvedPath,
        isNumericHash: f.pathResolutionSource === 'subtitle_map_fnv1a64',
        jsonRelativePath: jsonRel,
      });

      const doc = JSON.parse(fs.readFileSync(dstAbs, 'utf8'));
      const entries = doc.Data.RootChunk.root.Data.entries;
      const isOnscreen = f.rootType === 'localizationPersistenceOnScreenEntries';
      let idx = entries.findIndex(
        (e) =>
          typeof e.femaleVariant === 'string' &&
          e.femaleVariant.length > 0 &&
          !e.femaleVariant.startsWith('[db_db]')
      );
      if (idx < 0) {
        idx = entries.findIndex(
          (e) => typeof e.femaleVariant === 'string' && e.femaleVariant.length > 0
        );
      }
      assert.ok(idx >= 0, `Expected non-empty entry in ${f.resolvedPath}`);
      const entry = entries[idx];
      const entryId = isOnscreen ? String(entry.primaryKey) : String(entry.stringId);
      const entryKey = `${f.archive}::${f.resolvedPath}::${entryId}::${idx}`;
      if (entry.femaleVariant.startsWith('[db_db]')) {
        explicitDntExceptions.push({
          entryKey,
          approvedBy: 'test_bin_roundtrip',
          reason: 'Verify 41-.bin CR2W round-trip packing',
        });
      }
      const sha = 'A'.repeat(64);

      bundleLines.push(
        JSON.stringify({
          schemaVersion: '4a.1.0',
          sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
          entryKey,
          archive: f.archive,
          depotPath: f.resolvedPath,
          kind: isOnscreen ? 'onscreen' : 'subtitle',
          category: isOnscreen ? 'ui_menu_settings' : 'quest_main',
          entryId,
          secondaryKey: isOnscreen ? String(entry.secondaryKey ?? '') : null,
          contextConfidence: isOnscreen ? 'secondary_key_only' : 'direct_verified_scene',
          contextSourceKind: isOnscreen ? 'onscreen_secondary_key' : 'scene_resource',
          resolutionStatus: isOnscreen ? 'resolved_secondary_key' : 'resolved_direct',
          resolutionReason: 'real-subset',
          evidence: [],
          sceneContext: null,
          voiceoverContext: null,
          lengthContext: null,
          journalContext: null,
          conflicts: [],
        })
      );
      patchLines.push({
        schemaVersion: '4b.1.0',
        patchId: `pat_${sha256Upper(entryKey).slice(0, 12)}`,
        entryKey,
        archive: f.archive,
        depotPath: f.resolvedPath,
        entryId,
        secondaryKey: isOnscreen ? String(entry.secondaryKey ?? '') : null,
        field: 'femaleVariant',
        expectedOldSha256: sha256Upper(entry.femaleVariant),
        newValue: `${entry.femaleVariant} (ID-4C)`,
        status: 'qa_passed',
        contextConfidence: isOnscreen ? 'secondary_key_only' : 'direct_verified_scene',
        sourceBaselineSha256: baselineSha,
        updatedAt: '2026-11-26T10:00:00Z',
      });
    }

    fs.mkdirSync(path.join(root, 'work', 'reports', 'inventory'), { recursive: true });
    fs.mkdirSync(path.join(root, 'work', 'context', 'bundles'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'work', 'reports', 'inventory-extraction.json'),
      JSON.stringify({ status: 'completed', archives: { base: { pairedEntries: pairedByArch.base }, ep1: { pairedEntries: pairedByArch.ep1 } } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'work', 'reports', 'inventory', 'file-inventory.json'),
      JSON.stringify({ files: sampleTargets }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(root, 'work', 'context', 'bundles', 'real_subset.jsonl'),
      bundleLines.join('\n') + '\n',
      'utf8'
    );
    const patchFile = path.join(root, 'work', 'translation', 'patches', 'real_subset.jsonl');
    for (const p of patchLines) appendJsonlChecked(patchFile, p);
    if (explicitDntExceptions.length > 0) {
      const pipeCfgPath = path.join(root, 'config', 'translation-pipeline.json');
      const pipeCfg = JSON.parse(fs.readFileSync(pipeCfgPath, 'utf8'));
      pipeCfg.assembly.dntExplicitExceptions = explicitDntExceptions;
      fs.writeFileSync(pipeCfgPath, JSON.stringify(pipeCfg, null, 2), 'utf8');
    }

    // 1. Run full_archive (with control.archive + 3-Tier Deep Diff)
    const fullRes = await executeAssemblyBuild({
      projectRoot: root,
      verifyMode: 'full_archive',
    });
    assert.equal(fullRes.manifest.status, 'completed');
    assert.equal(fullRes.manifest.archiveOutputs.length, 2);
    assert.equal(fullRes.manifest.roundTripVerification.passed, true);
    assert.equal(fullRes.manifest.roundTripVerification.totalFilesVerified, 44);
    assert.equal(fullRes.roundTripDetails.numericHashFilesVerified, 41);
    assert.equal(fullRes.manifest.roundTripVerification.controlPayloadDiffs, 0);
    assert.equal(fullRes.manifest.roundTripVerification.unexpectedControlVsEditedDiffs, 0);
    assert.equal(fullRes.manifest.roundTripVerification.unexpectedPayloadDiffs, 0);
    assert.equal(fullRes.manifest.roundTripVerification.matchedEdits, 44);

    // 2. Run per_file_direct (without control.archive) on the exact same 44 files to measure timing/cost delta
    const directRes = await executeAssemblyBuild({
      projectRoot: root,
      verifyMode: 'per_file_direct',
    });
    assert.equal(directRes.manifest.roundTripVerification.passed, true);
    assert.equal(directRes.manifest.roundTripVerification.totalFilesVerified, 44);
    assert.equal(directRes.manifest.roundTripVerification.unexpectedPayloadDiffs, 0);
    assert.equal(directRes.manifest.roundTripVerification.matchedEdits, 44);

    console.log(
      '4C.2 BENCHMARK (44 real files incl. 41 .bin):',
      JSON.stringify({
        modPackMs: fullRes.modPackMs,
        full_archive: {
          controlBuildMs: fullRes.roundTripDetails.controlBuildMs,
          controlArchiveBytes: fullRes.roundTripDetails.controlArchiveBytes,
          roundTripVerifyMs: fullRes.roundTripDetails.roundTripVerifyMs,
          timings: fullRes.roundTripDetails.timings,
        },
        per_file_direct: {
          controlBuildMs: directRes.roundTripDetails.controlBuildMs,
          roundTripVerifyMs: directRes.roundTripDetails.roundTripVerifyMs,
          timings: directRes.roundTripDetails.timings,
        },
      })
    );
  });
});

describe('4C.3 Atomic Publish Cleanup Regressions, Markdown Report, & CLI', () => {
  it('Minor #1 & #2 regressions: cleans pre-tx staging on failure and preserves committed archives on post-commit cleanup failure', () => {
    const root = makeTempDir('cp77-4c3-minor-');
    const stageDir = path.join(root, 'stage');
    const outDir = path.join(root, 'dist');
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const oldBase = path.join(outDir, 'CyberpunkID_Base.archive');
    const oldEp1 = path.join(outDir, 'CyberpunkID_EP1.archive');
    fs.writeFileSync(oldBase, 'OLD_BASE_V1', 'utf8');
    fs.writeFileSync(oldEp1, 'OLD_EP1_V1', 'utf8');

    const newBase = path.join(stageDir, 'CyberpunkID_Base.archive');
    const newEp1 = path.join(stageDir, 'CyberpunkID_EP1.archive');
    fs.writeFileSync(newBase, 'NEW_BASE_V2', 'utf8');
    fs.writeFileSync(newEp1, 'NEW_EP1_V2', 'utf8');

    const stagedArchives = [
      {
        archiveTarget: 'base',
        archiveFileName: 'CyberpunkID_Base.archive',
        builtArchivePath: newBase,
        sha256: sha256Upper('NEW_BASE_V2'),
        sizeBytes: Buffer.byteLength('NEW_BASE_V2'),
      },
      {
        archiveTarget: 'ep1',
        archiveFileName: 'CyberpunkID_EP1.archive',
        builtArchivePath: newEp1,
        sha256: sha256Upper('NEW_EP1_V2'),
        sizeBytes: Buffer.byteLength('NEW_EP1_V2'),
      },
    ];

    // Minor #1: crash during pre-tx staging -> zero .tmp or .publish-tx left, old archives intact
    assert.throws(
      () =>
        publishArchivesAtomically({
          stagedArchives,
          outDir,
          buildId: 'minor1_staging_crash',
          simulateCrashAt: 'during_staging',
        }),
      /SIMULATED_PUBLISH_CRASH:during_staging/
    );
    assert.equal(fs.readFileSync(oldBase, 'utf8'), 'OLD_BASE_V1');
    assert.equal(fs.readFileSync(oldEp1, 'utf8'), 'OLD_EP1_V1');
    assert.deepEqual(fs.readdirSync(outDir).sort(), [
      'CyberpunkID_Base.archive',
      'CyberpunkID_EP1.archive',
    ]);

    // Minor #2: crash after tx.state = 'committed' before cleanup -> NEW archives preserved, never rolled back
    assert.throws(
      () =>
        publishArchivesAtomically({
          stagedArchives,
          outDir,
          buildId: 'minor2_post_commit',
          simulateCrashAt: 'after_commit_before_cleanup',
        }),
      /SIMULATED_PUBLISH_CRASH:after_commit_before_cleanup/
    );
    assert.equal(fs.readFileSync(oldBase, 'utf8'), 'NEW_BASE_V2');
    assert.equal(fs.readFileSync(oldEp1, 'utf8'), 'NEW_EP1_V2');

    // Subsequent recovery finalizes cleanup of leftover .bak/.publish-tx WITHOUT altering committed archives
    const rec = recoverInterruptedPublishTransaction(outDir);
    assert.equal(rec.recoveredCount, 0);
    assert.equal(rec.finalizedCommittedCount, 1);
    assert.equal(fs.readFileSync(oldBase, 'utf8'), 'NEW_BASE_V2');
    assert.equal(fs.readFileSync(oldEp1, 'utf8'), 'NEW_EP1_V2');
    assert.deepEqual(fs.readdirSync(outDir).sort(), [
      'CyberpunkID_Base.archive',
      'CyberpunkID_EP1.archive',
    ]);
  });

  it('generates Markdown report with dry-run disclaimer, uniqueEntries vs fieldSlots, and DNT audit', async () => {
    const root = await buildIsolated4CFixture();
    const plan = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    const md = buildAssemblyMarkdownReport(plan.manifestPreview, { warnings: plan.warnings });

    assert.ok(md.includes('DRY-RUN PLAN ONLY — NO ARCHIVES BUILT OR PUBLISHED'));
    assert.ok(md.includes('Unique Entries vs Field Slots'));
    assert.ok(md.includes('DNT Hard Guard Audit'));
    assert.ok(md.includes('Not executed (dry-run plan only)'));
    assert.ok(md.includes(plan.manifestPreview.dntAudit.evaluatedEntryKeysDigestSha256));
  });

  it('CLI assemble-localization.mjs supports read-only --dry-run, default per_file_direct --build, and --combined --policy=human_approved_only --full-archive', async () => {
    const cliScript = path.join(REPO_ROOT, 'scripts', 'assemble-localization.mjs');
    assert.throws(() => parseAssembleCliArgs(['--unknown-flag']), /Unknown CLI argument/);

    const root = await buildIsolated4CFixture();
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const mockCli = path.join(root, 'mock-wkit.mjs');
    fs.writeFileSync(
      mockCli,
      `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
if (args[0] === 'convert' && args[1] === 'deserialize') {
  for (const f of walk(args[2])) if (f.endsWith('.json')) fs.writeFileSync(f.slice(0, -5), fs.readFileSync(f, 'utf8'));
} else if (args[0] === 'pack') {
  const src = args[1]; const outDir = args[args.indexOf('-o') + 1];
  fs.mkdirSync(outDir, { recursive: true });
  const files = {};
  for (const f of walk(src)) files[path.relative(src, f)] = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(path.join(outDir, path.basename(src) + '.archive'), JSON.stringify(files));
} else if (args[0] === 'unbundle') {
  const outDir = args[args.indexOf('-o') + 1];
  for (const [rel, content] of Object.entries(JSON.parse(fs.readFileSync(args[1], 'utf8')))) {
    const dst = path.join(outDir, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, content);
  }
} else if (args[0] === 'convert' && args[1] === 'serialize') {
  for (const f of walk(args[2])) fs.writeFileSync(f + '.json', fs.readFileSync(f, 'utf8'));
}`,
      'utf8'
    );
    const pathsCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'paths.json'), 'utf8'));
    pathsCfg.wolvenkitCli = mockCli;
    fs.writeFileSync(path.join(root, 'config', 'paths.json'), JSON.stringify(pathsCfg, null, 2), 'utf8');

    const baselineSha = sha256Upper([sha256Upper('BASE_TEXT'), sha256Upper('EP1_TEXT')].sort().join(':'));
    appendJsonlChecked(path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl'), {
      schemaVersion: '4b.1.0',
      patchId: 'pat_cli_1',
      entryKey: 'base::base\\sub\\q.json::101::1',
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      entryId: '101',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Wait here.'),
      newValue: 'Tunggu di sini.',
      status: 'human_approved',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    appendJsonlChecked(path.join(root, pipeCfg.workDirs.patchesDir, 'ep1__quest_main.jsonl'), {
      schemaVersion: '4b.1.0',
      patchId: 'pat_cli_2',
      entryKey: 'ep1::ep1\\sub\\ep1_q.json::200::0',
      archive: 'ep1',
      depotPath: 'ep1\\sub\\ep1_q.json',
      entryId: '200',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Welcome to Dogtown.'),
      newValue: 'Selamat datang di Dogtown.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });

    // 1. CLI --dry-run (JSON) -> strictly read-only
    const dryJsonOut = execFileSync(
      process.execPath,
      [cliScript, '--dry-run', '--project-root', root],
      { encoding: 'utf8' }
    );
    const dryParsed = JSON.parse(dryJsonOut);
    assert.equal(dryParsed.manifest.mode, 'dry_run');
    assert.equal(dryParsed.manifest.policy, 'qa_and_human');
    assert.equal(dryParsed.manifest.archiveMode, 'split');
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly')), false);
    assert.equal(fs.existsSync(path.join(root, 'dist')), false);

    // 2. CLI --dry-run --format=markdown -> strictly read-only
    const dryMdOut = execFileSync(
      process.execPath,
      [cliScript, '--dry-run', '--format=markdown', '--project-root', root],
      { encoding: 'utf8' }
    );
    assert.ok(dryMdOut.includes('DRY-RUN PLAN ONLY'));
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly')), false);

    // 3. CLI --build (default: qa_and_human, split, per_file_direct)
    const buildOut = JSON.parse(
      execFileSync(
        process.execPath,
        [cliScript, '--build', '--project-root', root],
        { encoding: 'utf8' }
      )
    );
    assert.equal(buildOut.manifest.mode, 'build');
    assert.equal(buildOut.manifest.policy, 'qa_and_human');
    assert.equal(buildOut.manifest.archiveMode, 'split');
    assert.equal(buildOut.manifest.roundTripVerification.mode, 'per_file_direct');
    assert.equal(buildOut.manifest.roundTripVerification.passed, true);
    assert.ok(fs.existsSync(path.join(root, 'dist', 'CyberpunkID_Base.archive')));
    assert.ok(fs.existsSync(path.join(root, 'dist', 'CyberpunkID_EP1.archive')));
    assert.ok(fs.existsSync(path.join(root, 'work', 'reports', 'assembly', 'assembly-manifest.json')));
    assert.ok(fs.existsSync(path.join(root, 'work', 'reports', 'assembly', 'assembly-report.md')));
    assert.equal(fs.existsSync(path.join(root, 'work', 'assembly', 'assembly.lock')), false);

    // 4. CLI --build --combined --policy=human_approved_only --full-archive
    const combOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          cliScript,
          '--build',
          '--combined',
          '--policy=human_approved_only',
          '--full-archive',
          '--project-root',
          root,
        ],
        { encoding: 'utf8' }
      )
    );
    assert.equal(combOut.manifest.policy, 'human_approved_only');
    assert.equal(combOut.manifest.archiveMode, 'combined');
    assert.equal(combOut.manifest.roundTripVerification.mode, 'full_archive');
    assert.equal(combOut.manifest.counts.fieldSlots.resolvedEdits, 1); // only human_approved entry 101
    assert.ok(fs.existsSync(path.join(root, 'dist', 'CyberpunkID_Localization.archive')));
  });

  it('T10: Debug DNT suppresses chicken_test & [db_db] patches in Assembly 4C while preserving normal edits & explicit exceptions', async () => {
    const root = await buildIsolated4CFixture({ includeEp1: false });
    const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
    const baselineSha = sha256Upper([sha256Upper('BASE_TEXT')].sort().join(':'));

    // Seed chicken_test file in inventory + context bundle
    const chickenDepot = 'base\\localization\\en-us\\subtitles\\quest\\q000\\q000_00_chicken_test.json';
    const invBase = path.join(root, 'work', 'inventory', 'json', 'base');
    fs.writeFileSync(
      path.join(invBase, 'sub', 'q000_00_chicken_test.json.json'),
      JSON.stringify(
        {
          Data: {
            RootChunk: {
              root: {
                Data: {
                  $type: 'localizationPersistenceSubtitleEntries',
                  entries: [
                    { $type: 'localizationPersistenceSubtitleEntry', stringId: '9001', femaleVariant: 'Start', maleVariant: '' },
                  ],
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
    const invExtPath = path.join(root, 'work', 'reports', 'inventory-extraction.json');
    const invExt = JSON.parse(fs.readFileSync(invExtPath, 'utf8'));
    invExt.archives.base.pairedEntries.push({
      archiveEntry: chickenDepot,
      isNumericHash: false,
      rawRelativePath: chickenDepot,
      jsonRelativePath: 'sub\\q000_00_chicken_test.json.json',
    });
    fs.writeFileSync(invExtPath, JSON.stringify(invExt, null, 2), 'utf8');

    // Add [db_db] slot + normal slot to existing base\sub\q.json
    const q001Depot = 'base\\sub\\q.json';
    const q001Path = path.join(invBase, 'sub', 'q.json.json');
    const q001Doc = JSON.parse(fs.readFileSync(q001Path, 'utf8'));
    const dbIdx = q001Doc.Data.RootChunk.root.Data.entries.length;
    q001Doc.Data.RootChunk.root.Data.entries.push({
      $type: 'localizationPersistenceSubtitleEntry',
      stringId: '9002',
      femaleVariant: '[db_db]HOLOCALL',
      maleVariant: '',
    });
    fs.writeFileSync(q001Path, JSON.stringify(q001Doc, null, 2), 'utf8');

    const bundleLines = fs.readFileSync(path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'), 'utf8').trim().split('\n');
    const sampleBundle = JSON.parse(bundleLines[0]);
    const chickenEntryKey = `base::${chickenDepot}::9001::0`;
    const dbEntryKey = `base::${q001Depot}::9002::${dbIdx}`;

    const mkSub = (ek, dp, eid, sp, voCtx = null) => ({
      ...sampleBundle,
      entryKey: ek,
      depotPath: dp,
      entryId: eid,
      contextConfidence: 'direct_verified_scene',
      sceneContext: {
        selectedScenePath: sp,
        selectedSceneFamily: sp,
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
            scenePath: sp,
            sceneFamily: sp,
            familyNormalized: true,
            versionTier: 'canonical',
            versionRank: 3000000,
            selected: true,
          },
        ],
      },
      voiceoverContext: voCtx,
      lengthContext: null,
    });
    fs.appendFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
      `${JSON.stringify(mkSub(chickenEntryKey, chickenDepot, '9001', 'base\\quest\\main_quests\\prologue\\q000\\temp\\q000_00_chicken_test.scene'))}\n` +
        `${JSON.stringify(mkSub(dbEntryKey, q001Depot, '9002', 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene'))}\n`,
      'utf8'
    );

    const patchPath = path.join(root, pipeCfg.workDirs.patchesDir, 'base__quest_main.jsonl');
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_chicken_smoke',
      entryKey: chickenEntryKey,
      archive: 'base',
      depotPath: chickenDepot,
      entryId: '9001',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('Start'),
      newValue: 'Mulai',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_db_prefix',
      entryKey: dbEntryKey,
      archive: 'base',
      depotPath: q001Depot,
      entryId: '9002',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('[db_db]HOLOCALL'),
      newValue: '[db_db]PANGGILAN',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });
    const normalText = q001Doc.Data.RootChunk.root.Data.entries[0].femaleVariant;
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_normal_line',
      entryKey: `base::${q001Depot}::100::0`,
      archive: 'base',
      depotPath: q001Depot,
      entryId: '100',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper(normalText),
      newValue: `${normalText} (ID)`,
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:00:00Z',
    });

    const plan = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(plan.manifestPreview.counts.fieldSlots.resolvedEdits, 1); // only pat_normal_line
    assert.equal(plan.resolvedEdits[0].provenanceId, 'pat_normal_line');
    assert.equal(plan.manifestPreview.counts.dntDecisions.suppressedPatches, 2);
    const chickenBlocked = plan.manifestPreview.dntAudit.blockedCandidates.find((c) => c.entryKey === chickenEntryKey);
    const dbBlocked = plan.manifestPreview.dntAudit.blockedCandidates.find((c) => c.entryKey === dbEntryKey);
    assert.equal(chickenBlocked?.reason, 'CHICKEN_TEST_FILE_DNT');
    assert.deepEqual(chickenBlocked?.suppressedPatchIds, ['pat_chicken_smoke']);
    assert.equal(dbBlocked?.reason, 'DEBUG_PREFIX_ENTRY_DNT');
    assert.deepEqual(dbBlocked?.suppressedPatchIds, ['pat_db_prefix']);

    // Explicit human exception overrides CHICKEN_TEST_FILE_DNT and DEBUG_PREFIX_ENTRY_DNT when approved
    pipeCfg.assembly.dntExplicitExceptions = [
      { entryKey: chickenEntryKey, approvedBy: 'qa_lead', reason: 'Approved smoke exception' },
      { entryKey: dbEntryKey, approvedBy: 'qa_lead', reason: 'Approved debug exception' },
    ];
    fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');
    const planExc = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    assert.equal(planExc.manifestPreview.counts.fieldSlots.resolvedEdits, 3);
    assert.equal(planExc.manifestPreview.counts.dntDecisions.explicitExceptionsUsedEntries, 2);

    // Clear exceptions and verify Rank 0 suppresses human_override + decisions.jsonl + TM fallback,
    // while asymmetric dual-variant keeps valid sibling edit and mq062_15/K4 pass when human_approved
    pipeCfg.assembly.dntExplicitExceptions = [];
    fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

    const tmPath = path.join(root, pipeCfg.workDirs.tmDir, 'tm-ledger.jsonl');
    const tmSchema = readSchema('tm-record.schema.json');
    const tmStore = loadTmStore({
      ledgerPath: tmPath,
      quarantineDir: path.join(root, pipeCfg.workDirs.quarantineDir),
      tmSchema,
    });
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: chickenEntryKey,
        field: 'femaleVariant',
        sourceText: 'Start',
        targetText: 'Mulai Override',
        category: 'quest_main',
        origin: 'human_override',
        humanApproved: true,
        reusePolicy: 'safe_exact_auto_reuse',
        sourceBaselineSha256: baselineSha,
      },
    });
    recordTmEntry({
      store: tmStore,
      tmSchema,
      entry: {
        entryKey: dbEntryKey,
        field: 'femaleVariant',
        sourceText: '[db_db]HOLOCALL',
        targetText: '[db_db]TM Fallback',
        category: 'quest_main',
        origin: 'ai_qa_passed',
        humanApproved: false,
        reusePolicy: 'safe_exact_auto_reuse',
        speakerActorName: 'player',
        addresseeActorName: null,
        sceneFamily: 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene',
        playerGenderTarget: 'both',
        sourceBaselineSha256: baselineSha,
      },
    });
    const decisionsPath = path.join(root, pipeCfg.workDirs.reviewsDir, 'decisions.jsonl');
    appendJsonlChecked(decisionsPath, {
      schemaVersion: '4b.1.0',
      reviewId: 'rev_chicken_ho',
      entryKey: chickenEntryKey,
      field: 'femaleVariant',
      action: 'edited',
      finalText: 'Mulai Override',
      reviewer: 'qa_lead',
      reason: 'Override test',
      decidedAt: '2026-11-26T10:05:00Z',
    });

    // Add asymmetric dual-variant entry + mq062_15 + K4 to fixture
    const asymIdx = q001Doc.Data.RootChunk.root.Data.entries.length;
    q001Doc.Data.RootChunk.root.Data.entries.push({
      $type: 'localizationPersistenceSubtitleEntry',
      stringId: '9003',
      femaleVariant: '[db_db]TEMP',
      maleVariant: 'Hello V.',
    });
    fs.writeFileSync(q001Path, JSON.stringify(q001Doc, null, 2), 'utf8');

    const asymEk = `base::${q001Depot}::9003::${asymIdx}`;
    fs.appendFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
      `${JSON.stringify(mkSub(asymEk, q001Depot, '9003', 'base\\quest\\main_quests\\prologue\\q001\\scenes\\q001_01.scene'))}\n`,
      'utf8'
    );
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_asym_fv_dnt',
      entryKey: asymEk,
      archive: 'base',
      depotPath: q001Depot,
      entryId: '9003',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('[db_db]TEMP'),
      newValue: '[db_db]SEMENTARA',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:06:00Z',
    });
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_asym_mv_ok',
      entryKey: asymEk,
      archive: 'base',
      depotPath: q001Depot,
      entryId: '9003',
      secondaryKey: null,
      field: 'maleVariant',
      expectedOldSha256: sha256Upper('Hello V.'),
      newValue: 'Halo V.',
      status: 'qa_passed',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:06:00Z',
    });

    // mq062_15 (WEM) + K4 (mq000_02_decorations.json): needs_human_review excluded, human_approved included
    const mq062Depot = 'base\\localization\\en-us\\subtitles\\quest\\mq062\\mq062_15_escape_exit_cellblock.json';
    const k4Depot = 'base\\localization\\en-us\\subtitles\\quest\\mq000\\mq000_02_decorations.json';
    for (const [dp, rel, sid, text] of [
      [mq062Depot, 'sub\\mq062_15_escape_exit_cellblock.json.json', '9004', '[pl_pl][db_db][PL][db_db]Who there?'],
      [k4Depot, 'sub\\mq000_02_decorations.json.json', '9005', '[db_db]No Life 3'],
    ]) {
      const abs = path.join(invBase, rel);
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
                    entries: [{ $type: 'localizationPersistenceSubtitleEntry', stringId: sid, femaleVariant: text, maleVariant: '' }],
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
        archiveEntry: dp,
        isNumericHash: false,
        rawRelativePath: dp,
        jsonRelativePath: rel,
      });
    }
    fs.writeFileSync(invExtPath, JSON.stringify(invExt, null, 2), 'utf8');

    const mq062Ek = `base::${mq062Depot}::9004::0`;
    const k4Ek = `base::${k4Depot}::9005::0`;
    fs.appendFileSync(
      path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
      `${JSON.stringify(
        mkSub(mq062Ek, mq062Depot, '9004', 'base\\quest\\minor_quests\\mq062\\scenes\\mq062_15.scene', {
          stringId: '9004',
          channels: ['standard'],
          hasGenderedVo: false,
          genderedVoConflict: false,
          chunkRecords: [{ archiveKey: 'base_voice', channel: 'standard', femaleResPath: 'base\\vo\\mq062_9004.wem', maleResPath: '' }],
        })
      )}\n` +
        `${JSON.stringify(mkSub(k4Ek, k4Depot, '9005', 'base\\quest\\minor_quests\\mq000\\scenes\\mq000_02_decorations.scene'))}\n`,
      'utf8'
    );
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_mq062_needs_review',
      entryKey: mq062Ek,
      archive: 'base',
      depotPath: mq062Depot,
      entryId: '9004',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('[pl_pl][db_db][PL][db_db]Who there?'),
      newValue: '[pl_pl][db_db][PL][db_db]Siapa di sana?',
      status: 'needs_human_review',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:07:00Z',
    });
    appendJsonlChecked(patchPath, {
      schemaVersion: '4b.1.0',
      patchId: 'pat_k4_human_approved',
      entryKey: k4Ek,
      archive: 'base',
      depotPath: k4Depot,
      entryId: '9005',
      secondaryKey: null,
      field: 'femaleVariant',
      expectedOldSha256: sha256Upper('[db_db]No Life 3'),
      newValue: '[db_db]No Life 3 (Disetujui)',
      status: 'human_approved',
      contextConfidence: 'direct_verified_scene',
      sourceBaselineSha256: baselineSha,
      updatedAt: '2026-11-26T10:07:00Z',
    });

    const plan2 = await resolveAssemblyPlan({ projectRoot: root, dryRun: true });
    // Resolved edits: pat_normal_line + pat_asym_mv_ok + pat_k4_human_approved = 3
    assert.equal(plan2.manifestPreview.counts.fieldSlots.resolvedEdits, 3);
    assert.deepEqual(
      plan2.resolvedEdits.map((e) => e.provenanceId).sort(),
      ['pat_asym_mv_ok', 'pat_k4_human_approved', 'pat_normal_line']
    );
    assert.ok(plan2.manifestPreview.counts.dntDecisions.suppressedHumanOverrides >= 1);
    assert.equal(plan2.manifestPreview.counts.dntDecisions.suppressedPatches, 3); // pat_chicken_smoke + pat_db_prefix + pat_asym_fv_dnt
    assert.equal(plan2.manifestPreview.counts.dntDecisions.suppressedTm, 1); // dbEntryKey TM fallback
    // H1: No double-subtraction in uniqueEntries.unchangedOrExcluded
    const ue = plan2.manifestPreview.counts.uniqueEntries;
    const fsCounts = plan2.manifestPreview.counts.fieldSlots;
    assert.equal(
      fsCounts.resolvedEdits + fsCounts.dntNoOp + fsCounts.humanKeepEnglish + fsCounts.unchangedOrExcluded,
      fsCounts.totalNonEmpty
    );
    // asymEk has 1 edited slot + 1 dntNoOp slot; totalActive - (edited ∪ dntNoOp) == 6 (credits999 + normal100 + chicken + db + asym + k4)
    assert.equal(ue.withEdits, 3);
    assert.equal(ue.totalActive - ue.unchangedOrExcluded, 6);
  });
});
