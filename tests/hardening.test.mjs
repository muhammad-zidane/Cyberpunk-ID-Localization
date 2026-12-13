import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  analyzeBracketStructure,
  validateManifestReferences,
  validateStageCues,
  validateFormattingTokens,
} from '../scripts/lib/validation-rules.mjs';
import {
  hashFileSha256,
  checkSourceBaselineOnly,
  checkBaselineFreshness,
} from '../scripts/lib/baseline-freshness.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';
import { validatePoc } from '../scripts/validate.mjs';
import { applyApprovedEdits, runPackPrechecks } from '../scripts/pack-poc.mjs';
import { runTranslationPipeline } from '../scripts/lib/translation-orchestrator.mjs';
import { captureContextBaseline } from '../scripts/lib/context-baseline.mjs';
import {
  CorruptedJsonlMidFileError,
  appendJsonlChecked,
  recoverJsonlLog,
} from '../scripts/lib/translation-storage.mjs';
import { resolveAssemblyPlan } from '../scripts/lib/assembly-resolver.mjs';
import { isAsciiTerminalAnimationDnt } from '../scripts/lib/qa-engine.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'cp77-hardening-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildSyntheticFixture({ mutateEdited, manifestOverride, legacyExtraction = false } = {}) {
  const root = makeTempDir();
  const gameRoot = path.join(root, 'game');
  const baseArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ep1Arch = path.join(gameRoot, 'archive', 'pc', 'ep1', 'lang_en_text.archive');

  fs.mkdirSync(path.dirname(baseArch), { recursive: true });
  fs.mkdirSync(path.dirname(ep1Arch), { recursive: true });
  fs.writeFileSync(baseArch, 'DUMMY_BASE_ARCHIVE_V1', 'utf8');
  fs.writeFileSync(ep1Arch, 'DUMMY_EP1_ARCHIVE_V1', 'utf8');

  const cfg = {
    gameRoot,
    sourceArchives: { base: baseArch, ep1: ep1Arch },
    modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
    wolvenkitCli: path.join(root, 'missing-tool', 'WolvenKit.CLI.exe'),
    pocChanges: 'config/poc-changes.json',
    distDir: 'dist',
    pocArchiveName: 'Synthetic_PoC.archive',
    workDirs: {
      rawSample: 'work/sample/raw',
      origJson: 'work/sample/orig-json',
      editedJson: 'work/sample/edited-json',
      pocStaging: 'work/poc/staging/Synthetic_PoC',
      controlStaging: 'work/roundtrip/staging/control',
      reports: 'work/reports',
    },
    sampleFiles: [
      {
        id: 'base_onscreens',
        archive: 'base',
        relativePath: 'base\\localization\\en-us\\onscreens\\onscreens.json',
        kind: 'onscreen',
      },
      {
        id: 'base_subtitle',
        archive: 'base',
        relativePath: 'base\\localization\\en-us\\subtitles\\quest\\q203\\q203_01_wakeup.json',
        kind: 'subtitle',
      },
    ],
  };

  const origOnscreenDoc = {
    Header: { WolvenKitVersion: '9.1.1' },
    Data: {
      RootChunk: {
        root: {
          Data: {
            $type: 'localizationPersistenceOnScreenEntries',
            entries: [
              {
                $type: 'localizationPersistenceOnScreenEntry',
                primaryKey: '100',
                secondaryKey: 'UI-Test-Continue',
                femaleVariant: 'Continue',
                maleVariant: '',
              },
              {
                $type: 'localizationPersistenceOnScreenEntry',
                primaryKey: '101',
                secondaryKey: 'UI-Test-Rich',
                femaleVariant: '<Rich color="TooltipText.blue">Hold {int_0}s</>',
                maleVariant: '',
              },
            ],
          },
        },
      },
    },
  };

  const origSubDoc = {
    Header: { WolvenKitVersion: '9.1.1' },
    Data: {
      RootChunk: {
        root: {
          Data: {
            $type: 'localizationPersistenceSubtitleEntries',
            entries: [
              {
                $type: 'localizationPersistenceSubtitleEntry',
                stringId: '9001',
                femaleVariant: '[Stand]',
                maleVariant: '',
              },
            ],
          },
        },
      },
    },
  };

  const origDir = path.join(root, cfg.workDirs.origJson);
  const editedDir = path.join(root, cfg.workDirs.editedJson);
  const reportsDir = path.join(root, cfg.workDirs.reports);
  fs.mkdirSync(reportsDir, { recursive: true });

  const onRel = cfg.sampleFiles[0].relativePath + '.json';
  const subRel = cfg.sampleFiles[1].relativePath + '.json';

  for (const dir of [origDir, editedDir]) {
    fs.mkdirSync(path.dirname(path.join(dir, onRel)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(dir, subRel)), { recursive: true });
  }

  fs.writeFileSync(path.join(origDir, onRel), JSON.stringify(origOnscreenDoc, null, 2), 'utf8');
  fs.writeFileSync(path.join(origDir, subRel), JSON.stringify(origSubDoc, null, 2), 'utf8');

  const editOnscreenDoc = structuredClone(origOnscreenDoc);
  editOnscreenDoc.Data.RootChunk.root.Data.entries[0].femaleVariant = 'Lanjutkan';
  const editSubDoc = structuredClone(origSubDoc);
  editSubDoc.Data.RootChunk.root.Data.entries[0].femaleVariant = '[Berdiri]';

  if (mutateEdited) {
    mutateEdited({ editOnscreenDoc, editSubDoc, origOnscreenDoc, origSubDoc });
  }

  fs.writeFileSync(path.join(editedDir, onRel), JSON.stringify(editOnscreenDoc, null, 2), 'utf8');
  fs.writeFileSync(path.join(editedDir, subRel), JSON.stringify(editSubDoc, null, 2), 'utf8');

  const manifest = manifestOverride ?? {
    changes: [
      {
        id: '1',
        sampleId: 'base_onscreens',
        relativePath: 'base\\localization\\en-us\\onscreens\\onscreens.json',
        index: 0,
        primaryKey: '100',
        secondaryKey: 'UI-Test-Continue',
        field: 'femaleVariant',
        expectedOld: 'Continue',
        newValue: 'Lanjutkan',
      },
      {
        id: '2',
        sampleId: 'base_subtitle',
        relativePath: 'base\\localization\\en-us\\subtitles\\quest\\q203\\q203_01_wakeup.json',
        index: 0,
        stringId: '9001',
        field: 'femaleVariant',
        expectedOld: '[Stand]',
        newValue: '[Berdiri]',
      },
    ],
  };

  return { root, cfg, manifest, origDir, editedDir, reportsDir, baseArch, ep1Arch, onRel, subRel, legacyExtraction };
}

