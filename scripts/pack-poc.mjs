import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { validateManifestReferences } from './lib/validation-rules.mjs';
import { checkBaselineFreshness } from './lib/baseline-freshness.mjs';
import { validatePoc } from './validate.mjs';

const __filename = fileURLToPath(import.meta.url);

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function walkFiles(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full));
    }
  }
  return results;
}

function runCli(cliPath, args, projectRoot = PROJECT_ROOT) {
  return execFileSync(cliPath, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function applyApprovedEdits(cfg, manifest, projectRoot = PROJECT_ROOT) {
  const refCheck = validateManifestReferences(cfg, manifest);
  if (!refCheck.passed) {
    throw new Error(`Manifest reference validation failed:\n  ${refCheck.errors.join('\n  ')}`);
  }

  const origDir = path.resolve(projectRoot, cfg.workDirs.origJson);
  const editedDir = path.resolve(projectRoot, cfg.workDirs.editedJson);

  fs.rmSync(editedDir, { recursive: true, force: true });
  fs.mkdirSync(editedDir, { recursive: true });

  const changesBySample = new Map();
  for (const ch of manifest.changes) {
    if (!changesBySample.has(ch.sampleId)) changesBySample.set(ch.sampleId, []);
    changesBySample.get(ch.sampleId).push(ch);
  }

  let appliedCount = 0;

  for (const sample of cfg.sampleFiles) {
    const jsonRel = sample.relativePath + '.json';
    const srcPath = path.join(origDir, jsonRel);
    const dstPath = path.join(editedDir, jsonRel);

    if (!fs.existsSync(srcPath)) {
      throw new Error(`Original JSON missing: ${srcPath}`);
    }

    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const parsed = loadJson(srcPath);
    const entries = parsed?.Data?.RootChunk?.root?.Data?.entries;
    if (!Array.isArray(entries)) {
      throw new Error(`Invalid entries array in ${srcPath}`);
    }

    const sampleChanges = changesBySample.get(sample.id) ?? [];
    for (const ch of sampleChanges) {
      const entry = entries[ch.index];
      if (!entry) {
        throw new Error(`Change #${ch.id}: index ${ch.index} out of bounds in ${sample.relativePath}`);
      }
      if (ch.primaryKey !== undefined && String(entry.primaryKey) !== String(ch.primaryKey)) {
        throw new Error(`Change #${ch.id}: primaryKey mismatch (${entry.primaryKey} !== ${ch.primaryKey})`);
      }
      if (ch.secondaryKey !== undefined && String(entry.secondaryKey) !== String(ch.secondaryKey)) {
        throw new Error(`Change #${ch.id}: secondaryKey mismatch (${entry.secondaryKey} !== ${ch.secondaryKey})`);
      }
      if (ch.stringId !== undefined && String(entry.stringId) !== String(ch.stringId)) {
        throw new Error(`Change #${ch.id}: stringId mismatch (${entry.stringId} !== ${ch.stringId})`);
      }
      if (entry[ch.field] !== ch.expectedOld) {
        throw new Error(
          `Change #${ch.id}: expectedOld mismatch at ${sample.relativePath}[${ch.index}].${ch.field}: "${entry[ch.field]}" !== "${ch.expectedOld}"`
        );
      }
      entry[ch.field] = ch.newValue;
      appliedCount++;
    }

    fs.writeFileSync(dstPath, JSON.stringify(parsed, null, 2), 'utf8');
  }

  if (appliedCount !== manifest.changes.length) {
    throw new Error(
      `Applied edit count mismatch: applied=${appliedCount}, manifest=${manifest.changes.length}`
    );
  }

  console.log(`Applied ${appliedCount} approved edits into ${cfg.workDirs.editedJson}`);
  return appliedCount;
}

function buildArchiveFromJson(cliPath, cfg, sourceJsonDir, stagingDir, outDir, archiveFileName, projectRoot) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const targetArchive = path.join(outDir, archiveFileName);
  fs.rmSync(targetArchive, { force: true });

  for (const sample of cfg.sampleFiles) {
    const jsonFile = path.join(sourceJsonDir, sample.relativePath + '.json');
    if (!fs.existsSync(jsonFile)) {
      throw new Error(`JSON source missing for deserialize: ${jsonFile}`);
    }
    const stagingSubdir = path.join(stagingDir, path.dirname(sample.relativePath));
    fs.mkdirSync(stagingSubdir, { recursive: true });

    runCli(cliPath, ['convert', 'deserialize', jsonFile, '-o', stagingSubdir], projectRoot);

    const expectedCr2w = path.join(stagingSubdir, path.basename(sample.relativePath));
    if (!fs.existsSync(expectedCr2w)) {
      throw new Error(`Deserialized CR2W file not created at ${expectedCr2w}`);
    }
  }

  const stagedFiles = walkFiles(stagingDir);
  const expectedSet = new Set(
    cfg.sampleFiles.map((s) => path.normalize(s.relativePath).toLowerCase())
  );
  if (stagedFiles.length !== cfg.sampleFiles.length) {
    throw new Error(
      `Expected ${cfg.sampleFiles.length} staged CR2W files, found ${stagedFiles.length}: ${stagedFiles.join(', ')}`
    );
  }
  for (const rel of stagedFiles) {
    if (!expectedSet.has(path.normalize(rel).toLowerCase())) {
      throw new Error(`Unexpected file in staging directory: ${rel}`);
    }
  }

  runCli(cliPath, ['pack', stagingDir, '-o', outDir], projectRoot);

  if (!fs.existsSync(targetArchive)) {
    throw new Error(`Packed archive not found at ${targetArchive}`);
  }
  const sizeBytes = fs.statSync(targetArchive).size;
  if (sizeBytes <= 0) {
    throw new Error(`Packed archive is empty: ${targetArchive}`);
  }
  return { archivePath: targetArchive, sizeBytes };
}

export async function runPackPrechecks(cfg, manifest, projectRoot = PROJECT_ROOT, checkLiveSources = true) {
  const refCheck = validateManifestReferences(cfg, manifest);
  if (!refCheck.passed) {
    throw new Error(`Pre-pack manifest check failed:\n  ${refCheck.errors.join('\n  ')}`);
  }

  const reportsDir = path.resolve(projectRoot, cfg.workDirs.reports);
  const origJsonDir = path.resolve(projectRoot, cfg.workDirs.origJson);
  const freshness = await checkBaselineFreshness({
    cfg,
    reportsDir,
    origJsonDir,
    checkLiveSources,
  });
  if (!freshness.passed) {
    const detail = freshness.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Pre-pack baseline freshness check failed (status=${freshness.status}):\n  ${detail}`);
  }
  return freshness;
}

async function main() {
  const cfg = loadPathsConfig({ requireGameRoot: false });
  const manifest = loadJson(path.resolve(PROJECT_ROOT, cfg.pocChanges));

  // Pre-pack fail-fast gate BEFORE applying edits or invoking WolvenKit.CLI
  await runPackPrechecks(cfg, manifest, PROJECT_ROOT, true);

  const cliPath = path.resolve(PROJECT_ROOT, cfg.wolvenkitCli);
  if (!fs.existsSync(cliPath)) {
    throw new Error(`WolvenKit.CLI not found at ${cliPath}`);
  }

  // Step A: Apply approved edits to work/sample/edited-json
  applyApprovedEdits(cfg, manifest, PROJECT_ROOT);

  // Step B: Validate edited JSON (includes sampleId, stage cues, formatting, freshness)
  const valReport = await validatePoc({ cfg, manifest, projectRoot: PROJECT_ROOT });
  if (!valReport.passed) {
    throw new Error(`Validation failed with ${valReport.errorCount} error(s). Aborting pack.`);
  }

  // Step C: Build Control (zero-edit) archive
  console.log('Packing Control (zero-edit) archive...');
  const controlStaging = path.resolve(PROJECT_ROOT, cfg.workDirs.controlStaging);
  const controlOutDir = path.dirname(path.dirname(controlStaging)); // work/roundtrip
  const controlArchive = buildArchiveFromJson(
    cliPath,
    cfg,
    path.resolve(PROJECT_ROOT, cfg.workDirs.origJson),
    controlStaging,
    controlOutDir,
    'control.archive',
    PROJECT_ROOT
  );
  console.log(`  Built ${path.relative(PROJECT_ROOT, controlArchive.archivePath)} (${controlArchive.sizeBytes} bytes)`);

  // Step D: Build Edited PoC archive
  console.log('Packing Edited PoC archive...');
  const pocStaging = path.resolve(PROJECT_ROOT, cfg.workDirs.pocStaging);
  const distDir = path.resolve(PROJECT_ROOT, cfg.distDir);
  const pocArchive = buildArchiveFromJson(
    cliPath,
    cfg,
    path.resolve(PROJECT_ROOT, cfg.workDirs.editedJson),
    pocStaging,
    distDir,
    cfg.pocArchiveName,
    PROJECT_ROOT
  );
  console.log(`  Built ${path.relative(PROJECT_ROOT, pocArchive.archivePath)} (${pocArchive.sizeBytes} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
