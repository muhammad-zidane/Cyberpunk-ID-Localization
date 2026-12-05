import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { checkSourceBaselineOnly, hashFileSha256 } from './lib/baseline-freshness.mjs';
import {
  buildSubtitleMapIndex,
  fnv1a64,
  normalizeDepotPath,
} from './lib/inventory-classifier.mjs';
import {
  createInventoryAccumulator,
  ingestFileIntoAccumulator,
  finalizeInventoryModel,
  projectInventoryReports,
} from './lib/inventory-metrics.mjs';

const __filename = fileURLToPath(import.meta.url);

const ACTIVE_ONSCREEN_PATHS = new Set([
  'base\\localization\\en-us\\onscreens\\onscreens.json',
  'ep1\\localization\\en-us\\onscreens\\onscreens.json',
]);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function getSubtitleMapJsonPath(archKey, jsonDir) {
  const rel =
    archKey === 'base'
      ? path.join('base', 'localization', 'en-us', 'subtitles', 'subtitles.json.json')
      : path.join('ep1', 'localization', 'en-us', 'subtitles', 'subtitles.json.json');
  return path.join(jsonDir, rel);
}

/**
 * Builds all 6 inventory reports from a completed extraction manifest using a single
 * streaming pass and single canonical accumulator.
 */