async function seedFreshBaselineAndExtraction(fx) {
  const { baseline } = await captureSourceBaseline(fx.cfg, fx.root);
  const onSha = await hashFileSha256(path.join(fx.origDir, fx.onRel));
  const subSha = await hashFileSha256(path.join(fx.origDir, fx.subRel));

  const extractionReport = fx.legacyExtraction
    ? {
        extractedAt: new Date().toISOString(),
        extractedFileCount: 2,
        files: [
          { id: 'base_onscreens', relativePath: fx.cfg.sampleFiles[0].relativePath },
          { id: 'base_subtitle', relativePath: fx.cfg.sampleFiles[1].relativePath },
        ],
      }
    : {
        extractedAt: new Date(Date.now() + 10).toISOString(),
        baselineCapturedAt: baseline.capturedAt,
        extractedFileCount: 2,
        sourceArchives: {
          base: {
            path: baseline.archives.base.path,
            sizeBytes: baseline.archives.base.sizeBytes,
            sha256: baseline.archives.base.sha256,
          },
          ep1: {
            path: baseline.archives.ep1.path,
            sizeBytes: baseline.archives.ep1.sizeBytes,
            sha256: baseline.archives.ep1.sha256,
          },
        },
        files: [
          {
            id: 'base_onscreens',
            relativePath: fx.cfg.sampleFiles[0].relativePath,
            origJsonSha256: onSha,
          },
          {
            id: 'base_subtitle',
            relativePath: fx.cfg.sampleFiles[1].relativePath,
            origJsonSha256: subSha,
          },
        ],
      };

  fs.writeFileSync(
    path.join(fx.reportsDir, 'sample-extraction.json'),
    JSON.stringify(extractionReport, null, 2) + '\n',
    'utf8'
  );
  return baseline;
}

