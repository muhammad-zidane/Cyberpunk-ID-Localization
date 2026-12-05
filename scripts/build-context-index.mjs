import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { loadContextSourcesConfig, checkContextBaselineFreshness } from './lib/context-baseline.mjs';
import {
  normalizeDepotPath,
  parseSceneResource,
  parseVoiceoverMapChunk,
  mergeVoiceoverMaps,
  parseVoiceoverLengthMap,
  mergeVoiceoverLengthMaps,
  parseCookedJournal,
} from './lib/context-extractors.mjs';
import { buildContextBundlesAndReports } from './lib/context-resolver.mjs';

const __filename = fileURLToPath(import.meta.url);
const MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB for streaming .scene staging
const SCENE_BATCH_SIZE = 100;

/**
 * Validates that a clean target is strictly a subdirectory inside <projectRoot>/work/context.
 */
export function assertSafeContextCleanTarget(targetDir, projectRoot = PROJECT_ROOT) {
  const canonicalProject = fs.existsSync(projectRoot)
    ? fs.realpathSync(projectRoot)
    : path.resolve(projectRoot);
  const workDir = path.resolve(canonicalProject, 'work');
  const allowedRoot = path.resolve(workDir, 'context');
  const canonicalAllowedRoot = fs.existsSync(allowedRoot) ? fs.realpathSync(allowedRoot) : allowedRoot;

  const resolvedTarget = path.resolve(targetDir);
  const canonicalTarget = fs.existsSync(resolvedTarget)
    ? fs.realpathSync(resolvedTarget)
    : resolvedTarget;

  const forbidden = new Set([
    canonicalProject.toLowerCase(),
    workDir.toLowerCase(),
    canonicalAllowedRoot.toLowerCase(),
  ]);
  if (forbidden.has(canonicalTarget.toLowerCase())) {
    throw new Error(
      `Refusing to clean protected directory: ${canonicalTarget} (must be inside ${canonicalAllowedRoot})`
    );
  }

  const rel = path.relative(canonicalAllowedRoot, canonicalTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing to clean out-of-scope path: ${canonicalTarget} (must be inside ${canonicalAllowedRoot})`
    );
  }
  return canonicalTarget;
}

function runCli(cliPath, args, cwd = PROJECT_ROOT) {
  const isNodeScript = cliPath.toLowerCase().endsWith('.mjs');
  const bin = isNodeScript ? process.execPath : cliPath;
  const fullArgs = isNodeScript ? [cliPath, ...args] : args;
  return execFileSync(bin, fullArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 200 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listArchiveEntries(cliPath, archivePath, cwd) {
  const out = runCli(cliPath, ['archive', archivePath, '-l'], cwd);
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('['));
}

function walkJsonFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsonFiles(p));
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.json')) out.push(p);
  }
  return out.sort();
}

function escapeRegexLiteral(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNonEmptyDir(dirPath) {
  return fs.existsSync(dirPath) && fs.readdirSync(dirPath).length > 0;
}

function getFreeDiskBytes(targetPath) {
  let probe = path.resolve(targetPath);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const st = fs.statfsSync(probe);
  return st.bavail * st.bsize;
}

function detectVoiceoverChannel(depotPath) {
  const lower = normalizeDepotPath(depotPath);
  if (lower.includes('\\common\\')) return 'common';
  if (lower.includes('_holocall.json')) return 'holocall';
  if (lower.includes('_helmet.json')) return 'helmet';
  if (lower.includes('_rewinded.json')) return 'rewinded';
  return 'standard';
}

function extractAndSerializeToStage(cliPath, archivePath, regex, stageDir, cwd) {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  runCli(cliPath, ['unbundle', archivePath, '-r', regex, '-o', stageDir], cwd);
  runCli(cliPath, ['convert', 'serialize', stageDir], cwd);
  return walkJsonFiles(stageDir);
}

export async function buildContextIndex({
  forceClean = false,
  projectRoot = PROJECT_ROOT,
  checkLiveSources = true,
  minFreeDiskBytes = MIN_FREE_DISK_BYTES,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const cfg = loadPathsConfig({ requireGameRoot: checkLiveSources, projectRoot: resolvedRoot });
  const contextCfg = loadContextSourcesConfig(cfg, resolvedRoot);

  // 1. Fail-closed baseline freshness check BEFORE touching any directories
  const baselineCheck = await checkContextBaselineFreshness({
    cfg,
    contextCfg,
    projectRoot: resolvedRoot,
    checkLiveSources,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Context baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  // 2. Verify M3 inventory extraction is completed
  const invExtractionPath = path.join(resolvedRoot, cfg.workDirs.reports, 'inventory-extraction.json');
  if (!fs.existsSync(invExtractionPath)) {
    throw new Error(`Inventory extraction manifest missing at ${invExtractionPath}. Run inventory:extract first.`);
  }
  const invExtraction = JSON.parse(fs.readFileSync(invExtractionPath, 'utf8'));
  if (invExtraction.status !== 'completed') {
    throw new Error(`Inventory extraction is not completed (status="${invExtraction.status}").`);
  }

  const cliPath = path.resolve(resolvedRoot, cfg.wolvenkitCli);
  if (!fs.existsSync(cliPath)) {
    throw new Error(`WolvenKit.CLI not found at ${cliPath}`);
  }

  const bundlesDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextBundles);
  const indexesDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextIndexes);
  const tmpStageDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextTmpStage);
  const reportsDir = path.resolve(resolvedRoot, contextCfg.workDirs.contextReports);

  // 3. Non-overwrite protection & canonical --force-clean
  if (isNonEmptyDir(bundlesDir) || isNonEmptyDir(indexesDir)) {
    if (!forceClean) {
      throw new Error(
        `Context directories already populated (${contextCfg.workDirs.contextBundles} / ${contextCfg.workDirs.contextIndexes}). Pass --force-clean to rebuild.`
      );
    }
    const safeBundles = assertSafeContextCleanTarget(bundlesDir, resolvedRoot);
    const safeIndexes = assertSafeContextCleanTarget(indexesDir, resolvedRoot);
    fs.rmSync(safeBundles, { recursive: true, force: true });
    fs.rmSync(safeIndexes, { recursive: true, force: true });
  }
  assertSafeContextCleanTarget(tmpStageDir, resolvedRoot);

  // 4. Disk space check
  fs.mkdirSync(reportsDir, { recursive: true });
  if (getFreeDiskBytes(reportsDir) < minFreeDiskBytes) {
    throw new Error(`Insufficient free disk space (require >= ${(minFreeDiskBytes / 1048576).toFixed(0)} MB).`);
  }

  fs.mkdirSync(bundlesDir, { recursive: true });
  fs.mkdirSync(indexesDir, { recursive: true });

  // 5. Extract & parse Voiceover Maps + Length Maps + Cooked Journals
  const voChunkEntries = [];
  const lengthEntries = [];
  const journalByPrimaryKey = new Map();
  let journalTotalRefs = 0;

  try {
    for (const [archKey, regex] of [
      ['base_audio', '^base\\\\localization\\\\common\\\\voiceovermap.*\\.json$'],
      ['ep1_audio', '^ep1\\\\localization\\\\common\\\\voiceovermap.*\\.json$'],
      ['base_voice', '\\\\voiceovermap.*\\.json$|\\\\stringidvariantlengthsreport\\.json$'],
      ['ep1_voice', '\\\\voiceovermap.*\\.json$|\\\\stringidvariantlengthsreport\\.json$'],
    ]) {
      const archPath = contextCfg.contextArchives[archKey];
      const files = extractAndSerializeToStage(cliPath, archPath, regex, tmpStageDir, resolvedRoot);
      for (const f of files) {
        if (!f.endsWith('.json.json')) continue;
        const rel = normalizeDepotPath(path.relative(tmpStageDir, f).replace(/\.json$/i, ''));
        const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (rel.includes('stringidvariantlengthsreport.json')) {
          lengthEntries.push(...parseVoiceoverLengthMap(doc, { archiveKey: archKey, depotPath: rel }));
        } else if (rel.includes('voiceovermap')) {
          voChunkEntries.push(
            ...parseVoiceoverMapChunk(doc, {
              archiveKey: archKey,
              depotPath: rel,
              channel: detectVoiceoverChannel(rel),
            })
          );
        }
      }
    }

    for (const [archKey, regex] of [
      ['base_gamedata', '^base\\\\journal\\\\cooked_journal\\.journal$'],
      ['ep1_gamedata', '^ep1\\\\journal\\\\cooked_journal\\.journal$'],
    ]) {
      const archPath = contextCfg.contextArchives[archKey];
      const files = extractAndSerializeToStage(cliPath, archPath, regex, tmpStageDir, resolvedRoot);
      for (const f of files) {
        if (!f.endsWith('.journal.json')) continue;
        const rel = normalizeDepotPath(path.relative(tmpStageDir, f).replace(/\.json$/i, ''));
        const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
        const parsed = parseCookedJournal(doc, { archiveKey: archKey, depotPath: rel });
        journalTotalRefs += parsed.totalReferences;
        for (const [pk, refs] of parsed.byPrimaryKey) {
          if (!journalByPrimaryKey.has(pk)) journalByPrimaryKey.set(pk, []);
          journalByPrimaryKey.get(pk).push(...refs);
        }
      }
    }
  } finally {
    fs.rmSync(tmpStageDir, { recursive: true, force: true });
  }

  const mergedVo = mergeVoiceoverMaps(voChunkEntries);
  const mergedLengths = mergeVoiceoverLengthMaps(lengthEntries);

  // 6. Stream all .scene files in bounded batches & verify 100% listed scenes are parsed
  const sceneRecordsByLocId = new Map();
  let listedSceneTotal = 0;
  let parsedSceneFilesTotal = 0;

  try {
    for (const archKey of ['base_gamedata', 'ep1_gamedata']) {
      const archPath = contextCfg.contextArchives[archKey];
      const expectedScenes = listArchiveEntries(cliPath, archPath, resolvedRoot)
        .filter((e) => e.toLowerCase().endsWith('.scene'))
        .sort();
      listedSceneTotal += expectedScenes.length;

      for (let i = 0; i < expectedScenes.length; i += SCENE_BATCH_SIZE) {
        const batch = expectedScenes.slice(i, i + SCENE_BATCH_SIZE);
        const batchRegex = batch.map((p) => `^${escapeRegexLiteral(p)}$`).join('|');
        const files = extractAndSerializeToStage(cliPath, archPath, batchRegex, tmpStageDir, resolvedRoot);
        const sceneJsons = files.filter((f) => f.toLowerCase().endsWith('.scene.json'));
        parsedSceneFilesTotal += sceneJsons.length;

        if (sceneJsons.length !== batch.length) {
          throw new Error(
            `Scene batch completeness mismatch in ${archKey}: expected ${batch.length}, parsed ${sceneJsons.length}`
          );
        }

        for (const f of sceneJsons) {
          const rel = normalizeDepotPath(path.relative(tmpStageDir, f).replace(/\.json$/i, ''));
          const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
          const recs = parseSceneResource(doc, { archiveKey: archKey, depotPath: rel });
          for (const rec of recs) {
            if (!sceneRecordsByLocId.has(rec.locstringId)) {
              sceneRecordsByLocId.set(rec.locstringId, []);
            }
            sceneRecordsByLocId.get(rec.locstringId).push(rec);
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmpStageDir, { recursive: true, force: true });
  }

  // 7. Load active entries from M3 inventory (read-only)
  const fileInv = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, cfg.workDirs.inventoryReports, 'file-inventory.json'), 'utf8')
  );
  const invJsonRoot = path.resolve(resolvedRoot, cfg.workDirs.inventoryJson);
  const activeEntries = [];

  for (const fileMeta of fileInv.files) {
    if (!fileMeta.activeInRuntime || fileMeta.excludedFromActiveMetrics) continue;
    if (
      fileMeta.rootType !== 'localizationPersistenceOnScreenEntries' &&
      fileMeta.rootType !== 'localizationPersistenceSubtitleEntries'
    ) {
      continue;
    }

    const pair = invExtraction.archives[fileMeta.archive]?.pairedEntries?.find(
      (p) => normalizeDepotPath(p.archiveEntry) === normalizeDepotPath(fileMeta.resolvedPath) ||
        p.archiveEntry === fileMeta.hashDecimal
    );
    if (!pair) {
      throw new Error(`Missing paired JSON entry for ${fileMeta.archive}::${fileMeta.resolvedPath}`);
    }
    const jsonPath = path.join(invJsonRoot, fileMeta.archive, pair.jsonRelativePath);
    const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const entries = doc?.Data?.RootChunk?.root?.Data?.entries ?? [];
    const kind = fileMeta.rootType === 'localizationPersistenceOnScreenEntries' ? 'onscreen' : 'subtitle';

    for (let idx = 0; idx < entries.length; idx++) {
      const e = entries[idx];
      const entryId = kind === 'onscreen' ? String(e.primaryKey ?? '') : String(e.stringId ?? '');
      activeEntries.push({
        archive: fileMeta.archive,
        depotPath: fileMeta.resolvedPath,
        kind,
        category: fileMeta.category,
        entryIndex: idx,
        entryId,
        secondaryKey: kind === 'onscreen' ? String(e.secondaryKey ?? '').trim() : null,
      });
    }
  }

  const sourceBaselineSha256 = {
    textArchives: Object.fromEntries(
      Object.entries(baselineCheck.textBaseline.archives).map(([k, v]) => [k, v.sha256])
    ),
    contextArchives: Object.fromEntries(
      Object.entries(baselineCheck.contextBaseline.archives).map(([k, v]) => [k, v.sha256])
    ),
  };

  const bundleSchema = JSON.parse(
    fs.readFileSync(path.join(resolvedRoot, 'schemas', 'context-bundle.schema.json'), 'utf8')
  );

  const { shards, summary, markdown } = buildContextBundlesAndReports({
    activeEntries,
    sceneRecordsByLocId,
    voiceoverByStringId: mergedVo.byStringId,
    lengthByStringId: mergedLengths.byStringId,
    journalByPrimaryKey,
    sourceBaselineSha256,
    contextBundleSchema: bundleSchema,
    extraAuditStats: {
      listedSceneFiles: listedSceneTotal,
      parsedSceneFiles: parsedSceneFilesTotal,
      uniqueSceneLocstringIds: sceneRecordsByLocId.size,
      voiceoverMapStats: mergedVo.stats,
      voiceoverLengthStats: mergedLengths.stats,
      journalTotalReferences: journalTotalRefs,
      journalUniquePrimaryKeys: journalByPrimaryKey.size,
    },
  });

  if (summary.schemaValidation.failedCount > 0) {
    throw new Error(
      `ContextBundle schema validation failed on ${summary.schemaValidation.failedCount} record(s)`
    );
  }

  for (const [shardName, lines] of shards) {
    fs.writeFileSync(path.join(bundlesDir, shardName), lines.join('\n') + '\n', 'utf8');
  }
  fs.writeFileSync(
    path.join(indexesDir, 'context-index-meta.json'),
    JSON.stringify({ sourceBaselineSha256, extractionAudit: summary.extractionAudit }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(reportsDir, 'context-summary.json'),
    JSON.stringify(summary, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(path.join(reportsDir, 'context-report.md'), markdown, 'utf8');

  console.log(
    `Context index built: ${summary.totals.totalActiveEntries} active entries (${parsedSceneFilesTotal}/${listedSceneTotal} scenes) -> ${path.relative(resolvedRoot, reportsDir)}`
  );
  return { summary, bundlesDir, reportsDir };
}

async function main() {
  const argv = process.argv.slice(2);
  let forceClean = false;
  let projectRoot = PROJECT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force-clean') forceClean = true;
    else if (a === '--project-root' && argv[i + 1]) projectRoot = argv[++i];
    else if (a.startsWith('--project-root=')) projectRoot = a.slice('--project-root='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  await buildContextIndex({ forceClean, projectRoot });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
