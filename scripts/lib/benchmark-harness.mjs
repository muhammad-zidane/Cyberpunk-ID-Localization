import path from 'node:path';

import { compileWorkPackageRequest } from './prompt-compiler.mjs';
import { evaluateDntHardGuard, runPostAiQa } from './qa-engine.mjs';
import {
  sha256Upper,
  writeJsonAtomic,
  writeTextAtomic,
} from './translation-storage.mjs';

export const BENCHMARK_CATEGORIES = Object.freeze([
  'ui_menu_systems',
  'dialogue_voiceset',
  'main_quest',
  'side_quest',
  'minor_quest',
  'open_world',
  'broadcast_media',
  'phantom_liberty',
  'unknown',
]);

/**
 * Maps a ContextBundle to one of the 9 BENCHMARK_DESIGN.md categories.
 */
export function mapBundleToBenchmarkCategory(bundle) {
  const archive = bundle?.archive ?? 'base';
  const cat = bundle?.category ?? 'unknown';
  const kind = bundle?.kind ?? 'subtitle';

  if (archive === 'ep1' && (cat === 'quest_main' || cat === 'quest_ep1_overlay')) {
    return 'phantom_liberty';
  }
  if (kind === 'onscreen' || cat === 'onscreen_active') return 'ui_menu_systems';
  if (cat === 'dialogue_voiceset') return 'dialogue_voiceset';
  if (cat === 'quest_main') return 'main_quest';
  if (cat === 'quest_side') return 'side_quest';
  if (cat === 'quest_minor') return 'minor_quest';
  if (
    cat === 'open_world_gig' ||
    cat === 'open_world_scene' ||
    cat === 'open_world_vendor' ||
    cat === 'open_world_activity'
  ) {
    return 'open_world';
  }
  if (cat === 'media_broadcast') return 'broadcast_media';
  return 'unknown';
}

/**
 * Filters out debug/test/DNT-contaminated entries per M1_DATASET_INVESTIGATION.md.
 */
export function isDebugContaminatedEntry({
  bundle,
  femaleVariant = '',
  maleVariant = '',
  glossaryStore = null,
}) {
  const fv = typeof femaleVariant === 'string' ? femaleVariant.trim() : '';
  const mv = typeof maleVariant === 'string' ? maleVariant.trim() : '';
  if (!fv && !mv) return true;

  if (/(chicken_test|debug)/i.test(String(bundle?.depotPath ?? ''))) {
    return true;
  }

  for (const text of [fv, mv]) {
    if (!text) continue;
    if (/^\[(db_db|pl_pl|debug|test)\]/i.test(text)) return true;
    if (/^\[[^\]]+\]$/.test(text)) return true;
    if (glossaryStore) {
      const dnt = evaluateDntHardGuard({
        entry: bundle,
        sourceText: text,
        glossaryStore,
        dntExplicitExceptions: [],
      });
      if (dnt.blocked) return true;
    }
  }
  return false;
}

/**
 * Classifies length, markup, placeholder, and dual-variant features for stratification.
 */
export function classifySampleFeatures(femaleVariant = '', maleVariant = '') {
  const fv = typeof femaleVariant === 'string' ? femaleVariant : '';
  const mv = typeof maleVariant === 'string' ? maleVariant : '';
  const combined = `${fv} ${mv}`;
  const sourceLength = Math.max(fv.length, mv.length);
  const hasMaleVariant = mv.length > 0 && mv !== fv;
  const hasMarkup = /<(?:Rich|Input|Image|kiroshi|mothertongue)\b|<\/>/i.test(combined);
  const hasPlaceholder = /\{[^}]+\}/.test(combined);
  const lengthBucket = sourceLength <= 40 ? 'short' : sourceLength <= 140 ? 'medium' : 'long';
  const complexity =
    hasMarkup || hasPlaceholder || hasMaleVariant || lengthBucket === 'long'
      ? 'complex'
      : lengthBucket === 'medium'
        ? 'moderate'
        : 'simple';

  return {
    hasMaleVariant,
    hasMarkup,
    hasPlaceholder,
    sourceLength,
    lengthBucket,
    complexity,
  };
}