describe('1. Sample ID & Manifest Reference Validation', () => {
  it('rejects unknown/typo sampleId before packing', async () => {
    const fx = buildSyntheticFixture({
      manifestOverride: {
        changes: [
          {
            id: '1',
            sampleId: 'base_onscreen', // typo
            relativePath: 'base\\localization\\en-us\\onscreens\\onscreens.json',
            index: 0,
            primaryKey: '100',
            field: 'femaleVariant',
            expectedOld: 'Continue',
            newValue: 'Lanjutkan',
          },
        ],
      },
    });
    await seedFreshBaselineAndExtraction(fx);

    const refRes = validateManifestReferences(fx.cfg, fx.manifest);
    assert.equal(refRes.passed, false);
    assert.match(refRes.errors[0], /unknown sampleId "base_onscreen"/);

    const valReport = await validatePoc({
      cfg: fx.cfg,
      manifest: fx.manifest,
      projectRoot: fx.root,
      writeReport: false,
    });
    assert.equal(valReport.passed, false);
    assert.ok(valReport.errors.some((e) => e.includes('base_onscreen')));

    // Pre-pack gate must abort BEFORE checking/invoking WolvenKit.CLI
    await assert.rejects(
      () => runPackPrechecks(fx.cfg, fx.manifest, fx.root, true),
      /unknown sampleId "base_onscreen"/
    );
    assert.throws(() => applyApprovedEdits(fx.cfg, fx.manifest, fx.root), /unknown sampleId/);
  });

  it('rejects empty sampleId, duplicate sample.id, duplicate change.id, duplicate targets, and mismatched relativePath', () => {
    const baseCfg = {
      sampleFiles: [
        { id: 'base_onscreens', relativePath: 'base\\a.json' },
        { id: 'base_subtitle', relativePath: 'base\\b.json' },
      ],
    };

    const emptySampleId = validateManifestReferences(baseCfg, {
      changes: [{ id: '1', sampleId: '', relativePath: 'base\\a.json', index: 0, field: 'femaleVariant' }],
    });
    assert.equal(emptySampleId.passed, false);

    const dupSampleCfg = validateManifestReferences(
      {
        sampleFiles: [
          { id: 'dup', relativePath: 'base\\a.json' },
          { id: 'dup', relativePath: 'base\\b.json' },
        ],
      },
      { changes: [] }
    );
    assert.equal(dupSampleCfg.passed, false);
    assert.match(dupSampleCfg.errors[0], /Duplicate sample id/);

    const dupChangeId = validateManifestReferences(baseCfg, {
      changes: [
        { id: '1', sampleId: 'base_onscreens', relativePath: 'base\\a.json', index: 0, field: 'femaleVariant' },
        { id: '1', sampleId: 'base_subtitle', relativePath: 'base\\b.json', index: 0, field: 'femaleVariant' },
      ],
    });
    assert.equal(dupChangeId.passed, false);
    assert.match(dupChangeId.errors.join(' '), /Duplicate manifest change id/);

    const dupTarget = validateManifestReferences(baseCfg, {
      changes: [
        { id: '1', sampleId: 'base_onscreens', relativePath: 'base\\a.json', index: 0, field: 'femaleVariant' },
        { id: '2', sampleId: 'base_onscreens', relativePath: 'base\\a.json', index: 0, field: 'femaleVariant' },
      ],
    });
    assert.equal(dupTarget.passed, false);
    assert.match(dupTarget.errors.join(' '), /duplicate target/);

    const badRel = validateManifestReferences(baseCfg, {
      changes: [
        { id: '1', sampleId: 'base_onscreens', relativePath: 'base\\wrong.json', index: 0, field: 'femaleVariant' },
      ],
    });
    assert.equal(badRel.passed, false);
    assert.match(badRel.errors.join(' '), /does not match sample/);
  });
});

