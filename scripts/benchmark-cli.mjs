import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeBenchmarkResults,
  buildStratifiedBenchmarkDataset,
  exportBlindEvaluationCsv,
  runBenchmarkExperiment,
} from './lib/benchmark-harness.mjs';
import { loadGlossaryStore } from './lib/glossary-store.mjs';
import { HttpAiAdapter } from './lib/http-ai-adapter.mjs';
import { PROJECT_ROOT } from './lib/load-config.mjs';

const loadJsonConfig = (relPath, root) =>
  JSON.parse(fs.readFileSync(path.resolve(root, relPath), 'utf8'));
import { MockAiAdapter } from './lib/mock-ai-adapter.mjs';
import { writeJsonAtomic, writeTextAtomic } from './lib/translation-storage.mjs';

const __filename = fileURLToPath(import.meta.url);

function printHelp() {
  console.log(`Usage:
  node scripts/benchmark-cli.mjs build-dataset [--per-category=12] [--output=work/benchmark/datasets/screening.jsonl] [--project-root=<dir>]
  node scripts/benchmark-cli.mjs run --dataset=<path> --provider=<id> [--model=<id>] [--mode=baseline|cached] [--experiment-id=<id>] --output=<path>
  node scripts/benchmark-cli.mjs analyze --results=<path1,path2> [--output=<path>]
  node scripts/benchmark-cli.mjs export-blind --results=<path1,path2> --csv=<path> --keymap=<path>`);
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[a.slice(2)] = argv[++i];
    } else {
      flags[a.slice(2)] = true;
    }
  }
  return flags;
}