/**
 * Deterministically builds a stratified benchmark dataset across the 9 categories.
 */
export function buildStratifiedBenchmarkDataset({
  entries,
  perCategory = 12,
  datasetVersion = 'screening_v1',
  seed = 'cp2077_id_bench_v1',
  glossaryStore = null,
}) {
  let totalInput = 0;
  let filteredContaminated = 0;
  const buckets = new Map(BENCHMARK_CATEGORIES.map((c) => [c, []]));

  for (const item of entries) {
    totalInput++;
    const bundle = item.bundle;
    const femaleVariant = item.femaleVariant ?? '';
    const maleVariant = item.maleVariant ?? '';
    if (isDebugContaminatedEntry({ bundle, femaleVariant, maleVariant, glossaryStore })) {
      filteredContaminated++;
      continue;
    }

    const category = mapBundleToBenchmarkCategory(bundle);
    const features = classifySampleFeatures(femaleVariant, maleVariant);
    const sortHash = sha256Upper(`${seed}|${bundle.entryKey}`);
    buckets.get(category).push({
      entry_key: bundle.entryKey,
      category,
      female_variant: femaleVariant,
      male_variant: features.hasMaleVariant ? maleVariant : null,
      features,
      sortHash,
      bundle,
      glossaryHits: item.glossaryHits ?? [],
    });
  }

  const samples = [];
  const byCategory = {};

  for (const cat of BENCHMARK_CATEGORIES) {
    const pool = buckets.get(cat) ?? [];
    pool.sort((a, b) => a.sortHash.localeCompare(b.sortHash));

    const chosen = [];
    const chosenKeys = new Set();
    const pickFirstMatching = (predicate, reason) => {
      const idx = pool.findIndex((p) => !chosenKeys.has(p.entry_key) && predicate(p));
      if (idx >= 0 && chosen.length < perCategory) {
        const picked = pool[idx];
        chosenKeys.add(picked.entry_key);
        chosen.push({ ...picked, selection_reason: reason });
        return true;
      }
      return false;
    };

    // Prioritize stratified coverage first
    pickFirstMatching((p) => p.features.hasMarkup || p.features.hasPlaceholder, 'strata_markup_placeholder');
    pickFirstMatching((p) => p.features.hasMaleVariant, 'strata_dual_variant');
    pickFirstMatching((p) => p.features.lengthBucket === 'short', 'strata_short');
    pickFirstMatching((p) => p.features.lengthBucket === 'medium', 'strata_medium');
    pickFirstMatching((p) => p.features.lengthBucket === 'long', 'strata_long');

    for (const p of pool) {
      if (chosen.length >= perCategory) break;
      if (chosenKeys.has(p.entry_key)) continue;
      chosenKeys.add(p.entry_key);
      chosen.push({ ...p, selection_reason: 'strata_random_deterministic' });
    }

    byCategory[cat] = chosen.length;
    chosen.forEach((c, idx) => {
      const sc = c.bundle?.sceneContext;
      const sampleId = `${cat.toUpperCase()}_${String(idx + 1).padStart(3, '0')}`;
      samples.push({
        entry_key: c.entry_key,
        sample_id: sampleId,
        category: c.category,
        female_variant: c.female_variant,
        male_variant: c.male_variant,
        speaker: sc?.speakerActorName ?? c.bundle?.voiceoverContext?.inferredSpeakerHint?.value ?? null,
        source_length: c.features.sourceLength,
        complexity: c.features.complexity,
        has_markup: c.features.hasMarkup,
        has_placeholder: c.features.hasPlaceholder,
        dataset_version: datasetVersion,
        selection_reason: c.selection_reason,
        bundle: c.bundle,
        glossaryHits: c.glossaryHits,
      });
    });
  }

  return {
    samples,
    stats: {
      totalInput,
      filteredContaminated,
      selectedCount: samples.length,
      byCategory,
    },
  };
}