describe('2. Stage Cue Pairing (Entry-Level & Context-Aware)', () => {
  it('rejects missing, extra, unbalanced, empty, nested, collapsed, and inconsistently repeated cues', () => {
    const badCases = [
      ['missing cue', '[Stand]', 'Berdiri'],
      ['extra cue', '[Stand]', '[Berdiri] [Duduk]'],
      ['unclosed open bracket', '[Stand]', '[Berdiri'],
      ['unclosed trailing bracket', '[Stand]', '[Berdiri] ['],
      ['stray close bracket', '[Stand]', 'Berdiri]'],
      ['inverted close-then-pair', '[Stand]', '][Berdiri]'],
      ['empty cue', '[Stand]', '[]'],
      ['whitespace cue', '[Stand]', '[   ]'],
      ['newly nested cue', '[Stand]', '[[Berdiri]]'],
      ['stray bracket in plain text', 'Continue', 'Lanjutkan ['],
      ['distinct prefix cues collapsed to duplicate', '[Stand] [Look]', '[Berdiri] [Berdiri]'],
      ['distinct inline cues collapsed to duplicate', 'Say [Stand] [Look]', 'Bilang [Berdiri] [Berdiri]'],
      [
        'repeated cue in same line-prefix context translated inconsistently',
        '[UNKNOWN]: Hi\n[UNKNOWN]: Bye',
        '[TIDAK DIKENAL]: Hai\n[ANONIM]: Sampai jumpa',
      ],
      [
        'repeated cue in same inline context translated inconsistently',
        'A [NOTE] and B [NOTE]',
        'A [CATATAN] dan B [NOTA]',
      ],
    ];

    for (const [label, orig, next] of badCases) {
      const res = validateStageCues(orig, next);
      assert.equal(res.passed, false, `Expected failure for: ${label}`);
      assert.ok(res.errors.length > 0, `Expected error message for: ${label}`);
    }
  });

  it('passes valid translations, consistent repeated cues, cross-context variations, and preserved vanilla quirks', () => {
    const goodCases = [
      ['simple cue', '[Stand]', '[Berdiri]'],
      ['prefix cue + dialogue', '[Touch Songbird] Hi', '[Sentuh Songbird] Halo'],
      [
        'consistent repeated line-prefix cue',
        '[UNKNOWN]: Hi\n[UNKNOWN]: Bye',
        '[TIDAK DIKENAL]: Hai\n[TIDAK DIKENAL]: Sampai jumpa',
      ],
      [
        'context-aware: same source text in line-prefix vs inline allowed to vary',
        '[NOTE]: Check [NOTE]',
        '[CATATAN]: Periksa [catatan kaki]',
      ],
      ['vanilla unbalanced literal bracket preserved', '[', '['],
    ];

    for (const [label, orig, next] of goodCases) {
      const res = validateStageCues(orig, next);
      assert.equal(res.passed, true, `Expected pass for ${label}, got: ${res.errors.join('; ')}`);
    }

    // Entry-level isolation: two separate entries with [Stand] can translate differently without global conflict
    const e1 = validateStageCues('[Stand]', '[Berdiri]');
    const e2 = validateStageCues('[Stand]', '[Bangkit]');
    assert.equal(e1.passed, true);
    assert.equal(e2.passed, true);

    const parsed = analyzeBracketStructure('[A]: hello [B]');
    assert.equal(parsed.spans[0].context, 'line-prefix');
    assert.equal(parsed.spans[1].context, 'inline');
  });
});

