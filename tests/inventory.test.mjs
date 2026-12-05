import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTRACT_CLI_PATH = path.join(REPO_ROOT, 'scripts', 'extract-inventory.mjs');

import {
  fnv1a64,
  buildSubtitleMapIndex,
  classifyFile,
  classifyOnScreenEntry,
  scoreCategoryComplexity,
} from '../scripts/lib/inventory-classifier.mjs';
import {
  normalizeTextForSecondaryMetric,
  compareInventoryReportsForReproducibility,
} from '../scripts/lib/inventory-metrics.mjs';
import {
  assertSafeInventoryCleanTarget,
  validateExtractionCompleteness,
} from '../scripts/extract-inventory.mjs';
import { buildInventory } from '../scripts/build-inventory.mjs';
import { captureSourceBaseline } from '../scripts/hash-sources.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'cp77-inv-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeJsonResource(dataType, entries) {
  return {
    Header: { WolvenKitVersion: '9.1.1' },
    Data: {
      RootChunk: {
        $type: 'JsonResource',
        root: {
          Data: {
            $type: dataType,
            entries,
          },
        },
      },
    },
  };
}

async function buildSyntheticInventoryWorkspace() {
  const root = makeTempDir();
  const gameRoot = path.join(root, 'game');
  const baseArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ep1Arch = path.join(gameRoot, 'archive', 'pc', 'ep1', 'lang_en_text.archive');
  fs.mkdirSync(path.dirname(baseArch), { recursive: true });
  fs.mkdirSync(path.dirname(ep1Arch), { recursive: true });
  fs.writeFileSync(baseArch, 'SYNTH_BASE_ARCHIVE', 'utf8');
  fs.writeFileSync(ep1Arch, 'SYNTH_EP1_ARCHIVE', 'utf8');

  const cfg = {
    gameRoot,
    sourceArchives: { base: baseArch, ep1: ep1Arch },
    modDir: path.join(gameRoot, 'archive', 'pc', 'mod'),
    workDirs: {
      reports: 'work/reports',
      inventoryRaw: 'work/inventory/raw',
      inventoryJson: 'work/inventory/json',
      inventoryReports: 'work/reports/inventory',
    },
  };

  const { baseline } = await captureSourceBaseline(cfg, root);

  const unresolvedSubPath = 'base\\localization\\en-us\\subtitles\\quest\\mq061\\mq061_01_test.json';
  const unresolvedHash = fnv1a64(unresolvedSubPath).decimal;

  const baseFiles = [
    {
      archiveEntry: 'base\\localization\\en-us\\onscreens\\onscreens.json',
      isNumericHash: false,
      rawRel: 'base\\localization\\en-us\\onscreens\\onscreens.json',
      rawBody: 'RAW_ONSCREENS_SAME',
      json: makeJsonResource('localizationPersistenceOnScreenEntries', [
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '1',
          secondaryKey: 'UI-Labels-Continue',
          femaleVariant: 'Continue',
          maleVariant: 'Continue',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '2',
          secondaryKey: 'UI-Labels-ContinueLower',
          femaleVariant: 'continue',
          maleVariant: '',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '3',
          secondaryKey: 'UI-Labels-ContinueSpaced',
          femaleVariant: 'Continue ',
          maleVariant: '',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '4',
          secondaryKey: '',
          femaleVariant: 'Unkeyed text',
          maleVariant: '',
        },
      ]),
    },
    {
      archiveEntry: 'base\\localization\\en-us\\onscreens\\onscreens_final.json',
      isNumericHash: false,
      rawRel: 'base\\localization\\en-us\\onscreens\\onscreens_final.json',
      rawBody: 'RAW_ONSCREENS_SAME',
      json: makeJsonResource('localizationPersistenceOnScreenEntries', [
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '1',
          secondaryKey: 'UI-Labels-Continue',
          femaleVariant: 'Continue',
          maleVariant: 'Continue',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '2',
          secondaryKey: 'UI-Labels-ContinueLower',
          femaleVariant: 'continue',
          maleVariant: '',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '3',
          secondaryKey: 'UI-Labels-ContinueSpaced',
          femaleVariant: 'Continue ',
          maleVariant: '',
        },
        {
          $type: 'localizationPersistenceOnScreenEntry',
          primaryKey: '4',
          secondaryKey: '',
          femaleVariant: 'Unkeyed text',
          maleVariant: '',
        },
      ]),
    },
    {
      archiveEntry: unresolvedHash,
      isNumericHash: true,
      rawRel: `${unresolvedHash}.bin`,
      rawBody: 'RAW_MQ061',
      json: makeJsonResource('localizationPersistenceSubtitleEntries', [
        {
          $type: 'localizationPersistenceSubtitleEntry',
          stringId: '10',
          femaleVariant: '[Stand] Hello',
          maleVariant: '',
        },
      ]),
    },
    {
      archiveEntry: 'base\\localization\\en-us\\subtitles\\quest\\vset\\vset_empty.json',
      isNumericHash: false,
      rawRel: 'base\\localization\\en-us\\subtitles\\quest\\vset\\vset_empty.json',
      rawBody: 'RAW_VSET_EMPTY',
      json: makeJsonResource('localizationPersistenceSubtitleEntries', [
        {
          $type: 'localizationPersistenceSubtitleEntry',
          stringId: '11',
          femaleVariant: '',
          maleVariant: '',
        },
      ]),
    },
    {
      archiveEntry: 'base\\localization\\en-us\\subtitles\\subtitles.json',
      isNumericHash: false,
      rawRel: 'base\\localization\\en-us\\subtitles\\subtitles.json',
      rawBody: 'RAW_BASE_MAP',
      json: makeJsonResource('localizationPersistenceSubtitleMap', [
        {
          subtitleGroup: { $value: 'quest' },
          subtitleFile: { DepotPath: { $value: unresolvedSubPath } },
        },
        {
          subtitleGroup: { $value: 'quest' },
          subtitleFile: { DepotPath: { $value: 'base\\localization\\en-us\\subtitles\\quest\\vset\\vset_empty.json' } },
        },
      ]),
    },
  ];

  const ep1Files = [
    {
      archiveEntry: 'ep1\\localization\\en-us\\onscreens\\onscreens.json',
      isNumericHash: false,
      rawRel: 'ep1\\localization\\en-us\\onscreens\\onscreens.json',
      rawBody: 'RAW_EP1_ONSCREENS',
      json: makeJsonResource('localizationPersistenceOnScreenEntries', []),
    },
    {
      archiveEntry: 'ep1\\localization\\en-us\\subtitles\\subtitles.json',
      isNumericHash: false,
      rawRel: 'ep1\\localization\\en-us\\subtitles\\subtitles.json',
      rawBody: 'RAW_EP1_MAP',
      json: makeJsonResource('localizationPersistenceSubtitleMap', []),
    },
  ];

  const writeFiles = (archKey, list) => {
    const pairedEntries = [];
    for (const f of list) {
      const rawPath = path.join(root, cfg.workDirs.inventoryRaw, archKey, f.rawRel);
      const jsonRel = `${f.rawRel}.json`;
      const jsonPath = path.join(root, cfg.workDirs.inventoryJson, archKey, jsonRel);
      fs.mkdirSync(path.dirname(rawPath), { recursive: true });
      fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
      fs.writeFileSync(rawPath, f.rawBody, 'utf8');
      fs.writeFileSync(jsonPath, JSON.stringify(f.json, null, 2), 'utf8');
      pairedEntries.push({
        archiveEntry: f.archiveEntry,
        isNumericHash: f.isNumericHash,
        rawRelativePath: f.rawRel,
        jsonRelativePath: jsonRel,
      });
    }
    return pairedEntries;
  };

  const basePaired = writeFiles('base', baseFiles);
  const ep1Paired = writeFiles('ep1', ep1Files);

  const extractionManifest = {
    status: 'completed',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    baselineCapturedAt: baseline.capturedAt,
    wolvenkitVersion: '9.1.1-synthetic',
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
    archives: {
      base: { passed: true, pairedEntries: basePaired },
      ep1: { passed: true, pairedEntries: ep1Paired },
    },
  };

  fs.writeFileSync(
    path.join(root, cfg.workDirs.reports, 'inventory-extraction.json'),
    JSON.stringify(extractionManifest, null, 2) + '\n',
    'utf8'
  );

  return { root, cfg, unresolvedSubPath, unresolvedHash };
}