function computeCostAmount(usage, pricing) {
  if (!pricing || typeof pricing !== 'object') return null;
  const inRate = Number(pricing.inputPer1M ?? 0);
  const cachedRate = Number(pricing.cachedInputPer1M ?? inRate);
  const outRate = Number(pricing.outputPer1M ?? 0);
  const cached = usage.cached_tokens ?? 0;
  const uncachedIn = Math.max(0, (usage.input_tokens ?? 0) - cached);
  const out = usage.output_tokens ?? 0;
  return +((uncachedIn * inRate + cached * cachedRate + out * outRate) / 1e6).toFixed(8);
}

/**
 * Executes a benchmark dataset against a single adapter + production Tier-1 QA.
 */
export async function runBenchmarkExperiment({
  experimentId,
  dataset,
  adapter,
  providerId,
  modelId,
  mode = 'baseline',
  pipelineCfg,
  glossaryStore,
  pricing = null,
  outputPath = null,
}) {
  const records = [];
  let consecutiveFailures = 0;

  for (const sample of dataset) {
    const chunkItems = [];
    if (sample.female_variant) {
      chunkItems.push({
        entryKey: sample.entry_key,
        field: 'femaleVariant',
        sourceText: sample.female_variant,
        bundle: sample.bundle,
        glossaryHits: sample.glossaryHits ?? [],
      });
    }
    if (sample.male_variant) {
      chunkItems.push({
        entryKey: sample.entry_key,
        field: 'maleVariant',
        sourceText: sample.male_variant,
        bundle: sample.bundle,
        glossaryHits: sample.glossaryHits ?? [],
        pairedVariantText: sample.female_variant || null,
      });
    }

    const workPackage = {
      packageId: `bench_${sample.sample_id}`,
      packageFingerprint: sha256Upper(`${experimentId}|${sample.entry_key}`),
      kind: sample.bundle?.kind ?? 'subtitle',
      category: sample.bundle?.category ?? 'unknown',
      overlapContextLines: [],
    };

    const reqEnv = compileWorkPackageRequest({
      workPackage,
      chunkItems,
      glossaryStore,
      pipelineCfg,
      adapter,
      requestId: `req_${experimentId}_${sample.sample_id}`,
      wave: 'benchmark',
    });

    const startMs = Date.now();
    let status = 'completed';
    let retryCount = 0;
    let errorMessage = null;
    let resp = null;
    try {
      resp = await adapter.translateWorkPackage(reqEnv);
      consecutiveFailures = 0;
    } catch (err) {
      status = 'failed';
      retryCount = 1;
      errorMessage = err?.message ?? String(err);
      consecutiveFailures++;
    }
    const latencyMs = resp?.latencyMs ?? Math.max(1, Date.now() - startMs);

    const trByField = new Map((resp?.translations ?? []).map((t) => [t.field, t]));
    const fTr = trByField.get('femaleVariant') ?? null;
    const mTr = trByField.get('maleVariant') ?? null;

    let schemaValid = Boolean(resp && Array.isArray(resp.translations));
    let placeholderValid = true;
    let dntValid = true;
    let markupValid = true;
    let qaStatus = 'not_evaluated';

    if (status === 'completed' && schemaValid) {
      let allPassed = true;
      for (const item of chunkItems) {
        const tr = trByField.get(item.field);
        if (!tr) {
          allPassed = false;
          schemaValid = false;
          continue;
        }
        const qa = runPostAiQa({
          item: { entryKey: item.entryKey, field: item.field, sourceText: item.sourceText },
          candidateTranslation: tr.translation,
          rawModelConfidence: tr.rawModelConfidence,
          uncertaintyReason: tr.uncertaintyReason,
          contextBundle: sample.bundle,
          glossaryHits: sample.glossaryHits ?? [],
          pipelineCfg,
          qaAttempt: 1,
        });
        if (!qa.hardGatePassed) {
          allPassed = false;
          for (const f of qa.findings) {
            if (f.code.includes('PLACEHOLDER')) placeholderValid = false;
            if (f.code.includes('DNT')) dntValid = false;
            if (f.code.includes('TAG') || f.code.includes('MARKUP') || f.code.includes('KIROSHI') || f.code.includes('MOTHERTONGUE')) {
              markupValid = false;
            }
          }
        }
      }
      qaStatus = allPassed ? 'qa_pass' : 'qa_fail';
    }

    const usage = {
      input_tokens: resp?.tokenUsage?.promptTokens ?? 0,
      output_tokens: resp?.tokenUsage?.completionTokens ?? 0,
      cached_tokens: resp?.tokenUsage?.cachedInputTokens ?? 0,
    };

    records.push({
      experiment_id: experimentId,
      mode,
      entry_key: sample.entry_key,
      sample_id: sample.sample_id,
      category: sample.category,
      model: modelId,
      provider: providerId,
      model_id: modelId,
      prompt_version: pipelineCfg.versions.promptVersion,
      glossary_version: glossaryStore.glossaryVersion,
      dataset_version: sample.dataset_version,
      female_variant: sample.female_variant,
      male_variant: sample.male_variant,
      translated_female_variant: fTr?.translation ?? null,
      translated_male_variant: mTr?.translation ?? null,
      usage,
      execution: {
        status,
        retry_count: retryCount,
        latency_ms: latencyMs,
        error: errorMessage,
      },
      validation: {
        schema_valid: schemaValid,
        placeholder_valid: placeholderValid,
        dnt_valid: dntValid,
        markup_valid: markupValid,
        qa_status: qaStatus,
      },
      evaluation: {
        accuracy: null,
        naturalness: null,
        consistency: null,
        technical_quality: null,
        revision_level: null,
      },
      cost: {
        amount: computeCostAmount(usage, pricing),
        currency: 'USD',
        pricing_version: pricing?.version ?? null,
      },
    });

    if (consecutiveFailures >= 5) {
      throw new Error(
        `Benchmark aborted after 5 consecutive failures on ${providerId}/${modelId}: ${errorMessage}`
      );
    }
  }

  if (outputPath) {
    const content = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    writeTextAtomic(outputPath, content);
  }

  return { records, summary: analyzeBenchmarkResults(records) };
}