describe('3. Baseline Freshness & Non-Circular Bootstrap', () => {
  it('supports fresh bootstrap flow without circular dependency (hash:capture -> extract)', async () => {
    const fx = buildSyntheticFixture();

    // Step 1: Fresh workspace has no baseline -> missing
    const beforeCapture = await checkSourceBaselineOnly({
      cfg: fx.cfg,
      reportsDir: fx.reportsDir,
      checkLiveSources: true,
    });
    assert.equal(beforeCapture.passed, false);
    assert.equal(beforeCapture.status, 'missing');

    // Step 2: captureSourceBaseline succeeds with NO sample-extraction.json present
    await captureSourceBaseline(fx.cfg, fx.root);

    // Step 3: checkSourceBaselineOnly passes BEFORE extraction exists (no circular dependency)
    const afterCapture = await checkSourceBaselineOnly({
      cfg: fx.cfg,
      reportsDir: fx.reportsDir,
      checkLiveSources: true,
    });
    assert.equal(afterCapture.passed, true);
    assert.equal(afterCapture.status, 'fresh');

    // Step 4: Full freshness fails with 'missing' until extraction runs, then becomes 'fresh'
    const beforeExtractFull = await checkBaselineFreshness({
      cfg: fx.cfg,
      reportsDir: fx.reportsDir,
      origJsonDir: fx.origDir,
      checkLiveSources: true,
    });
    assert.equal(beforeExtractFull.passed, false);
    assert.equal(beforeExtractFull.status, 'missing');

    await seedFreshBaselineAndExtraction(fx);
    const afterExtractFull = await checkBaselineFreshness({
      cfg: fx.cfg,
      reportsDir: fx.reportsDir,
      origJsonDir: fx.origDir,
      checkLiveSources: true,
    });
    assert.equal(afterExtractFull.passed, true);
    assert.equal(afterExtractFull.status, 'fresh');
  });

  it('distinguishes stale when source archive, baseline, or orig-json changes', async () => {
    // Case A: Live source archive modified after baseline capture (1 byte / content change)
    const fx1 = buildSyntheticFixture();
    await seedFreshBaselineAndExtraction(fx1);
    fs.writeFileSync(fx1.baseArch, 'DUMMY_BASE_ARCHIVE_V2', 'utf8');
    const resLiveChanged = await checkBaselineFreshness({
      cfg: fx1.cfg,
      reportsDir: fx1.reportsDir,
      origJsonDir: fx1.origDir,
      checkLiveSources: true,
    });
    assert.equal(resLiveChanged.passed, false);
    assert.equal(resLiveChanged.status, 'stale');
    assert.ok(resLiveChanged.issues.some((i) => i.code === 'LIVE_SOURCE_CHANGED'));

    // Case B: Baseline re-captured on new archive, but extraction report is still from old archive
    await captureSourceBaseline(fx1.cfg, fx1.root);
    const resExtMismatch = await checkBaselineFreshness({
      cfg: fx1.cfg,
      reportsDir: fx1.reportsDir,
      origJsonDir: fx1.origDir,
      checkLiveSources: true,
    });
    assert.equal(resExtMismatch.passed, false);
    assert.equal(resExtMismatch.status, 'stale');
    assert.ok(resExtMismatch.issues.some((i) => i.code === 'EXTRACTION_BASELINE_MISMATCH'));

    // Case C: orig-json modified after extraction
    const fx2 = buildSyntheticFixture();
    await seedFreshBaselineAndExtraction(fx2);
    fs.appendFileSync(path.join(fx2.origDir, fx2.subRel), ' ', 'utf8');
    const resOrigTampered = await checkBaselineFreshness({
      cfg: fx2.cfg,
      reportsDir: fx2.reportsDir,
      origJsonDir: fx2.origDir,
      checkLiveSources: true,
    });
    assert.equal(resOrigTampered.passed, false);
    assert.equal(resOrigTampered.status, 'stale');
    assert.ok(resOrigTampered.issues.some((i) => i.code === 'ORIG_JSON_MODIFIED'));

    // Case D: Legacy extraction report lacking freshness hashes
    const fx3 = buildSyntheticFixture({ legacyExtraction: true });
    await seedFreshBaselineAndExtraction(fx3);
    const resLegacy = await checkBaselineFreshness({
      cfg: fx3.cfg,
      reportsDir: fx3.reportsDir,
      origJsonDir: fx3.origDir,
      checkLiveSources: true,
    });
    assert.equal(resLegacy.passed, false);
    assert.equal(resLegacy.status, 'stale');
    assert.ok(resLegacy.issues.some((i) => i.code === 'LEGACY_EXTRACTION_REPORT'));
  });

  it('distinguishes missing and unverifiable when artifacts or live archives cannot be accessed', async () => {
    const fxMissing = buildSyntheticFixture();
    await seedFreshBaselineAndExtraction(fxMissing);
    fs.rmSync(path.join(fxMissing.origDir, fxMissing.subRel));
    const resMissingOrig = await checkBaselineFreshness({
      cfg: fxMissing.cfg,
      reportsDir: fxMissing.reportsDir,
      origJsonDir: fxMissing.origDir,
      checkLiveSources: true,
    });
    assert.equal(resMissingOrig.passed, false);
    assert.equal(resMissingOrig.status, 'missing');

    // Unverifiable: live archive deleted/inaccessible
    const fxInaccessible = buildSyntheticFixture();
    await seedFreshBaselineAndExtraction(fxInaccessible);
    fs.rmSync(fxInaccessible.baseArch);
    const resInaccessible = await checkBaselineFreshness({
      cfg: fxInaccessible.cfg,
      reportsDir: fxInaccessible.reportsDir,
      origJsonDir: fxInaccessible.origDir,
      checkLiveSources: true,
    });
    assert.equal(resInaccessible.passed, false);
    assert.equal(resInaccessible.status, 'unverifiable');
    assert.ok(resInaccessible.issues.some((i) => i.code === 'LIVE_ARCHIVE_INACCESSIBLE'));

    // Unverifiable: gameRoot unconfigured while live check required
    const fxNoRoot = buildSyntheticFixture();
    await seedFreshBaselineAndExtraction(fxNoRoot);
    fxNoRoot.cfg.gameRoot = null;
    const resNoRoot = await checkBaselineFreshness({
      cfg: fxNoRoot.cfg,
      reportsDir: fxNoRoot.reportsDir,
      origJsonDir: fxNoRoot.origDir,
      checkLiveSources: true,
    });
    assert.equal(resNoRoot.passed, false);
    assert.equal(resNoRoot.status, 'unverifiable');
    assert.ok(resNoRoot.issues.some((i) => i.code === 'GAME_ROOT_UNCONFIGURED'));
  });
});