function loadEntriesFromProject(projectRoot) {
  const cfg = loadJsonConfig('config/paths.json', projectRoot);
  const contextCfg = loadJsonConfig('config/context-sources.json', projectRoot);
  const bundlesDir = path.resolve(projectRoot, contextCfg.workDirs.contextBundles);
  const invJsonRoot = path.resolve(projectRoot, cfg.workDirs.inventoryJson);
  const invExtraction = JSON.parse(
    fs.readFileSync(path.join(projectRoot, cfg.workDirs.reports, 'inventory-extraction.json'), 'utf8')
  );

  const pairLookup = new Map();
  const invPairByArchiveAndEntry = new Map();
  for (const [arch, info] of Object.entries(invExtraction.archives ?? {})) {
    for (const p of info.pairedEntries ?? []) {
      const norm = String(p.archiveEntry ?? '').replace(/\//g, '\\').toLowerCase();
      invPairByArchiveAndEntry.set(`${arch}::${norm}`, p.jsonRelativePath);
      pairLookup.set(`${arch}::${norm}`, path.join(invJsonRoot, arch, p.jsonRelativePath));
    }
  }
  const fileInvPath = path.join(projectRoot, cfg.workDirs.inventoryReports, 'file-inventory.json');
  if (fs.existsSync(fileInvPath)) {
    const fileInv = JSON.parse(fs.readFileSync(fileInvPath, 'utf8'));
    for (const f of fileInv.files ?? []) {
      const resolvedNorm = String(f.resolvedPath ?? '').replace(/\//g, '\\').toLowerCase();
      const jsonRel =
        invPairByArchiveAndEntry.get(`${f.archive}::${resolvedNorm}`) ??
        (f.hashDecimal ? invPairByArchiveAndEntry.get(`${f.archive}::${String(f.hashDecimal).toLowerCase()}`) : null);
      if (jsonRel) {
        pairLookup.set(`${f.archive}::${resolvedNorm}`, path.join(invJsonRoot, f.archive, jsonRel));
      }
    }
  }

  const fileCache = new Map();
  const entries = [];
  const bundleFiles = fs.readdirSync(bundlesDir).filter((f) => f.endsWith('.jsonl')).sort();

  for (const file of bundleFiles) {
    const lines = fs.readFileSync(path.join(bundlesDir, file), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const bundle = JSON.parse(line);
      const normDepot = String(bundle.depotPath ?? '').replace(/\//g, '\\').toLowerCase();
      const key = `${bundle.archive}::${normDepot}`;
      if (!fileCache.has(key)) {
        if (fileCache.size > 8) fileCache.clear();
        const jsonPath = pairLookup.get(key);
        if (!jsonPath || !fs.existsSync(jsonPath)) {
          fileCache.set(key, null);
        } else {
          const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          fileCache.set(key, doc?.Data?.RootChunk?.root?.Data?.entries ?? []);
        }
      }
      const list = fileCache.get(key);
      if (!list) continue;
      const idx = Number(bundle.entryKey.split('::').pop());
      const raw = list[idx];
      if (!raw) continue;
      entries.push({
        bundle,
        femaleVariant: raw.femaleVariant ?? '',
        maleVariant: raw.maleVariant ?? '',
      });
    }
  }
  return entries;
}

function readJsonlPaths(pathsCsv) {
  const out = [];
  for (const p of String(pathsCsv).split(',').map((s) => s.trim()).filter(Boolean)) {
    const lines = fs.readFileSync(path.resolve(p), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const l of lines) out.push(JSON.parse(l));
  }
  return out;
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
  return ['Approved Glossary Terms:', ...terms, 'Character Profiles:', ...profiles].join('\n');
}

function resolveNanoGptPricing(projectRoot, modelId) {
  const catalogPath = path.resolve(projectRoot, 'work/smoke-test-nanogpt/models-catalog.json');
  if (!fs.existsSync(catalogPath)) return null;
  const cat = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const found = (cat?.data ?? []).find((m) => m.id === modelId);
  if (!found?.pricing) return null;
  const inputPer1M = Number(found.pricing.prompt ?? 0);
  const outputPer1M = Number(found.pricing.completion ?? 0);
  const cachedPer1M =
    typeof found.pricing.cacheReadInputPer1kTokens === 'number'
      ? found.pricing.cacheReadInputPer1kTokens * 1000
      : inputPer1M;
  return {
    inputPer1M,
    cachedInputPer1M: cachedPer1M,
    outputPer1M,
    version: 'nanogpt_catalog_2026-12-02',
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  const command = argv[0];
  const flags = parseFlags(argv.slice(1));
  const projectRoot = flags['project-root'] ? path.resolve(flags['project-root']) : PROJECT_ROOT;
  const pipelineCfg = loadJsonConfig('config/translation-pipeline.json', projectRoot);
  const glossarySchema = JSON.parse(
    fs.readFileSync(path.resolve(projectRoot, 'schemas/glossary.schema.json'), 'utf8')
  );
  const glossaryStore = loadGlossaryStore(
    path.resolve(projectRoot, pipelineCfg.glossaryPath),
    glossarySchema
  );

  if (command === 'build-dataset') {
    const perCategory = Number.parseInt(flags['per-category'] ?? '12', 10);
    const outPath = path.resolve(
      projectRoot,
      flags.output ?? 'work/benchmark/datasets/screening.jsonl'
    );
    const entries = loadEntriesFromProject(projectRoot);
    const { samples, stats } = buildStratifiedBenchmarkDataset({
      entries,
      perCategory,
      datasetVersion: flags['dataset-version'] ?? 'screening_v1',
      glossaryStore,
    });
    writeTextAtomic(outPath, samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
    console.log(JSON.stringify({ outputPath: outPath, stats }, null, 2));
    return;
  }

  if (command === 'run') {
    if (!flags.dataset || !flags.output) {
      throw new Error('run requires --dataset=<path> and --output=<path>.');
    }
    const dataset = readJsonlPaths(flags.dataset);
    const provider = flags.provider ?? 'mock';
    const mode = flags.mode ?? 'baseline';
    const experimentId = flags['experiment-id'] ?? `exp_${provider}_${mode}_${Date.now()}`;
    let adapter;
    let modelId = flags.model ?? 'mock-model';
    let pricing = null;

    if (provider === 'mock') {
      adapter = new MockAiAdapter();
    } else {
      const provCfg = pipelineCfg.providers?.registry?.[provider];
      if (!provCfg) throw new Error(`Unknown provider "${provider}".`);
      modelId = flags.model ?? provCfg.defaultModel;
      const isCached = mode === 'cached';
      const staticGlossaryBlock = isCached
        ? buildStaticGlossaryBlock(path.resolve(projectRoot, pipelineCfg.glossaryPath))
        : null;
      const baseExtra =
        provCfg.modelOverrides?.[modelId]?.extraRequestBody ?? provCfg.extraRequestBody ?? null;
      const extraRequestBody =
        provider === 'nanogpt' &&
        isCached &&
        !modelId.startsWith('openai/') &&
        !modelId.startsWith('anthropic/') &&
        !modelId.startsWith('google/')
          ? { ...(baseExtra ?? {}), caching: true, stickyProvider: true }
          : baseExtra;
      if (provider === 'nanogpt') {
        pricing = resolveNanoGptPricing(projectRoot, modelId);
      }

      adapter = new HttpAiAdapter({
        providerId: provider,
        protocol: provCfg.protocol,
        baseUrl: provCfg.baseUrl ?? null,
        baseUrlEnvVar: provCfg.baseUrlEnvVar ?? null,
        baseUrlPattern: provCfg.baseUrlPattern ?? null,
        modelId,
        apiKeyEnvVar: provCfg.apiKeyEnvVar,
        anthropicVersion: provCfg.anthropicVersion ?? '2023-06-01',
        maxOutputTokens: provCfg.maxOutputTokens ?? 4096,
        timeoutMs: provCfg.timeoutMs ?? 120000,
        supportsTemperature: provCfg.modelOverrides?.[modelId]?.supportsTemperature ?? true,
        extraRequestBody,
        promptCaching: isCached,
        staticGlossaryBlock,
        explicitSystemCacheControl:
          Boolean(provCfg.explicitSystemCacheControl ?? false) ||
          (provider === 'nanogpt' && modelId.startsWith('anthropic/')),
      });
    }

    const res = await runBenchmarkExperiment({
      experimentId,
      dataset,
      adapter,
      providerId: provider,
      modelId,
      mode,
      pipelineCfg,
      glossaryStore,
      pricing,
      outputPath: path.resolve(flags.output),
    });
    console.log(JSON.stringify(res.summary, null, 2));
    return;
  }

  if (command === 'analyze') {
    if (!flags.results) throw new Error('analyze requires --results=<path1,path2>.');
    const records = readJsonlPaths(flags.results);
    const summary = analyzeBenchmarkResults(records);
    if (flags.output) writeJsonAtomic(path.resolve(flags.output), summary);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === 'export-blind') {
    if (!flags.results || !flags.csv || !flags.keymap) {
      throw new Error('export-blind requires --results, --csv, and --keymap.');
    }
    const records = readJsonlPaths(flags.results);
    const out = exportBlindEvaluationCsv({
      records,
      outputCsvPath: path.resolve(flags.csv),
      keyMapPath: path.resolve(flags.keymap),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  throw new Error(`Unknown benchmark command: "${command}".`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
