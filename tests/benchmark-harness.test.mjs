import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  analyzeBenchmarkResults,
  BENCHMARK_CATEGORIES,
  buildStratifiedBenchmarkDataset,
  exportBlindEvaluationCsv,
  isDebugContaminatedEntry,
  runBenchmarkExperiment,
} from '../scripts/lib/benchmark-harness.mjs';
import { loadGlossaryStore } from '../scripts/lib/glossary-store.mjs';
import { PROJECT_ROOT } from '../scripts/lib/load-config.mjs';
import { MockAiAdapter } from '../scripts/lib/mock-ai-adapter.mjs';

function loadFixtures() {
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
  return { pipelineCfg, glossaryStore };
}

function makeBundle(overrides = {}) {
  return {
    archive: 'base',
    depotPath: 'base\\localization\\en-us\\subtitles\\quest\\q001\\q001.json',
    kind: 'subtitle',
    category: 'quest_main',
    entryKey: 'base::q001.json::1::0',
    entryId: '1',
    secondaryKey: null,
    contextConfidence: 'direct_verified_scene',
    sceneContext: {
      speakerActorName: 'Jackie',
      addresseeActorName: 'V',
      playerGenderTarget: 'both',
      selectedSceneFamily: 'q001',
    },
    ...overrides,
  };
}