describe('4. Formatting Tokens & Integrity Negative Controls', () => {
  it('rejects broken <Rich> tags and {placeholder} tokens', () => {
    const richBroken = validateFormattingTokens(
      '<Rich color="TooltipText.blue">Hold {int_0}s</>',
      'Tahan {int_0}d'
    );
    assert.equal(richBroken.passed, false);
    assert.equal(richBroken.richTagsPreserved, false);

    const placeholderBroken = validateFormattingTokens(
      '<Rich color="TooltipText.blue">Hold {int_0}s</>',
      '<Rich color="TooltipText.blue">Tahan {float_0}d</>'
    );
    assert.equal(placeholderBroken.passed, false);
    assert.equal(placeholderBroken.placeholdersPreserved, false);
  });

  it('rejects U+FFFD replacement chars, unintended edits, and key mismatches in validatePoc', async () => {
    const fxUfffd = buildSyntheticFixture({
      mutateEdited: ({ editOnscreenDoc }) => {
        editOnscreenDoc.Data.RootChunk.root.Data.entries[1].femaleVariant = '\uFFFD';
      },
    });
    await seedFreshBaselineAndExtraction(fxUfffd);
    const r1 = await validatePoc({
      cfg: fxUfffd.cfg,
      manifest: fxUfffd.manifest,
      projectRoot: fxUfffd.root,
      writeReport: false,
    });
    assert.equal(r1.passed, false);
    assert.ok(r1.errors.some((e) => e.includes('U+FFFD')));
    assert.ok(r1.errors.some((e) => e.includes('unintended diff')));

    const fxKeyBad = buildSyntheticFixture();
    fxKeyBad.manifest.changes[0].primaryKey = '999999';
    await seedFreshBaselineAndExtraction(fxKeyBad);
    const r2 = await validatePoc({
      cfg: fxKeyBad.cfg,
      manifest: fxKeyBad.manifest,
      projectRoot: fxKeyBad.root,
      writeReport: false,
    });
    assert.equal(r2.passed, false);
    assert.ok(r2.errors.some((e) => e.includes('primaryKey mismatch')));
  });
});

async function buildIsolatedPipelineFixture() {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const schemasDir = path.join(repoRoot, 'schemas');
  const root = makeTempDir('cp77-hardening-pipe-');
  const gameRoot = path.join(root, 'game');
  const textArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ctxArch = path.join(gameRoot, 'archive', 'pc', 'content', 'audio_1_general.archive');
  fs.mkdirSync(path.dirname(textArch), { recursive: true });
  fs.writeFileSync(textArch, 'TEXT_ARCHIVE', 'utf8');
  fs.writeFileSync(ctxArch, 'CTX_ARCHIVE', 'utf8');

  fs.mkdirSync(path.join(root, 'config', 'glossary'), { recursive: true });
  fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
  for (const sf of fs.readdirSync(schemasDir)) {
    fs.copyFileSync(path.join(schemasDir, sf), path.join(root, 'schemas', sf));
  }
  fs.copyFileSync(
    path.join(repoRoot, 'config', 'translation-pipeline.json'),
    path.join(root, 'config', 'translation-pipeline.json')
  );
  fs.copyFileSync(
    path.join(repoRoot, 'config', 'glossary', 'seed-glossary.json'),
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
              $type: 'localizationPersistenceSubtitleEntries',
              entries: [
                { stringId: '1', femaleVariant: 'Line one', maleVariant: '' },
                { stringId: '2', femaleVariant: 'Line two', maleVariant: '' },
              ],
            },
          },
        },
      },
    }),
    'utf8'
  );

  const sha = 'D'.repeat(64);
  const bundles = [0, 1].map((idx) =>
    JSON.stringify({
      schemaVersion: '4a.1.0',
      sourceBaselineSha256: { textArchives: { base: sha }, contextArchives: { base_audio: sha } },
      entryKey: `base::base\\sub\\q.json::${idx + 1}::${idx}`,
      archive: 'base',
      depotPath: 'base\\sub\\q.json',
      kind: 'subtitle',
      category: 'quest_main',
      entryId: String(idx + 1),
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
    })
  );
  fs.writeFileSync(
    path.join(root, 'work', 'context', 'bundles', 'base__quest_main.jsonl'),
    bundles.join('\n') + '\n',
    'utf8'
  );

  const pipeCfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'translation-pipeline.json'), 'utf8'));
  pipeCfg.batchLimits.dialogue_conversational.maxEntries = 1;
  fs.writeFileSync(path.join(root, 'config', 'translation-pipeline.json'), JSON.stringify(pipeCfg, null, 2), 'utf8');

  return root;
}