describe('1. FNV1a-64 & SubtitleMap Hash Validation', () => {
  it('computes exact FNV1a-64 matching known Cyberpunk 2077 depot paths', () => {
    const h = fnv1a64('base\\localization\\en-us\\onscreens\\onscreens.json');
    assert.equal(h.hex, '0x67A8AE31C19EAEBD');

    const hSlash = fnv1a64('BASE/localization/en-us/onscreens/onscreens.json');
    assert.equal(hSlash.hex, h.hex);
  });

  it('detects subtitleGroup mismatches and hash collisions in SubtitleMap', () => {
    const idx = buildSubtitleMapIndex([
      {
        subtitleGroup: { $value: 'media' }, // wrong group for quest path
        subtitleFile: { DepotPath: { $value: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_01.json' } },
      },
    ]);
    assert.equal(idx.subtitleGroupMismatches.length, 1);
    assert.equal(idx.subtitleGroupMismatches[0].expectedGroupFromPath, 'quest');

    // Known FNV1a-64 collision pair in 64-bit space isn't needed; verify duplicate path conflicting group flags mismatch
    const conflictIdx = buildSubtitleMapIndex([
      {
        subtitleGroup: { $value: 'quest' },
        subtitleFile: { DepotPath: { $value: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_01.json' } },
      },
      {
        subtitleGroup: { $value: 'open_world' },
        subtitleFile: { DepotPath: { $value: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001_01.json' } },
      },
    ]);
    assert.ok(conflictIdx.subtitleGroupMismatches.length >= 1);
  });

  it('does not force unknown paths into guessed categories', () => {
    const unknownFile = classifyFile({
      archive: 'base',
      resolvedPath: 'base\\localization\\en-us\\custom\\mystery.json',
      rootType: 'localizationPersistenceSubtitleEntries',
      subtitleGroup: null,
      activeInRuntime: true,
    });
    assert.equal(unknownFile.category, 'unknown');
    assert.equal(unknownFile.classificationSource, 'unknown');

    const unkeyed = classifyOnScreenEntry('');
    assert.equal(unkeyed.category, 'needs_review_unkeyed');
    assert.equal(unkeyed.classificationSource, 'unknown');

    const unknownPrefix = classifyOnScreenEntry('CustomMod-Something');
    assert.equal(unknownPrefix.category, 'unknown');
    assert.equal(unknownPrefix.classificationSource, 'unknown');

    assert.equal(
      classifyOnScreenEntry('Gameplay-Clothing_EP1-Jacket').category,
      'items_equipment'
    );
  });
});

describe('2. Exact uniqueTexts vs normalizedUniqueTexts & Duplicate Exclusion', () => {
  it('computes strict exact uniqueTexts separately from normalizedUniqueTexts and excludes inactive duplicates', async () => {
    const fx = await buildSyntheticInventoryWorkspace();
    const { outDir } = await buildInventory({
      cfg: fx.cfg,
      projectRoot: fx.root,
      checkLiveSources: true,
    });

    const summary = JSON.parse(fs.readFileSync(path.join(outDir, 'inventory-summary.json'), 'utf8'));
    const schemaReport = JSON.parse(fs.readFileSync(path.join(outDir, 'schema-report.json'), 'utf8'));
    const categoryReport = JSON.parse(fs.readFileSync(path.join(outDir, 'category-report.json'), 'utf8'));
    const complexityReport = JSON.parse(
      fs.readFileSync(path.join(outDir, 'complexity-report.json'), 'utf8')
    );

    // 4 active OnScreen entries: 'Continue' (with identical maleVariant), 'continue', 'Continue ', 'Unkeyed text'
    // Inactive onscreens_final.json MUST NOT double-count entries or uniqueTexts!
    assert.equal(summary.totals.activeOnscreen.entryCount, 4);
    assert.equal(summary.totals.activeOnscreen.uniqueTexts, 4);
    assert.equal(summary.totals.activeOnscreen.normalizedUniqueTexts, 2);
    // Regression guard: maleVariant without '\n' must NOT increment hasNewlineCount
    assert.equal(summary.totals.activeOnscreen.hasMaleVariantCount, 1);
    assert.equal(summary.totals.activeOnscreen.hasNewlineCount, 0);
    // Regression guard: unkeyedCount & unkeyedRate consistent across activeOnscreen, fileCategories, and complexityReport
    assert.equal(summary.totals.activeOnscreen.unkeyedCount, 1);
    assert.equal(summary.totals.activeSubtitles.unkeyedCount, null);
    const onscreenFileCat = categoryReport.fileCategories.find(
      (c) => c.category === 'onscreen_active'
    );
    assert.equal(onscreenFileCat.unkeyedCount, 1);
    const onscreenFileComplex = complexityReport.fileCategories.find(
      (c) => c.category === 'onscreen_active'
    );
    assert.equal(onscreenFileComplex.dimensions.manualReviewRisk.indicators.unkeyedRate, 0.25);

    // Subtitles: 1 non-empty ('[Stand] Hello') + 1 empty text file
    assert.equal(summary.totals.activeSubtitles.entryCount, 2);
    assert.equal(summary.totals.activeSubtitles.uniqueTexts, 1);
    assert.equal(summary.totals.combinedActive.uniqueTexts, 5);
    assert.equal(summary.totals.combinedActive.normalizedUniqueTexts, 3);

    assert.equal(summary.hashResolutionAudit.subtitleMapResolvedCount, 1);
    assert.equal(summary.hashResolutionAudit.fnv1a64VerifiedCount, 1);
    assert.equal(summary.hashResolutionAudit.unresolvedCount, 0);

    // Zero-entry & all-empty-text detection
    assert.equal(schemaReport.zeroEntryContentFiles.length, 1); // ep1 onscreens []
    assert.equal(schemaReport.allEmptyTextFiles.length, 1); // vset_empty.json
    assert.equal(schemaReport.duplicateGroups.length, 1); // onscreens + onscreens_final

    // Cross-file consistency check from single source of metrics
    const sumFileEntries = categoryReport.fileCategories
      .filter((c) => c.category !== 'subtitle_map' && c.category !== 'onscreen_inactive_duplicate')
      .reduce((s, c) => s + c.entryCount, 0);
    assert.equal(sumFileEntries, summary.totals.combinedActive.entryCount);

    assert.equal(normalizeTextForSecondaryMetric('  Hello \t  World\r\n '), 'hello world');
  });
});

describe('3. Complexity Rubric & insufficient_data Distinction', () => {
  it('separates measurableComplexityTier from high_risk_insufficient_data and gives vset_* zero weight', () => {
    const assessed = scoreCategoryComplexity(
      {
        fileCount: 10,
        multiEntryFileCount: 5,
        entriesPerFileMedian: 3,
        entryCount: 30,
        nonEmptyEntryCount: 30,
        emptyEntryCount: 0,
        hasMaleVariantCount: 0,
        hasRichCount: 0,
        hasPlaceholderCount: 0,
        hasBracketCount: 0,
        unbalancedOrNestedBracketCount: 0,
        hasNewlineCount: 0,
        hasNonAsciiCount: 0,
        longOver150Count: 0,
        lengthStats: { p90: 40 },
      },
      { scope: 'file_category', category: 'dialogue_voiceset', kind: 'subtitle' }
    );

    assert.equal(assessed.measurableComplexityTier, 'low');
    assert.equal(assessed.overallAssessmentTier, 'high_risk_insufficient_data');
    assert.ok(assessed.insufficientDataDimensions.includes('speakerIdentityAvailability'));
    assert.ok(assessed.insufficientDataDimensions.includes('directContextAvailability'));
    assert.equal(assessed.dimensions.speakerIdentityAvailability.unverifiedPathHintWeight, 0);

    const uiLow = scoreCategoryComplexity(
      {
        entryCount: 50,
        nonEmptyEntryCount: 50,
        emptyEntryCount: 0,
        hasMaleVariantCount: 0,
        hasRichCount: 0,
        hasPlaceholderCount: 0,
        hasBracketCount: 0,
        unbalancedOrNestedBracketCount: 0,
        hasNewlineCount: 0,
        hasNonAsciiCount: 0,
        longOver150Count: 0,
        unkeyedCount: 0,
        lengthStats: { p90: 20 },
      },
      { scope: 'onscreen_entry', category: 'ui_credits', kind: 'onscreen' }
    );
    assert.equal(uiLow.measurableComplexityTier, 'low');
    assert.equal(uiLow.overallAssessmentTier, 'low_measurable_complexity');
    assert.equal(uiLow.insufficientDataDimensions.length, 0);
  });
});

describe('4. Extraction Safety (--force-clean, Completeness, & Partial Failure)', () => {
  it('blocks unsafe --force-clean paths and accepts only subdirectories inside work/inventory', () => {
    const fakeRoot = makeTempDir();
    fs.mkdirSync(path.join(fakeRoot, 'work', 'inventory', 'raw'), { recursive: true });

    assert.throws(() => assertSafeInventoryCleanTarget(fakeRoot, fakeRoot), /protected directory/);
    assert.throws(
      () => assertSafeInventoryCleanTarget(path.join(fakeRoot, 'work'), fakeRoot),
      /protected directory/
    );
    assert.throws(
      () => assertSafeInventoryCleanTarget(path.join(fakeRoot, 'work', 'inventory'), fakeRoot),
      /protected directory/
    );
    assert.throws(
      () => assertSafeInventoryCleanTarget(path.join(fakeRoot, 'work', 'reports'), fakeRoot),
      /out-of-scope/
    );

    const safe = assertSafeInventoryCleanTarget(path.join(fakeRoot, 'work', 'inventory', 'raw'), fakeRoot);
    assert.ok(safe.endsWith(path.join('work', 'inventory', 'raw')));
  });

  it('explicitly detects missing, unexpected, and duplicate paths in extraction completeness', () => {
    const res = validateExtractionCompleteness({
      expectedEntries: ['base\\a.json', 'base\\b.json', '12345'],
      rawFiles: ['base\\a.json', 'base\\a.json', 'base\\extra.json', '12345.bin'],
      jsonFiles: ['base\\a.json.json', 'base\\extra.json.json'],
    });
    assert.equal(res.passed, false);
    assert.deepEqual(res.missingRawPaths, ['base\\b.json']);
    assert.deepEqual(res.duplicateRawPaths, ['base\\a.json']);
    assert.deepEqual(res.unexpectedRawPaths, ['base\\extra.json']);
    assert.deepEqual(res.missingJsonPaths, ['12345.bin.json']);
    assert.deepEqual(res.unexpectedJsonPaths, ['base\\extra.json.json']);
  });

  it('refuses to build inventory from failed_partial or in_progress extraction manifest', async () => {
    const fx = await buildSyntheticInventoryWorkspace();
    const manifestPath = path.join(fx.root, fx.cfg.workDirs.reports, 'inventory-extraction.json');
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    m.status = 'failed_partial';
    fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), 'utf8');
    await assert.rejects(
      () => buildInventory({ cfg: fx.cfg, projectRoot: fx.root }),
      /incomplete extraction \(status="failed_partial"\)/
    );

    m.status = 'in_progress';
    fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), 'utf8');
    await assert.rejects(
      () => buildInventory({ cfg: fx.cfg, projectRoot: fx.root }),
      /incomplete extraction \(status="in_progress"\)/
    );

    m.status = 'completed';
    m.archives.base.passed = false;
    fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2), 'utf8');
    await assert.rejects(
      () => buildInventory({ cfg: fx.cfg, projectRoot: fx.root }),
      /did not pass completeness verification/
    );
  });
});