describe('WS-3: Benchmark Harness (M1b-M4)', () => {
  it('filters debug/test/DNT contaminated entries while keeping valid samples', () => {
    const { glossaryStore } = loadFixtures();

    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle(),
        femaleVariant: '[db_db] Debug line',
        glossaryStore,
      }),
      true
    );
    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle(),
        femaleVariant: '[pl_pl] Test line',
        glossaryStore,
      }),
      true
    );
    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle({ depotPath: 'base\\quest\\q000_00_chicken_test.json' }),
        femaleVariant: 'Start',
        glossaryStore,
      }),
      true
    );
    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle(),
        femaleVariant: '[SPAWN_MARKER_01]',
        glossaryStore,
      }),
      true
    );
    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle(),
        femaleVariant: '',
        maleVariant: '',
        glossaryStore,
      }),
      true
    );
    assert.equal(
      isDebugContaminatedEntry({
        bundle: makeBundle(),
        femaleVariant: 'Hey V, let us grab a drink at Afterlife.',
        glossaryStore,
      }),
      false
    );
  });

  it('builds deterministic stratified dataset across all 9 categories', () => {
    const { glossaryStore } = loadFixtures();
    const specs = [
      { archive: 'base', kind: 'onscreen', category: 'onscreen_active', fv: 'Save Game', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'dialogue_voiceset', fv: 'Watch out!', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'quest_main', fv: 'Hey <Rich color="TooltipSlider">V</>', mv: 'Hey <Rich color="TooltipSlider">man</>' },
      { archive: 'base', kind: 'subtitle', category: 'quest_side', fv: 'Side gig briefing text.', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'quest_minor', fv: 'Minor quest line.', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'open_world_gig', fv: 'Fixer contract.', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'media_broadcast', fv: 'Welcome to N54 News.', mv: '' },
      { archive: 'ep1', kind: 'subtitle', category: 'quest_ep1_overlay', fv: 'Dogtown is locked down.', mv: '' },
      { archive: 'base', kind: 'subtitle', category: 'unknown', fv: 'Unclassified line.', mv: '' },
    ];

    const entries = specs.map((s, idx) => ({
      bundle: makeBundle({
        archive: s.archive,
        kind: s.kind,
        category: s.category,
        entryKey: `${s.archive}::file_${idx}.json::${idx}::0`,
      }),
      femaleVariant: s.fv,
      maleVariant: s.mv,
    }));
    // Add a contaminated entry that must be filtered out
    entries.push({
      bundle: makeBundle({ entryKey: 'base::debug.json::99::0' }),
      femaleVariant: '[db_db] Hidden',
      maleVariant: '',
    });

    const run1 = buildStratifiedBenchmarkDataset({ entries, perCategory: 2, glossaryStore });
    const run2 = buildStratifiedBenchmarkDataset({ entries, perCategory: 2, glossaryStore });

    assert.deepEqual(run1.samples, run2.samples);
    assert.equal(run1.stats.totalInput, 10);
    assert.equal(run1.stats.filteredContaminated, 1);
    assert.equal(run1.stats.selectedCount, 9);
    for (const cat of BENCHMARK_CATEGORIES) {
      assert.equal(run1.stats.byCategory[cat], 1);
    }
    const mainSample = run1.samples.find((s) => s.category === 'main_quest');
    assert.equal(mainSample.has_markup, true);
    assert.equal(mainSample.male_variant, 'Hey <Rich color="TooltipSlider">man</>');
  });

  it('runs benchmark experiment with MockAiAdapter, analyzes metrics, and exports blind CSV', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws3-bench-'));
    try {
      const { pipelineCfg, glossaryStore } = loadFixtures();
      const entries = [
        {
          bundle: makeBundle({ entryKey: 'base::q001.json::1::0', category: 'quest_main' }),
          femaleVariant: 'Welcome to Night City.',
          maleVariant: '',
        },
        {
          bundle: makeBundle({ entryKey: 'base::q001.json::2::0', category: 'quest_side' }),
          femaleVariant: 'Press <Input action="Jump"/> now.',
          maleVariant: '',
        },
      ];

      const { samples } = buildStratifiedBenchmarkDataset({ entries, perCategory: 5, glossaryStore });
      const resultsPath = path.join(tmpDir, 'results.jsonl');

      const mockA = new MockAiAdapter();
      const expA = await runBenchmarkExperiment({
        experimentId: 'exp_mock_a',
        dataset: samples,
        adapter: mockA,
        providerId: 'mock',
        modelId: 'mock-a',
        mode: 'baseline',
        pipelineCfg,
        glossaryStore,
        pricing: { inputPer1M: 1.0, cachedInputPer1M: 0.1, outputPer1M: 2.0, version: 'test_v1' },
        outputPath: resultsPath,
      });

      assert.equal(expA.records.length, 2);
      assert.equal(fs.existsSync(resultsPath), true);
      assert.equal(expA.summary.overall.totalSamples, 2);
      assert.equal(expA.summary.overall.FPSR, 100);
      assert.ok(expA.summary.overall.C_text > 0);

      // Verify C_QA is null when qaPassedCount === 0
      const zeroQaSummary = analyzeBenchmarkResults([
        {
          ...expA.records[0],
          validation: { ...expA.records[0].validation, qa_status: 'qa_fail' },
        },
      ]);
      assert.equal(zeroQaSummary.overall.qaPassedCount, 0);
      assert.equal(zeroQaSummary.overall.C_QA, null);

      // Verify human score composite Q & HIR
      const evalSummary = analyzeBenchmarkResults([
        {
          ...expA.records[0],
          evaluation: {
            accuracy: 5,
            naturalness: 4,
            consistency: 4,
            technical_quality: 5,
            revision_level: 'R0',
          },
        },
        {
          ...expA.records[1],
          evaluation: {
            accuracy: 4,
            naturalness: 4,
            consistency: 4,
            technical_quality: 4,
            revision_level: 'R1',
          },
        },
      ]);
      assert.equal(evalSummary.overall.HIR, 50);
      assert.ok(evalSummary.overall.compositeQ > 4.0);

      // Blind evaluation CSV export with 2 models
      const expB = await runBenchmarkExperiment({
        experimentId: 'exp_mock_b',
        dataset: samples,
        adapter: mockA,
        providerId: 'mock',
        modelId: 'mock-b',
        mode: 'cached',
        pipelineCfg,
        glossaryStore,
      });

      const csvPath = path.join(tmpDir, 'human_scores.csv');
      const keyMapPath = path.join(tmpDir, 'keymap.json');
      const exported = exportBlindEvaluationCsv({
        records: [...expA.records, ...expB.records],
        outputCsvPath: csvPath,
        keyMapPath,
      });

      assert.equal(exported.rowCount, 4);
      const csvText = fs.readFileSync(csvPath, 'utf8');
      assert.ok(csvText.includes('Candidate_A'));
      assert.ok(csvText.includes('Candidate_B'));
      assert.equal(csvText.includes('mock-a'), false);
      assert.equal(csvText.includes('mock-b'), false);

      const keyMap = JSON.parse(fs.readFileSync(keyMapPath, 'utf8'));
      assert.equal(keyMap.count, 4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