function makeFixedAdapter(translationFn, { rawModelConfidence = 0.99 } = {}) {
  return {
    providerId: 'mock',
    modelId: 'mock-id-v1',
    modelVersion: '1.0.0',
    adapterVersion: '4b.1.0',
    async translateWorkPackage(req) {
      return {
        schemaVersion: '5a.1.0',
        envelopeType: 'response',
        requestId: req.requestId,
        packageId: req.packageId,
        packageFingerprint: req.packageFingerprint,
        providerId: 'mock',
        modelId: 'mock-id-v1',
        modelVersion: '1.0.0',
        adapterVersion: '4b.1.0',
        promptVersion: req.promptVersion,
        translations: req.items.map((it) => ({
          entryKey: it.entryKey,
          field: it.field,
          translation: translationFn(it),
          rawModelConfidence,
          uncertaintyReason: rawModelConfidence < 0.7 ? 'low_conf_test' : null,
          glossaryTermsUsed: [],
        })),
        tokenUsage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0,
        },
      };
    },
  };
}

describe('5. Idempotency & JSONL Recovery Hardening', () => {
  it('recovers torn trailing line in patches shard & audit log on resume and fails closed on mid-file patch corruption', async () => {
    const root = await buildIsolatedPipelineFixture();
    await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan ${it.sourceText}`, { rawModelConfidence: 0.4 }),
      maxPackages: 1,
      checkLiveSources: true,
    });

    const patchPath = path.join(root, 'work', 'translation', 'patches', 'base__quest_main.jsonl');
    const auditPath = path.join(root, 'work', 'translation', 'audit', 'audit-log.jsonl');
    assert.ok(fs.existsSync(patchPath));
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    fs.appendFileSync(patchPath, '{"torn_patch": true', 'utf8');
    fs.appendFileSync(auditPath, '{"torn_audit": true', 'utf8');

    const res2 = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan ${it.sourceText}`, { rawModelConfidence: 0.4 }),
      resume: true,
      checkLiveSources: true,
    });
    assert.equal(res2.totals.packagesExecuted, 1);

    const patchRecov = recoverJsonlLog(patchPath);
    assert.equal(patchRecov.recoveredTornTrailingLine, false);
    assert.equal(patchRecov.records.length, 2);

    const auditRecov = recoverJsonlLog(auditPath);
    assert.equal(auditRecov.recoveredTornTrailingLine, false);
    assert.ok(auditRecov.records.some((r) => r.eventType === 'patch_shard_torn_line_quarantined'));
    assert.ok(auditRecov.records.some((r) => r.eventType === 'audit_log_torn_line_quarantined'));

    // Mid-file corruption in patch shard must fail closed
    const validLines = fs.readFileSync(patchPath, 'utf8').trim().split('\n');
    fs.writeFileSync(patchPath, [validLines[0], '{"corrupt_mid": true}', validLines[1]].join('\n') + '\n', 'utf8');
    await assert.rejects(
      () =>
        runTranslationPipeline({
          projectRoot: root,
          provider: 'mock',
          adapter: makeFixedAdapter((it) => `Terjemahan ${it.sourceText}`, { rawModelConfidence: 0.4 }),
          resume: false,
          checkLiveSources: true,
        }),
      CorruptedJsonlMidFileError
    );
  });

  it('buffers package outputs during QA retry crash and avoids CONFLICTING_PATCH_VALUES on non-deterministic resume', async () => {
    const root = await buildIsolatedPipelineFixture();
    // 1. Mid-package crash during QA retry (1st item fails Tier 1 -> triggers retry, 2nd call throws)
    let calls = 0;
    const crashingRetryAdapter = {
      ...makeFixedAdapter(() => 'ok'),
      async translateWorkPackage(req) {
        calls++;
        if (calls === 1) {
          return {
            ...await makeFixedAdapter(() => '{broken_placeholder}').translateWorkPackage(req),
          };
        }
        throw new Error('SIMULATED_QA_RETRY_CRASH');
      },
    };
    await assert.rejects(
      () =>
        runTranslationPipeline({
          projectRoot: root,
          provider: 'mock',
          adapter: crashingRetryAdapter,
          maxPackages: 1,
          checkLiveSources: true,
        }),
      /SIMULATED_QA_RETRY_CRASH/
    );
    const patchPath = path.join(root, 'work', 'translation', 'patches', 'base__quest_main.jsonl');
    assert.equal(fs.existsSync(patchPath), false);

    // 2. Crash after patch write but before completed checkpoint, then resume with different LLM output
    await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Versi A ${it.sourceText}`),
      checkLiveSources: true,
    });

    const cpPath = path.join(root, 'work', 'translation', 'checkpoints', 'checkpoints.jsonl');
    const cpLines = fs.readFileSync(cpPath, 'utf8').trim().split('\n');
    // Drop last completed checkpoint line to simulate crash between patch write and checkpoint commit
    fs.writeFileSync(cpPath, cpLines.slice(0, -1).join('\n') + '\n', 'utf8');
    // Clear TM ledger so resume exercises the AI adapter path rather than TM reuse
    const tmPath = path.join(root, 'work', 'translation', 'tm', 'tm-ledger.jsonl');
    if (fs.existsSync(tmPath)) fs.rmSync(tmPath, { force: true });

    await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Versi B ${it.sourceText}`),
      resume: true,
      checkLiveSources: true,
    });

    const patchRecov = recoverJsonlLog(patchPath);
    assert.equal(patchRecov.records.length, 2, `Expected 2 patches, got ${patchRecov.records.length}: ${JSON.stringify(patchRecov.records.map(r => ({ patchId: r.patchId, entryKey: r.entryKey, newValue: r.newValue })))}`);

    const plan = await resolveAssemblyPlan({ projectRoot: root, checkLiveSources: true });
    assert.equal(plan.resolvedEdits.length, 2);
  });

  it('skipAlreadyPatched skips qa_passed slots across model rotation without re-translating', async () => {
    const root = await buildIsolatedPipelineFixture();
    const first = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      modelId: 'mock-a',
      adapter: makeFixedAdapter((it) => `Model A ${it.sourceText}`),
      checkLiveSources: true,
    });
    assert.equal(first.totals.packagesExecuted > 0, true);
    assert.equal(first.totals.actualPatched > 0, true);

    const second = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      modelId: 'mock-b',
      adapter: makeFixedAdapter((it) => `Model B ${it.sourceText}`),
      skipAlreadyPatched: true,
      checkLiveSources: true,
    });
    assert.equal(second.totals.skippedAlreadyPatched > 0, true);
    assert.equal(second.totals.packagesExecuted, 0);
  });

  it('skipAlreadyPatched also skips emitted needs_human_review slots (no zero-yield loop)', async () => {
    const root = await buildIsolatedPipelineFixture();
    const first = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan yang cukup panjang ${it.sourceText}`, {
        rawModelConfidence: 0.4,
      }),
      checkLiveSources: true,
    });
    assert.equal(first.totals.actualPatched > 0, true);

    const patchPath = path.join(root, 'work', 'translation', 'patches', 'base__quest_main.jsonl');
    const patches = recoverJsonlLog(patchPath).records;
    assert.equal(patches.some((r) => r.status === 'needs_human_review'), true);

    const second = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan yang cukup panjang ${it.sourceText}`, {
        rawModelConfidence: 0.4,
      }),
      skipAlreadyPatched: true,
      checkLiveSources: true,
    });
    assert.equal(second.totals.skippedAlreadyPatched, patches.length);
    assert.equal(second.totals.packagesExecuted, 0);
    assert.equal(second.totals.actualPatched, 0);
  });

  it('zero-yield guard halts after repeated packages with no new patch or review', async () => {
    const root = await buildIsolatedPipelineFixture();
    const first = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan yang cukup panjang ${it.sourceText}`, {
        rawModelConfidence: 0.4,
      }),
      checkLiveSources: true,
    });
    assert.equal(first.totals.actualPatched, 2);

    const second = await runTranslationPipeline({
      projectRoot: root,
      provider: 'mock',
      adapter: makeFixedAdapter((it) => `Terjemahan yang cukup panjang ${it.sourceText}`, {
        rawModelConfidence: 0.4,
      }),
      resume: false,
      maxZeroYieldPackages: 1,
      checkLiveSources: true,
    });
    assert.equal(second.haltedReason, 'ZERO_YIELD_GUARD');
    assert.equal(second.totals.zeroYieldPackages, 1);
  });

  it('isAsciiTerminalAnimationDnt matches Breach Protocol dot-animations and ignores normal prose', () => {
    const terminalAnim = `//ROOT\n//ACCESSING ${'. '.repeat(30)}DONE`;
    const normalProse = `This Cooperation Agreement ${'. '.repeat(30)} signed below.`;
    assert.equal(isAsciiTerminalAnimationDnt(terminalAnim), true);
    assert.equal(isAsciiTerminalAnimationDnt(normalProse), false);
    assert.equal(isAsciiTerminalAnimationDnt('Normal UI label'), false);
  });
});