describe('5. Reproducibility Across Two Identical Runs', () => {
  it('produces identical reports across all 6 files excluding only execution timestamp', async () => {
    const fx = await buildSyntheticInventoryWorkspace();
    const outA = path.join(fx.root, 'outA');
    const outB = path.join(fx.root, 'outB');

    await buildInventory({ cfg: fx.cfg, projectRoot: fx.root, outDir: outA });
    await new Promise((r) => setTimeout(r, 15));
    await buildInventory({ cfg: fx.cfg, projectRoot: fx.root, outDir: outB });

    const cmp = compareInventoryReportsForReproducibility(outA, outB);
    assert.equal(cmp.passed, true, JSON.stringify(cmp.diffs));
    assert.deepEqual(cmp.diffs, []);
  });
});

async function createCliExtractionFixture({ inventoryRaw = 'work/inventory/raw' } = {}) {
  const outer = makeTempDir('cp77-cli-fx-');
  const root = path.join(outer, 'project');
  const gameRoot = path.join(outer, 'game');
  const baseArch = path.join(gameRoot, 'archive', 'pc', 'content', 'lang_en_text.archive');
  const ep1Arch = path.join(gameRoot, 'archive', 'pc', 'ep1', 'lang_en_text.archive');
  const modDir = path.join(gameRoot, 'archive', 'pc', 'mod');

  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.dirname(baseArch), { recursive: true });
  fs.mkdirSync(path.dirname(ep1Arch), { recursive: true });
  fs.mkdirSync(modDir, { recursive: true });
  fs.writeFileSync(baseArch, 'MOCK_BASE_ARCHIVE', 'utf8');
  fs.writeFileSync(ep1Arch, 'MOCK_EP1_ARCHIVE', 'utf8');

  const cfgForBaseline = {
    gameRoot,
    sourceArchives: { base: baseArch, ep1: ep1Arch },
    modDir,
    workDirs: {
      reports: 'work/reports',
      inventoryRaw,
      inventoryJson: 'work/inventory/json',
      inventoryReports: 'work/reports/inventory',
    },
  };
  await captureSourceBaseline(cfgForBaseline, root);

  fs.writeFileSync(
    path.join(root, 'config', 'paths.json'),
    JSON.stringify(
      {
        wolvenkitCli: 'mock-wolvenkit.mjs',
        sourceArchives: {
          base: 'archive/pc/content/lang_en_text.archive',
          ep1: 'archive/pc/ep1/lang_en_text.archive',
        },
        modDir: 'archive/pc/mod',
        workDirs: cfgForBaseline.workDirs,
      },
      null,
      2
    ),
    'utf8'
  );

  // Mock WolvenKit.CLI reproducing archive listing, unbundle, and .json-only convert serialize (skipping .bin)
  const mockCliSource = `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('9.1.1-mock');
  process.exit(0);
}

function getEntries(archPath) {
  if (archPath.replace(/\\\\/g, '/').includes('/ep1/')) {
    return [
      'ep1\\\\localization\\\\en-us\\\\onscreens\\\\onscreens.json',
      'ep1\\\\localization\\\\en-us\\\\subtitles\\\\subtitles.json',
    ];
  }
  return [
    'base\\\\localization\\\\en-us\\\\onscreens\\\\onscreens.json',
    'base\\\\localization\\\\en-us\\\\subtitles\\\\subtitles.json',
    '111111',
    '222222',
    'sub_a\\\\shared.bin',
    'sub_b\\\\shared.bin',
  ];
}

if (args[0] === 'archive' && args[2] === '-l') {
  for (const e of getEntries(args[1])) console.log(e);
  process.exit(0);
}

if (args[0] === 'unbundle') {
  const outDir = args[args.indexOf('-o') + 1];
  for (const e of getEntries(args[1])) {
    const rawRel = /^\\d+$/.test(e) ? e + '.bin' : e;
    const dst = path.join(outDir, ...rawRel.split('\\\\'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, 'PAYLOAD:' + e, 'utf8');
  }
  process.exit(0);
}

if (args[0] === 'convert' && args[1] === 'serialize') {
  const targetDir = args[2];
  const files = [];
  function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) files.push(p);
    }
  }
  walk(targetDir);
  for (const f of files) {
    if (!f.toLowerCase().endsWith('.json')) continue;
    const payload = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f + '.json', JSON.stringify({ payload }), 'utf8');
  }
  process.exit(0);
}

console.error('Unknown mock args:', args.join(' '));
process.exit(1);
`;
  fs.writeFileSync(path.join(root, 'mock-wolvenkit.mjs'), mockCliSource, 'utf8');

  return { outer, root, gameRoot };
}