function aggregateBucket(items) {
  const totalSamples = items.length;
  let completedSamples = 0;
  let firstPassSuccessCount = 0;
  let qaPassedCount = 0;
  let humanEvalCount = 0;
  let humanRevisionCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let costCount = 0;
  let totalCostUsd = 0;
  let qSum = 0;
  let qCount = 0;

  for (const r of items) {
    if (r.execution?.status === 'completed') {
      completedSamples++;
      if ((r.execution?.retry_count ?? 0) === 0) firstPassSuccessCount++;
    }
    if (r.validation?.qa_status === 'qa_pass') qaPassedCount++;

    const ev = r.evaluation ?? {};
    if (ev.revision_level !== null && ev.revision_level !== undefined) {
      humanEvalCount++;
      if (ev.revision_level !== 'R0') humanRevisionCount++;
    }
    if (
      typeof ev.accuracy === 'number' &&
      typeof ev.naturalness === 'number' &&
      typeof ev.consistency === 'number' &&
      typeof ev.technical_quality === 'number'
    ) {
      qSum += 0.35 * ev.accuracy + 0.25 * ev.naturalness + 0.25 * ev.consistency + 0.15 * ev.technical_quality;
      qCount++;
    }

    totalInputTokens += r.usage?.input_tokens ?? 0;
    totalOutputTokens += r.usage?.output_tokens ?? 0;
    totalCachedTokens += r.usage?.cached_tokens ?? 0;
    if (typeof r.cost?.amount === 'number') {
      totalCostUsd += r.cost.amount;
      costCount++;
    }
  }

  const hasCost = costCount > 0;
  return {
    totalSamples,
    completedSamples,
    firstPassSuccessCount,
    qaPassedCount,
    FPSR: totalSamples > 0 ? +((firstPassSuccessCount / totalSamples) * 100).toFixed(2) : 0,
    QPR: totalSamples > 0 ? +((qaPassedCount / totalSamples) * 100).toFixed(2) : 0,
    HIR: humanEvalCount > 0 ? +((humanRevisionCount / humanEvalCount) * 100).toFixed(2) : null,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens,
    cacheHitRatePct:
      totalInputTokens > 0 ? +((totalCachedTokens / totalInputTokens) * 100).toFixed(2) : 0,
    totalCostUsd: hasCost ? +totalCostUsd.toFixed(8) : null,
    C_text: hasCost && totalSamples > 0 ? +(totalCostUsd / totalSamples).toFixed(8) : null,
    C_QA: hasCost && qaPassedCount > 0 ? +(totalCostUsd / qaPassedCount).toFixed(8) : null,
    compositeQ: qCount > 0 ? +(qSum / qCount).toFixed(4) : null,
  };
}

