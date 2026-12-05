import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { checkSourceBaselineOnly } from './lib/baseline-freshness.mjs';

const __filename = fileURLToPath(import.meta.url);
const MIN_FREE_DISK_BYTES = 500 * 1024 * 1024; // 500 MB

/**
 * Validates that a clean target is strictly a subdirectory inside <projectRoot>/work/inventory
 * and never points to projectRoot, work/, work/inventory itself, or an outside location.
 */
export function assertSafeInventoryCleanTarget(targetDir, projectRoot = PROJECT_ROOT) {
  const canonicalProject = fs.existsSync(projectRoot)
    ? fs.realpathSync(projectRoot)
    : path.resolve(projectRoot);
  const workDir = path.resolve(canonicalProject, 'work');
  const allowedRoot = path.resolve(workDir, 'inventory');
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
      `Refusing to clean protected directory: ${canonicalTarget} (must be a subdirectory inside ${canonicalAllowedRoot})`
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

function walkFilesRel(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesRel(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full));
    }
  }
  return results;
}

function normRel(p) {
  return path.normalize(String(p ?? '')).replace(/\//g, '\\').toLowerCase();
}

/**
 * Validates 1-to-1 completeness of raw and JSON files against archive entries,
 * reporting missing, unexpected, and duplicate paths explicitly.
 */
export function validateExtractionCompleteness({ expectedEntries, rawFiles, jsonFiles }) {
  const expectedNorms = expectedEntries.map((e) => normRel(e));
  const expectedSet = new Set(expectedNorms);

  const rawByNorm = new Map();
  const duplicateRawPaths = [];
  for (const rawRel of rawFiles) {
    const nr = normRel(rawRel);
    if (rawByNorm.has(nr)) {
      duplicateRawPaths.push(rawRel);
    } else {
      rawByNorm.set(nr, rawRel);
    }
  }

  const jsonByNorm = new Map();
  const duplicateJsonPaths = [];
  for (const jsonRel of jsonFiles) {
    const nj = normRel(jsonRel);
    if (jsonByNorm.has(nj)) {
      duplicateJsonPaths.push(jsonRel);
    } else {
      jsonByNorm.set(nj, jsonRel);
    }
  }

  const matchedRawNorms = new Set();
  const matchedJsonNorms = new Set();
  const missingRawPaths = [];
  const missingJsonPaths = [];
  const pairedEntries = [];

  for (let i = 0; i < expectedEntries.length; i++) {
    const rawEntry = expectedEntries[i];
    const normExp = expectedNorms[i];
    const isNumericHash = /^\d+$/.test(normExp);

    let matchedRawRel = null;
    if (rawByNorm.has(normExp)) {
      matchedRawRel = rawByNorm.get(normExp);
      matchedRawNorms.add(normExp);
    } else if (isNumericHash && rawByNorm.has(`${normExp}.bin`)) {
      matchedRawRel = rawByNorm.get(`${normExp}.bin`);
      matchedRawNorms.add(`${normExp}.bin`);
    }

    if (!matchedRawRel) {
      missingRawPaths.push(rawEntry);
      continue;
    }

    const expectedJsonNorm = normRel(`${matchedRawRel}.json`);
    let matchedJsonRel = null;
    if (jsonByNorm.has(expectedJsonNorm)) {
      matchedJsonRel = jsonByNorm.get(expectedJsonNorm);
      matchedJsonNorms.add(expectedJsonNorm);
    } else if (isNumericHash && jsonByNorm.has(`${normExp}.json`)) {
      matchedJsonRel = jsonByNorm.get(`${normExp}.json`);
      matchedJsonNorms.add(`${normExp}.json`);
    }

    if (!matchedJsonRel) {
      missingJsonPaths.push(`${matchedRawRel}.json`);
      continue;
    }

    pairedEntries.push({
      archiveEntry: rawEntry,
      isNumericHash,
      rawRelativePath: matchedRawRel,
      jsonRelativePath: matchedJsonRel,
    });
  }

  const unexpectedRawPaths = rawFiles.filter((r) => !matchedRawNorms.has(normRel(r)));
  const unexpectedJsonPaths = jsonFiles.filter((j) => !matchedJsonNorms.has(normRel(j)));

  const passed =
    missingRawPaths.length === 0 &&
    unexpectedRawPaths.length === 0 &&
    duplicateRawPaths.length === 0 &&
    missingJsonPaths.length === 0 &&
    unexpectedJsonPaths.length === 0 &&
    duplicateJsonPaths.length === 0 &&
    expectedSet.size === expectedEntries.length;

  return {
    passed,
    expectedCount: expectedEntries.length,
    rawCount: rawFiles.length,
    jsonCount: jsonFiles.length,
    missingRawPaths,
    unexpectedRawPaths,
    duplicateRawPaths,
    missingJsonPaths,
    unexpectedJsonPaths,
    duplicateJsonPaths,
    pairedEntries,
  };
}

function runCli(cliPath, args, cwd = PROJECT_ROOT) {
  const isNodeScript = cliPath.toLowerCase().endsWith('.mjs');
  const bin = isNodeScript ? process.execPath : cliPath;
  const fullArgs = isNodeScript ? [cliPath, ...args] : args;
  return execFileSync(bin, fullArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listArchiveEntries(cliPath, archivePath, cwd = PROJECT_ROOT) {
  const out = runCli(cliPath, ['archive', archivePath, '-l'], cwd);
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('['));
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

export async function extractInventory({ forceClean = false, projectRoot = PROJECT_ROOT } = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const cfg = loadPathsConfig({ projectRoot: resolvedRoot });
  const reportsDir = path.resolve(resolvedRoot, cfg.workDirs.reports);
  const rawRoot = path.resolve(resolvedRoot, cfg.workDirs.inventoryRaw);
  const jsonRoot = path.resolve(resolvedRoot, cfg.workDirs.inventoryJson);
  const manifestPath = path.join(reportsDir, 'inventory-extraction.json');

  // 1. Source baseline check (read-only)
  const baselineCheck = await checkSourceBaselineOnly({
    cfg,
    reportsDir,
    checkLiveSources: true,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Source baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  const cliPath = path.resolve(resolvedRoot, cfg.wolvenkitCli);
  if (!fs.existsSync(cliPath)) {
    throw new Error(`WolvenKit.CLI not found at ${cliPath}`);
  }

  // 2. Non-overwrite protection & safe --force-clean
  if (isNonEmptyDir(rawRoot) || isNonEmptyDir(jsonRoot)) {
    if (!forceClean) {
      throw new Error(
        `Inventory directories are already populated (${cfg.workDirs.inventoryRaw} / ${cfg.workDirs.inventoryJson}). ` +
          'Will NOT automatically overwrite or delete existing extraction. ' +
          'Run "npm run inventory:build" to reuse existing extraction, or pass "--force-clean" to re-extract.'
      );
    }
    const safeRaw = assertSafeInventoryCleanTarget(rawRoot, resolvedRoot);
    const safeJson = assertSafeInventoryCleanTarget(jsonRoot, resolvedRoot);
    fs.rmSync(safeRaw, { recursive: true, force: true });
    fs.rmSync(safeJson, { recursive: true, force: true });
  }

  // Validate extraction targets even before directory creation
  assertSafeInventoryCleanTarget(rawRoot, resolvedRoot);
  assertSafeInventoryCleanTarget(jsonRoot, resolvedRoot);

  // 3. Free disk space check (>= 500 MB)
  fs.mkdirSync(reportsDir, { recursive: true });
  const freeBytes = getFreeDiskBytes(reportsDir);
  if (freeBytes < MIN_FREE_DISK_BYTES) {
    throw new Error(
      `Insufficient free disk space: ${(freeBytes / 1048576).toFixed(1)} MB available, require at least ${(MIN_FREE_DISK_BYTES / 1048576).toFixed(0)} MB.`
    );
  }

  const cliVersion = runCli(cliPath, ['--version'], resolvedRoot).trim();
  const startedAt = new Date().toISOString();

  const extractionManifest = {
    status: 'in_progress',
    startedAt,
    completedAt: null,
    baselineCapturedAt: baselineCheck.baseline.capturedAt,
    wolvenkitVersion: cliVersion,
    sourceArchives: baselineCheck.liveArchives,
    completedStages: [],
    archives: {},
    errors: [],
  };
  fs.writeFileSync(manifestPath, JSON.stringify(extractionManifest, null, 2) + '\n', 'utf8');

  fs.mkdirSync(rawRoot, { recursive: true });
  fs.mkdirSync(jsonRoot, { recursive: true });

  try {
    for (const [archKey, archPath] of Object.entries(cfg.sourceArchives)) {
      console.log(`\n[${archKey}] Listing archive entries: ${archPath}`);
      const expectedEntries = listArchiveEntries(cliPath, archPath, resolvedRoot);
      console.log(`[${archKey}] Archive entries listed: ${expectedEntries.length}`);

      const archRawDir = path.join(rawRoot, archKey);
      const archJsonDir = path.join(jsonRoot, archKey);
      fs.mkdirSync(archRawDir, { recursive: true });
      fs.mkdirSync(archJsonDir, { recursive: true });

      console.log(`[${archKey}] Unbundling archive (single archive, no -gp)...`);
      runCli(cliPath, ['unbundle', archPath, '-o', archRawDir], resolvedRoot);
      extractionManifest.completedStages.push(`${archKey}:unbundle`);

      // Snapshot raw files BEFORE serializing so we know exact raw paths vs generated *.json files
      const rawFiles = walkFilesRel(archRawDir);
      const rawNormSet = new Set(rawFiles.map((r) => normRel(r)));

      console.log(`[${archKey}] Serializing CR2W -> JSON (preserving directory tree)...`);
      // Omitting -o writes <file>.json alongside each CR2W inside archRawDir instead of flattening into one folder
      runCli(cliPath, ['convert', 'serialize', archRawDir], resolvedRoot);

      // Move generated JSON files into archJsonDir while preserving exact directory structure
      const allAfterSerialize = walkFilesRel(archRawDir);
      for (const rel of allAfterSerialize) {
        if (rawNormSet.has(normRel(rel))) continue;
        const srcJson = path.join(archRawDir, rel);
        const dstJson = path.join(archJsonDir, rel);
        fs.mkdirSync(path.dirname(dstJson), { recursive: true });
        fs.renameSync(srcJson, dstJson);
      }

      let rawFilesAfter = walkFilesRel(archRawDir);
      let jsonFiles = walkFilesRel(archJsonDir);
      let check = validateExtractionCompleteness({
        expectedEntries,
        rawFiles: rawFilesAfter,
        jsonFiles,
      });

      if (check.missingJsonPaths.length > 0) {
        console.log(
          `[${archKey}] Batch serialize missed ${check.missingJsonPaths.length} file(s) (e.g. .bin CR2W); serializing via temporary .json extension staging...`
        );
        const tempStageDir = path.join(archJsonDir, '_bin_serialize_stage');
        fs.rmSync(tempStageDir, { recursive: true, force: true });
        fs.mkdirSync(tempStageDir, { recursive: true });
        try {
          const jsonNormSet = new Set(jsonFiles.map((j) => normRel(j)));
          const stagedPairs = [];
          for (const rawRel of rawFilesAfter) {
            if (!jsonNormSet.has(normRel(`${rawRel}.json`))) {
              const baseStem = path.basename(rawRel).replace(/\.bin$/i, '');
              const stagedRawName = `${String(stagedPairs.length).padStart(6, '0')}_${baseStem}.json`;
              const stagedRawPath = path.join(tempStageDir, stagedRawName);
              fs.copyFileSync(path.join(archRawDir, rawRel), stagedRawPath);
              stagedPairs.push({
                rawRel,
                stagedJsonPath: path.join(tempStageDir, `${stagedRawName}.json`),
              });
            }
          }

          runCli(cliPath, ['convert', 'serialize', tempStageDir], resolvedRoot);

          for (const pair of stagedPairs) {
            if (fs.existsSync(pair.stagedJsonPath)) {
              const dstJson = path.join(archJsonDir, `${pair.rawRel}.json`);
              fs.mkdirSync(path.dirname(dstJson), { recursive: true });
              fs.renameSync(pair.stagedJsonPath, dstJson);
            }
          }
        } finally {
          fs.rmSync(tempStageDir, { recursive: true, force: true });
        }

        rawFilesAfter = walkFilesRel(archRawDir);
        jsonFiles = walkFilesRel(archJsonDir);
        check = validateExtractionCompleteness({
          expectedEntries,
          rawFiles: rawFilesAfter,
          jsonFiles,
        });
      }

      extractionManifest.archives[archKey] = {
        archivePath: archPath,
        passed: check.passed,
        expectedCount: check.expectedCount,
        rawCount: check.rawCount,
        jsonCount: check.jsonCount,
        missingRawPaths: check.missingRawPaths,
        unexpectedRawPaths: check.unexpectedRawPaths,
        duplicateRawPaths: check.duplicateRawPaths,
        missingJsonPaths: check.missingJsonPaths,
        unexpectedJsonPaths: check.unexpectedJsonPaths,
        duplicateJsonPaths: check.duplicateJsonPaths,
        pairedEntries: check.pairedEntries,
      };

      if (!check.passed) {
        throw new Error(
          `Completeness check failed for "${archKey}": ` +
            `missingRaw=${check.missingRawPaths.length}, unexpectedRaw=${check.unexpectedRawPaths.length}, dupRaw=${check.duplicateRawPaths.length}, ` +
            `missingJson=${check.missingJsonPaths.length}, unexpectedJson=${check.unexpectedJsonPaths.length}, dupJson=${check.duplicateJsonPaths.length}`
        );
      }

      extractionManifest.completedStages.push(`${archKey}:serialize`);
      console.log(
        `[${archKey}] Verified 100% completeness (${check.pairedEntries.length}/${check.expectedCount} paired raw+JSON files).`
      );
    }

    extractionManifest.status = 'completed';
    extractionManifest.completedAt = new Date().toISOString();
    fs.writeFileSync(manifestPath, JSON.stringify(extractionManifest, null, 2) + '\n', 'utf8');
    console.log(`\nFull inventory extraction completed -> ${path.relative(resolvedRoot, manifestPath)}`);
    return extractionManifest;
  } catch (err) {
    extractionManifest.status = 'failed_partial';
    extractionManifest.completedAt = new Date().toISOString();
    extractionManifest.errors.push(err.message);
    fs.writeFileSync(manifestPath, JSON.stringify(extractionManifest, null, 2) + '\n', 'utf8');
    throw err;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let forceClean = false;
  let projectRoot = PROJECT_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force-clean') {
      forceClean = true;
    } else if (arg === '--project-root') {
      if (!argv[i + 1]) {
        throw new Error('Missing value after --project-root');
      }
      projectRoot = argv[++i];
    } else if (arg.startsWith('--project-root=')) {
      projectRoot = arg.slice('--project-root='.length);
      if (!projectRoot) {
        throw new Error('Empty value for --project-root=');
      }
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  await extractInventory({ forceClean, projectRoot });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