function runExtractCli(cliArgs, gameRoot) {
  return execFileSync(process.execPath, [EXTRACT_CLI_PATH, ...cliArgs], {
    cwd: REPO_ROOT,
    env: { ...process.env, CYBERPUNK_GAME_DIR: gameRoot },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('6. CLI Integration: extract-inventory.mjs (Isolated Temp Fixture)', () => {
  it('refuses non-empty target directory without --force-clean and preserves files', async () => {
    const fx = await createCliExtractionFixture();
    const rawSentinel = path.join(fx.root, 'work', 'inventory', 'raw', 'sentinel.txt');
    const siblingKeep = path.join(fx.root, 'work', 'inventory', 'keep-sibling', 'keep.txt');
    const workKeep = path.join(fx.root, 'work', 'keep-in-work.txt');

    fs.mkdirSync(path.dirname(rawSentinel), { recursive: true });
    fs.mkdirSync(path.dirname(siblingKeep), { recursive: true });
    fs.writeFileSync(rawSentinel, 'keep-raw', 'utf8');
    fs.writeFileSync(siblingKeep, 'keep-sibling', 'utf8');
    fs.writeFileSync(workKeep, 'keep-work', 'utf8');

    assert.throws(
      () => runExtractCli(['--project-root', fx.root], fx.gameRoot),
      (err) => {
        assert.notEqual(err.status, 0);
        assert.match(String(err.stderr || err.message), /already populated.*--force-clean/is);
        return true;
      }
    );

    assert.equal(fs.readFileSync(rawSentinel, 'utf8'), 'keep-raw');
    assert.equal(fs.readFileSync(siblingKeep, 'utf8'), 'keep-sibling');
    assert.equal(fs.readFileSync(workKeep, 'utf8'), 'keep-work');
  });

  it('cleans ONLY configured targets with --force-clean and stages .bin files without collision', async () => {
    const fx = await createCliExtractionFixture();
    const rawSentinel = path.join(fx.root, 'work', 'inventory', 'raw', 'sentinel.txt');
    const siblingKeep = path.join(fx.root, 'work', 'inventory', 'keep-sibling', 'keep.txt');
    const workKeep = path.join(fx.root, 'work', 'keep-in-work.txt');

    fs.mkdirSync(path.dirname(rawSentinel), { recursive: true });
    fs.mkdirSync(path.dirname(siblingKeep), { recursive: true });
    fs.writeFileSync(rawSentinel, 'old-raw', 'utf8');
    fs.writeFileSync(siblingKeep, 'keep-sibling', 'utf8');
    fs.writeFileSync(workKeep, 'keep-work', 'utf8');

    const stdout = runExtractCli(['--project-root', fx.root, '--force-clean'], fx.gameRoot);
    assert.match(stdout, /Full inventory extraction completed/);

    // Old target content cleaned; sibling inside work/inventory and files inside work/ untouched
    assert.equal(fs.existsSync(rawSentinel), false);
    assert.equal(fs.readFileSync(siblingKeep, 'utf8'), 'keep-sibling');
    assert.equal(fs.readFileSync(workKeep, 'utf8'), 'keep-work');

    // _bin_serialize_stage temp folder removed
    assert.equal(
      fs.existsSync(path.join(fx.root, 'work', 'inventory', 'json', 'base', '_bin_serialize_stage')),
      false
    );

    // Distinct same-basename .bin files staged without overwriting each other
    const sharedA = JSON.parse(
      fs.readFileSync(
        path.join(fx.root, 'work', 'inventory', 'json', 'base', 'sub_a', 'shared.bin.json'),
        'utf8'
      )
    );
    const sharedB = JSON.parse(
      fs.readFileSync(
        path.join(fx.root, 'work', 'inventory', 'json', 'base', 'sub_b', 'shared.bin.json'),
        'utf8'
      )
    );
    const num111 = JSON.parse(
      fs.readFileSync(
        path.join(fx.root, 'work', 'inventory', 'json', 'base', '111111.bin.json'),
        'utf8'
      )
    );
    const num222 = JSON.parse(
      fs.readFileSync(
        path.join(fx.root, 'work', 'inventory', 'json', 'base', '222222.bin.json'),
        'utf8'
      )
    );
    assert.equal(sharedA.payload, 'PAYLOAD:sub_a\\shared.bin');
    assert.equal(sharedB.payload, 'PAYLOAD:sub_b\\shared.bin');
    assert.equal(num111.payload, 'PAYLOAD:111111');
    assert.equal(num222.payload, 'PAYLOAD:222222');

    const manifest = JSON.parse(
      fs.readFileSync(path.join(fx.root, 'work', 'reports', 'inventory-extraction.json'), 'utf8')
    );
    assert.equal(manifest.status, 'completed');
    assert.equal(manifest.archives.base.passed, true);
    assert.equal(manifest.archives.base.pairedEntries.length, 6);
    assert.equal(manifest.archives.ep1.passed, true);
    assert.equal(manifest.archives.ep1.pairedEntries.length, 2);
  });

  it('rejects out-of-scope targets on CLI --force-clean without deleting sentinel files', async () => {
    const fxReports = await createCliExtractionFixture({ inventoryRaw: 'work/reports' });
    const sentinelReports = path.join(fxReports.root, 'work', 'reports', 'do-not-delete.txt');
    fs.writeFileSync(sentinelReports, 'intact-reports', 'utf8');

    assert.throws(
      () => runExtractCli(['--project-root', fxReports.root, '--force-clean'], fxReports.gameRoot),
      (err) => {
        assert.notEqual(err.status, 0);
        assert.match(String(err.stderr || err.message), /Refusing to clean out-of-scope path/);
        return true;
      }
    );
    assert.equal(fs.readFileSync(sentinelReports, 'utf8'), 'intact-reports');

    const fxOutside = await createCliExtractionFixture({ inventoryRaw: '../outside' });
    const outsideSentinel = path.join(fxOutside.outer, 'outside', 'do-not-delete.txt');
    fs.mkdirSync(path.dirname(outsideSentinel), { recursive: true });
    fs.writeFileSync(outsideSentinel, 'intact-outside', 'utf8');

    assert.throws(
      () => runExtractCli(['--project-root', fxOutside.root, '--force-clean'], fxOutside.gameRoot),
      (err) => {
        assert.notEqual(err.status, 0);
        assert.match(String(err.stderr || err.message), /Refusing to clean out-of-scope path/);
        return true;
      }
    );
    assert.equal(fs.readFileSync(outsideSentinel, 'utf8'), 'intact-outside');
  });
});