export async function buildInventory({
  cfg,
  projectRoot = PROJECT_ROOT,
  outDir = null,
  checkLiveSources = true,
} = {}) {
  const resolvedCfg = cfg ?? loadPathsConfig({ requireGameRoot: checkLiveSources });
  const reportsDir = path.resolve(projectRoot, resolvedCfg.workDirs.reports);
  const rawRoot = path.resolve(projectRoot, resolvedCfg.workDirs.inventoryRaw);
  const jsonRoot = path.resolve(projectRoot, resolvedCfg.workDirs.inventoryJson);
  const targetOutDir = outDir
    ? path.resolve(projectRoot, outDir)
    : path.resolve(projectRoot, resolvedCfg.workDirs.inventoryReports);

  const extractionManifestPath = path.join(reportsDir, 'inventory-extraction.json');
  if (!fs.existsSync(extractionManifestPath)) {
    throw new Error(
      `Extraction manifest missing at ${extractionManifestPath}. Run inventory:extract first.`
    );
  }
  const extraction = readJson(extractionManifestPath);
  if (extraction.status !== 'completed') {
    throw new Error(
      `Refusing to build inventory from incomplete extraction (status="${extraction.status}"). ` +
        'Re-run extraction cleanly before building reports.'
    );
  }

  // Verify source baseline freshness and alignment with extraction manifest
  const baselineCheck = await checkSourceBaselineOnly({
    cfg: resolvedCfg,
    reportsDir,
    checkLiveSources,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Source baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  for (const [archKey, baseInfo] of Object.entries(baselineCheck.baseline.archives)) {
    const extInfo = extraction.sourceArchives?.[archKey];
    if (!extInfo || extInfo.sha256 !== baseInfo.sha256 || extInfo.sizeBytes !== baseInfo.sizeBytes) {
      throw new Error(
        `Extraction manifest archive "${archKey}" does not match current baseline SHA-256. Re-extract before building inventory.`
      );
    }
  }

  // Pass 0: Build FNV1a-64 SubtitleMap index per archive & detect collisions/mismatches
  const subtitleMapIndices = {};
  const subtitleMapAudits = {};
  for (const archKey of Object.keys(extraction.archives).sort()) {
    const mapJsonPath = getSubtitleMapJsonPath(archKey, path.join(jsonRoot, archKey));
    if (!fs.existsSync(mapJsonPath)) {
      throw new Error(`SubtitleMap JSON missing for "${archKey}" at ${mapJsonPath}`);
    }
    const mapDoc = readJson(mapJsonPath);
    const mapEntries = mapDoc?.Data?.RootChunk?.root?.Data?.entries ?? [];
    const idx = buildSubtitleMapIndex(mapEntries);
    if (idx.collisions.length > 0) {
      throw new Error(
        `FNV1a-64 hash collision detected in "${archKey}" SubtitleMap (${idx.collisions.length} collision(s))`
      );
    }
    subtitleMapIndices[archKey] = idx;
    subtitleMapAudits[archKey] = {
      totalEntries: idx.totalEntries,
      uniquePaths: idx.uniquePaths,
      collisionCount: idx.collisions.length,
      subtitleGroupMismatchCount: idx.subtitleGroupMismatches.length,
      subtitleGroupMismatches: idx.subtitleGroupMismatches,
      presentInArchive: 0,
      danglingCount: 0,
      danglingPaths: [],
    };
  }

  const acc = createInventoryAccumulator({
    wolvenkitVersion: extraction.wolvenkitVersion,
    sourceArchives: extraction.sourceArchives,
    baselineCapturedAt: extraction.baselineCapturedAt,
  });

  // Pass 1: Resolve all paths & sort deterministically before single-pass file-by-file ingestion
  const workQueue = [];
  const archivePresentPathSets = {};

  for (const archKey of Object.keys(extraction.archives).sort()) {
    const archInfo = extraction.archives[archKey];
    if (!archInfo?.passed) {
      throw new Error(
        `Extraction manifest archive "${archKey}" did not pass completeness verification`
      );
    }
    const mapIdx = subtitleMapIndices[archKey];
    const presentSet = new Set();
    archivePresentPathSets[archKey] = presentSet;

    for (const pair of archInfo.pairedEntries) {
      let resolvedPath;
      let pathResolutionSource;
      let hashDecimal;
      let hashHex;
      let subtitleGroup = null;

      if (!pair.isNumericHash) {
        resolvedPath = normalizeDepotPath(pair.archiveEntry);
        pathResolutionSource = 'wolvenkit_hash_db';
        const h = fnv1a64(resolvedPath);
        hashDecimal = h.decimal;
        hashHex = h.hex;
        acc.hashResolutionAudit.wolvenkitResolvedCount++;
        const mapRec = mapIdx.byPath.get(resolvedPath);
        if (mapRec) subtitleGroup = mapRec.subtitleGroup;
      } else {
        hashDecimal = pair.archiveEntry;
        const bucket = mapIdx.byHash.get(hashDecimal);
        if (bucket) {
          if (bucket.ambiguous || bucket.candidates.length !== 1) {
            throw new Error(
              `Ambiguous FNV1a-64 resolution for hash ${hashDecimal} in "${archKey}"`
            );
          }
          const rec = bucket.candidates[0];
          const verified = fnv1a64(rec.path);
          if (verified.decimal !== hashDecimal) {
            acc.hashResolutionAudit.fnv1a64MismatchCount++;
            throw new Error(
              `FNV1a-64 re-verification mismatch for ${rec.path}: expected ${hashDecimal}, got ${verified.decimal}`
            );
          }
          resolvedPath = rec.path;
          hashHex = verified.hex;
          subtitleGroup = rec.subtitleGroup;
          pathResolutionSource = 'subtitle_map_fnv1a64';
          acc.hashResolutionAudit.subtitleMapResolvedCount++;
          acc.hashResolutionAudit.fnv1a64VerifiedCount++;
          acc.hashResolutionAudit.resolvedDetails.push({
            archive: archKey,
            hashDecimal,
            hashHex,
            resolvedPath,
            subtitleGroup,
          });
        } else {
          const big = BigInt(hashDecimal);
          hashHex = '0x' + big.toString(16).toUpperCase().padStart(16, '0');
          resolvedPath = pair.archiveEntry;
          pathResolutionSource = 'unresolved';
          acc.hashResolutionAudit.unresolvedCount++;
          acc.hashResolutionAudit.unresolvedHashes.push({
            archive: archKey,
            hashDecimal,
            hashHex,
          });
        }
      }

      if (pathResolutionSource !== 'unresolved') {
        presentSet.add(resolvedPath);
      }

      workQueue.push({
        archive: archKey,
        hashDecimal,
        hashHex,
        resolvedPath,
        pathResolutionSource,
        subtitleGroup,
        rawFilePath: path.join(rawRoot, archKey, pair.rawRelativePath),
        jsonFilePath: path.join(jsonRoot, archKey, pair.jsonRelativePath),
      });
    }
  }

  // Deterministic sort by (archive, resolvedPath, hashDecimal)
  workQueue.sort(
    (a, b) =>
      a.archive.localeCompare(b.archive) ||
      a.resolvedPath.localeCompare(b.resolvedPath) ||
      a.hashDecimal.localeCompare(b.hashDecimal)
  );
  acc.hashResolutionAudit.resolvedDetails.sort(
    (a, b) =>
      a.archive.localeCompare(b.archive) || a.resolvedPath.localeCompare(b.resolvedPath)
  );
  acc.hashResolutionAudit.unresolvedHashes.sort(
    (a, b) =>
      a.archive.localeCompare(b.archive) || a.hashDecimal.localeCompare(b.hashDecimal)
  );

  // Dangling SubtitleMap path verification
  for (const archKey of Object.keys(subtitleMapIndices).sort()) {
    const mapIdx = subtitleMapIndices[archKey];
    const presentSet = archivePresentPathSets[archKey];
    const audit = subtitleMapAudits[archKey];
    for (const p of [...mapIdx.byPath.keys()].sort()) {
      if (presentSet.has(p)) {
        audit.presentInArchive++;
      } else {
        audit.danglingCount++;
        audit.danglingPaths.push(p);
      }
    }
  }

  // Sequential file-by-file ingestion (never holding all JSON trees in memory)
  for (const item of workQueue) {
    const rawStat = fs.statSync(item.rawFilePath);
    const jsonStat = fs.statSync(item.jsonFilePath);
    const rawSha256 = await hashFileSha256(item.rawFilePath);
    const parsedJson = readJson(item.jsonFilePath);
    const rootType = parsedJson?.Data?.RootChunk?.root?.Data?.$type ?? null;

    let activeInRuntime = true;
    if (rootType === 'localizationPersistenceOnScreenEntries') {
      activeInRuntime = ACTIVE_ONSCREEN_PATHS.has(item.resolvedPath);
    }

    ingestFileIntoAccumulator(
      acc,
      {
        archive: item.archive,
        hashDecimal: item.hashDecimal,
        hashHex: item.hashHex,
        resolvedPath: item.resolvedPath,
        pathResolutionSource: item.pathResolutionSource,
        subtitleGroup: item.subtitleGroup,
        rawBytes: rawStat.size,
        rawSha256,
        jsonBytes: jsonStat.size,
        activeInRuntime,
      },
      parsedJson
    );
  }

  const generatedAt = new Date().toISOString();
  const model = finalizeInventoryModel(acc, { generatedAt, subtitleMapAudits });
  const reports = projectInventoryReports(model);

  fs.mkdirSync(targetOutDir, { recursive: true });
  for (const [filename, content] of Object.entries(reports)) {
    fs.writeFileSync(path.join(targetOutDir, filename), content, 'utf8');
  }

  console.log(
    `Inventory built: ${model.coverage.totalFiles} files, ` +
      `${model.totals.combinedActive.entryCount} active entries ` +
      `(${model.totals.combinedActive.uniqueTexts} exact unique texts) -> ${path.relative(projectRoot, targetOutDir)}`
  );

  return { model, outDir: targetOutDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  buildInventory()
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