/**
 * Aggregates benchmark metrics overall, per model, and per model+category.
 */
export function analyzeBenchmarkResults(records) {
  const byModelMap = new Map();
  const byModelCatMap = new Map();

  for (const r of records) {
    const mKey = `${r.provider}::${r.model_id}`;
    if (!byModelMap.has(mKey)) byModelMap.set(mKey, []);
    byModelMap.get(mKey).push(r);

    const mcKey = `${mKey}::${r.category}`;
    if (!byModelCatMap.has(mcKey)) byModelCatMap.set(mcKey, []);
    byModelCatMap.get(mcKey).push(r);
  }

  return {
    overall: aggregateBucket(records),
    byModel: Object.fromEntries(
      [...byModelMap.entries()].map(([k, list]) => [k, aggregateBucket(list)])
    ),
    byModelCategory: Object.fromEntries(
      [...byModelCatMap.entries()].map(([k, list]) => [k, aggregateBucket(list)])
    ),
  };
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Exports randomized, anonymized candidate translations for blind human evaluation.
 */
export function exportBlindEvaluationCsv({
  records,
  outputCsvPath,
  keyMapPath,
  seed = 'blind_v1',
}) {
  const byEntry = new Map();
  for (const r of records) {
    if (!byEntry.has(r.entry_key)) byEntry.set(r.entry_key, []);
    byEntry.get(r.entry_key).push(r);
  }

  const rows = [
    [
      'sample_id',
      'entry_key',
      'category',
      'candidate_label',
      'female_variant',
      'male_variant',
      'translated_female_variant',
      'translated_male_variant',
      'accuracy_1_5',
      'naturalness_1_5',
      'consistency_1_5',
      'technical_quality_1_5',
      'revision_level_R0_R3',
    ].join(','),
  ];
  const keyMap = [];

  for (const [entryKey, group] of byEntry.entries()) {
    const shuffled = group
      .map((r) => ({
        r,
        orderHash: sha256Upper(`${seed}|${entryKey}|${r.provider}|${r.model_id}`),
      }))
      .sort((a, b) => a.orderHash.localeCompare(b.orderHash));

    shuffled.forEach(({ r }, idx) => {
      const label = `Candidate_${String.fromCharCode(65 + idx)}`;
      rows.push(
        [
          r.sample_id,
          r.entry_key,
          r.category,
          label,
          r.female_variant,
          r.male_variant ?? '',
          r.translated_female_variant ?? '',
          r.translated_male_variant ?? '',
          '',
          '',
          '',
          '',
          '',
        ]
          .map(csvCell)
          .join(',')
      );
      keyMap.push({
        sample_id: r.sample_id,
        entry_key: r.entry_key,
        candidate_label: label,
        provider: r.provider,
        model_id: r.model_id,
        mode: r.mode,
      });
    });
  }

  writeTextAtomic(outputCsvPath, rows.join('\n') + '\n');
  writeJsonAtomic(keyMapPath, { seed, count: keyMap.length, entries: keyMap });
  return { rowCount: keyMap.length, outputCsvPath, keyMapPath };
}
