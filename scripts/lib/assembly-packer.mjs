import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './load-config.mjs';
import { checkContextBaselineFreshness } from './context-baseline.mjs';
import { hashFileSha256 } from './baseline-freshness.mjs';
import { validateAgainstSchema } from './schema-validator.mjs';
import {
  acquireRunLock,
  releaseRunLock,
  appendJsonlChecked,
  appendAuditEvent,
  recoverJsonlLog,
  writeJsonAtomic,
  writeTextAtomic,
  sha256Upper,
  canonicalStringify,
} from './translation-storage.mjs';
import { resolveAssemblyPlan } from './assembly-resolver.mjs';
import { buildAssemblyMarkdownReport } from './assembly-report.mjs';
import {
  assertSafeAssemblyCleanTarget,
  assertSafeOutputDir,
  reconstructPatchedJsonFiles,
} from './assembly-reconstructor.mjs';

const WRAPPER_METADATA_PATHS = new Set([
  '$.Header.ExportedDateTime',
  '$.Header.ArchiveFileName',
]);

function normPath(p) {
  return String(p ?? '').replace(/\//g, '\\').toLowerCase();
}

function walkFilesRel(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) results.push(...walkFilesRel(full, baseDir));
    else if (ent.isFile()) results.push(path.relative(baseDir, full));
  }
  return results;
}

export function runWolvenKit(cliPath, args, cwd = PROJECT_ROOT) {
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

function strictDeepDiff(a, b, currentPath, diffs) {
  if (a === b) return;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    diffs.push({ path: currentPath, before: a, after: b });
    return;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    diffs.push({
      path: currentPath,
      before: Array.isArray(a) ? '[Array]' : '[Object]',
      after: Array.isArray(b) ? '[Array]' : '[Object]',
    });
    return;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      diffs.push({ path: `${currentPath}.length`, before: a.length, after: b.length });
      return;
    }
    for (let i = 0; i < a.length; i++) {
      strictDeepDiff(a[i], b[i], `${currentPath}[${i}]`, diffs);
    }
    return;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length || !keysA.every((k, i) => k === keysB[i])) {
    diffs.push({ path: `${currentPath}.$keys`, before: keysA, after: keysB });
    return;
  }
  for (const key of keysA) {
    strictDeepDiff(a[key], b[key], `${currentPath}.${key}`, diffs);
  }
}

/**
 * Chunked CR2W deserialization with checkpointing & 1-to-1 staging verification.
 */
export function deserializeJsonFilesToStaging({
  cliPath,
  files,
  jsonSourceField = 'editedJsonPath',
  stagingRoot,
  chunkWorkRoot,
  chunkSize = 200,
  checkpointPath = null,
  runId = 'asm',
  completedCheckpoints = null,
  simulateCrashAfterChunk = null,
  projectRoot = PROJECT_ROOT,
}) {
  const startMs = Date.now();
  const safeStaging = assertSafeAssemblyCleanTarget(stagingRoot, projectRoot);
  const safeChunkWork = assertSafeAssemblyCleanTarget(chunkWorkRoot, projectRoot);

  if (!completedCheckpoints || completedCheckpoints.size === 0) {
    fs.rmSync(safeStaging, { recursive: true, force: true });
  }
  fs.mkdirSync(safeStaging, { recursive: true });
  fs.rmSync(safeChunkWork, { recursive: true, force: true });
  fs.mkdirSync(safeChunkWork, { recursive: true });

  const byTarget = new Map();
  for (const f of files) {
    if (!byTarget.has(f.archiveTarget)) byTarget.set(f.archiveTarget, []);
    byTarget.get(f.archiveTarget).push(f);
  }

  let chunksExecuted = 0;
  let chunksSkippedCheckpoint = 0;

  try {
    for (const [archiveTarget, targetFiles] of [...byTarget.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const targetStagingDir = path.join(safeStaging, archiveTarget);
      fs.mkdirSync(targetStagingDir, { recursive: true });

      for (let i = 0; i < targetFiles.length; i += chunkSize) {
        const chunkIdx = Math.floor(i / chunkSize);
        const chunk = targetFiles.slice(i, i + chunkSize);
        const pkgId = `deser_${archiveTarget}_${chunkIdx}`;
        const pkgFp = sha256Upper(
          canonicalStringify(chunk.map((x) => `${x.depotPath}:${fs.statSync(x[jsonSourceField]).size}`))
        );

        const allPresent = chunk.every((f) => fs.existsSync(path.join(targetStagingDir, f.depotPath)));
        if (completedCheckpoints?.get(pkgId) === pkgFp && allPresent) {
          chunksSkippedCheckpoint++;
          continue;
        }

        if (simulateCrashAfterChunk !== null && chunksExecuted >= simulateCrashAfterChunk) {
          throw new Error(`SIMULATED_DESERIALIZE_CRASH after ${chunksExecuted} chunks`);
        }

        const chunkDir = path.join(safeChunkWork, `${archiveTarget}_${chunkIdx}`);
        fs.rmSync(chunkDir, { recursive: true, force: true });
        fs.mkdirSync(chunkDir, { recursive: true });

        for (const f of chunk) {
          const srcJson = f[jsonSourceField];
          const dstJson = path.join(chunkDir, `${f.depotPath}.json`);
          fs.mkdirSync(path.dirname(dstJson), { recursive: true });
          fs.copyFileSync(srcJson, dstJson);
        }

        runWolvenKit(cliPath, ['convert', 'deserialize', chunkDir], projectRoot);

        for (const f of chunk) {
          const expectedCr2w = path.join(chunkDir, f.depotPath);
          if (!fs.existsSync(expectedCr2w)) {
            // Fallback: single-file deserialize with explicit -o
            const singleOutDir = path.dirname(expectedCr2w);
            runWolvenKit(
              cliPath,
              ['convert', 'deserialize', path.join(chunkDir, `${f.depotPath}.json`), '-o', singleOutDir],
              projectRoot
            );
          }
          if (!fs.existsSync(expectedCr2w)) {
            throw new Error(`Deserialized CR2W missing for ${f.depotPath} at ${expectedCr2w}`);
          }
          const finalCr2w = path.join(targetStagingDir, f.depotPath);
          fs.mkdirSync(path.dirname(finalCr2w), { recursive: true });
          fs.renameSync(expectedCr2w, finalCr2w);
        }

        fs.rmSync(chunkDir, { recursive: true, force: true });
        chunksExecuted++;

        if (checkpointPath) {
          appendJsonlChecked(checkpointPath, {
            schemaVersion: '4b.1.0',
            runId,
            packageId: pkgId,
            packageFingerprint: pkgFp,
            state: 'completed',
            attempt: 1,
            errorClass: null,
            outputRecordCount: chunk.length,
            contentSha256: pkgFp,
            timestamp: new Date().toISOString(),
          });
        }
      }

      // Strict 1-to-1 staging completeness verification
      const stagedRel = walkFilesRel(targetStagingDir);
      const expectedSet = new Set(targetFiles.map((f) => normPath(f.depotPath)));
      const stagedSet = new Set(stagedRel.map((r) => normPath(r)));
      if (stagedRel.length !== targetFiles.length || expectedSet.size !== stagedSet.size) {
        throw new Error(
          `Staging completeness mismatch for "${archiveTarget}": staged=${stagedRel.length}, expected=${targetFiles.length}`
        );
      }
      for (const r of stagedRel) {
        if (!expectedSet.has(normPath(r)) || r.toLowerCase().endsWith('.json.json')) {
          throw new Error(`Unexpected or stray file in staging "${archiveTarget}": ${r}`);
        }
      }
    }
  } finally {
    fs.rmSync(safeChunkWork, { recursive: true, force: true });
  }

  return {
    chunksExecuted,
    chunksSkippedCheckpoint,
    elapsedMs: Math.max(1, Date.now() - startMs),
  };
}

/**
 * Rolls back an interrupted or failed publish transaction using its journal file.
 * If tx.state === 'committed', NEVER touches committed final archives; cleans up leftover temp/journal files only.
 */
export function rollbackPublishTransaction(txPath) {
  if (!fs.existsSync(txPath)) return { rolledBack: false, finalizedCommitted: false };
  const tx = JSON.parse(fs.readFileSync(txPath, 'utf8'));
  if (tx.state === 'committed') {
    for (const op of tx.operations ?? []) {
      if (op.stagedPath && fs.existsSync(op.stagedPath)) fs.rmSync(op.stagedPath, { force: true });
      if (op.backupPath && fs.existsSync(op.backupPath)) fs.rmSync(op.backupPath, { force: true });
    }
    fs.rmSync(txPath, { force: true });
    return { rolledBack: false, finalizedCommitted: true, buildId: tx.buildId };
  }

  for (const op of [...(tx.operations ?? [])].reverse()) {
    if (op.hadExisting && fs.existsSync(op.backupPath)) {
      if (fs.existsSync(op.finalPath)) fs.rmSync(op.finalPath, { force: true });
      fs.renameSync(op.backupPath, op.finalPath);
    } else if (!op.hadExisting && fs.existsSync(op.finalPath)) {
      // Newly created file without prior archive: only remove if we had already swapped it
      if (tx.state === 'backed_up' || tx.state === 'swapped') {
        fs.rmSync(op.finalPath, { force: true });
      }
    }
    if (fs.existsSync(op.stagedPath)) fs.rmSync(op.stagedPath, { force: true });
    if (fs.existsSync(op.backupPath)) fs.rmSync(op.backupPath, { force: true });
  }

  fs.rmSync(txPath, { force: true });
  return { rolledBack: true, finalizedCommitted: false, buildId: tx.buildId };
}

/**
 * Recovers any uncommitted publish transaction journals left by a previous hard crash,
 * and cleans up leftover backup/journal artifacts for already-committed transactions without altering final archives.
 */
export function recoverInterruptedPublishTransaction(outDir) {
  if (!fs.existsSync(outDir)) {
    return { recoveredCount: 0, recoveredTxIds: [], finalizedCommittedCount: 0, finalizedTxIds: [] };
  }
  const txFiles = fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith('.publish-tx.') && f.endsWith('.json'))
    .sort();
  const recoveredTxIds = [];
  const finalizedTxIds = [];
  for (const f of txFiles) {
    const txPath = path.join(outDir, f);
    const res = rollbackPublishTransaction(txPath);
    if (res.rolledBack) recoveredTxIds.push(res.buildId);
    else if (res.finalizedCommitted) finalizedTxIds.push(res.buildId);
  }
  return {
    recoveredCount: recoveredTxIds.length,
    recoveredTxIds,
    finalizedCommittedCount: finalizedTxIds.length,
    finalizedTxIds,
  };
}

/**
 * Crash-safe transactional atomic publish to outDir with automatic rollback on any pre-commit failure
 * and safe cleanup on pre-tx staging or post-commit failures.
 */
export function publishArchivesAtomically({
  stagedArchives,
  outDir,
  buildId,
  simulateCrashAt = null,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  recoverInterruptedPublishTransaction(outDir);

  const txPath = path.join(outDir, `.publish-tx.${buildId}.json`);
  const operations = [];

  try {
    for (let i = 0; i < stagedArchives.length; i++) {
      const item = stagedArchives[i];
      const finalPath = path.join(outDir, item.archiveFileName);
      const stagedPath = path.join(outDir, `${item.archiveFileName}.new.${buildId}.tmp`);
      const backupPath = path.join(outDir, `${item.archiveFileName}.bak.${buildId}.tmp`);

      // Copy + fsync into target directory so renameSync is strictly same-volume atomic
      const data = fs.readFileSync(item.builtArchivePath);
      const fd = fs.openSync(stagedPath, 'w');
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const stagedSha = crypto.createHash('sha256').update(data).digest('hex').toUpperCase();
      if (stagedSha !== item.sha256) {
        if (fs.existsSync(stagedPath)) fs.rmSync(stagedPath, { force: true });
        throw new Error(`Staged archive checksum mismatch for ${item.archiveFileName}`);
      }

      operations.push({
        archiveTarget: item.archiveTarget,
        archiveFileName: item.archiveFileName,
        finalPath,
        stagedPath,
        backupPath,
        hadExisting: fs.existsSync(finalPath),
      });

      if (simulateCrashAt === 'during_staging' && i === 0) {
        throw new Error('SIMULATED_PUBLISH_CRASH:during_staging');
      }
    }
  } catch (err) {
    for (const op of operations) {
      if (fs.existsSync(op.stagedPath)) fs.rmSync(op.stagedPath, { force: true });
    }
    throw err;
  }

  const tx = { buildId, state: 'staged', operations, updatedAt: new Date().toISOString() };
  writeJsonAtomic(txPath, tx);

  try {
    if (simulateCrashAt === 'after_stage') {
      throw new Error('SIMULATED_PUBLISH_CRASH:after_stage');
    }

    for (const op of operations) {
      if (op.hadExisting) {
        fs.renameSync(op.finalPath, op.backupPath);
      }
    }
    tx.state = 'backed_up';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    if (simulateCrashAt === 'after_backup_before_swap') {
      throw new Error('SIMULATED_PUBLISH_CRASH:after_backup_before_swap');
    }

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      fs.renameSync(op.stagedPath, op.finalPath);
      if (simulateCrashAt === 'mid_multi_archive_swap' && i === 0) {
        throw new Error('SIMULATED_PUBLISH_CRASH:mid_multi_archive_swap');
      }
    }
    tx.state = 'swapped';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    if (simulateCrashAt === 'after_swap_before_commit') {
      throw new Error('SIMULATED_PUBLISH_CRASH:after_swap_before_commit');
    }

    tx.state = 'committed';
    tx.updatedAt = new Date().toISOString();
    writeJsonAtomic(txPath, tx);

    if (simulateCrashAt === 'after_commit_before_cleanup') {
      throw new Error('SIMULATED_PUBLISH_CRASH:after_commit_before_cleanup');
    }

    for (const op of operations) {
      if (fs.existsSync(op.backupPath)) fs.rmSync(op.backupPath, { force: true });
    }
    fs.rmSync(txPath, { force: true });

    return {
      publishedCount: operations.length,
      paths: operations.map((o) => o.finalPath),
    };
  } catch (err) {
    if (tx.state !== 'committed') {
      rollbackPublishTransaction(txPath);
    }
    throw err;
  }
}

function unbundleAndSerializeTarget({
  cliPath,
  archivePath,
  expectedFiles,
  rawOutDir,
  jsonOutDir,
  projectRoot,
}) {
  fs.rmSync(rawOutDir, { recursive: true, force: true });
  fs.rmSync(jsonOutDir, { recursive: true, force: true });
  fs.mkdirSync(rawOutDir, { recursive: true });
  fs.mkdirSync(jsonOutDir, { recursive: true });

  const t0 = Date.now();
  runWolvenKit(cliPath, ['unbundle', archivePath, '-o', rawOutDir], projectRoot);
  const unbundleMs = Math.max(1, Date.now() - t0);

  const rawFiles = walkFilesRel(rawOutDir);
  const rawByNorm = new Map(rawFiles.map((r) => [normPath(r), r]));

  const matchedRawForExpected = [];
  const unmatchedRaw = new Set(rawFiles.map((r) => normPath(r)));

  for (const f of expectedFiles) {
    const depNorm = normPath(f.depotPath);
    let rawRel = null;
    if (rawByNorm.has(depNorm)) {
      rawRel = rawByNorm.get(depNorm);
    } else if (f.hashDecimal && rawByNorm.has(`${String(f.hashDecimal).toLowerCase()}.bin`)) {
      rawRel = rawByNorm.get(`${String(f.hashDecimal).toLowerCase()}.bin`);
    }
    if (!rawRel) {
      throw new Error(
        `Round-trip unbundle missing expected file "${f.depotPath}" (hash=${f.hashDecimal ?? 'n/a'}) in ${archivePath}`
      );
    }
    unmatchedRaw.delete(normPath(rawRel));
    matchedRawForExpected.push({ file: f, rawRel });
  }
  if (unmatchedRaw.size > 0) {
    throw new Error(`Round-trip unbundle found unexpected files in ${archivePath}: ${[...unmatchedRaw].join(', ')}`);
  }

  const t1 = Date.now();
  // Copy raw files into jsonOutDir mirror? No: run serialize directly in rawOutDir, move *.json to jsonOutDir
  const rawNormSet = new Set(rawFiles.map((r) => normPath(r)));
  runWolvenKit(cliPath, ['convert', 'serialize', rawOutDir], projectRoot);

  for (const rel of walkFilesRel(rawOutDir)) {
    if (rawNormSet.has(normPath(rel))) continue;
    const src = path.join(rawOutDir, rel);
    const dst = path.join(jsonOutDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
  }

  // Handle .bin CR2W files skipped by batch serialize (same technique as extract-inventory.mjs)
  const missingBinPairs = [];
  for (const item of matchedRawForExpected) {
    const expectedJson = path.join(jsonOutDir, `${item.rawRel}.json`);
    if (!fs.existsSync(expectedJson)) {
      missingBinPairs.push(item);
    }
  }
  if (missingBinPairs.length > 0) {
    const stageDir = path.join(jsonOutDir, '_bin_stage');
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      const staged = [];
      for (let i = 0; i < missingBinPairs.length; i++) {
        const item = missingBinPairs[i];
        const stem = path.basename(item.rawRel).replace(/\.bin$/i, '');
        const stagedName = `${String(i).padStart(6, '0')}_${stem}.json`;
        fs.copyFileSync(path.join(rawOutDir, item.rawRel), path.join(stageDir, stagedName));
        staged.push({ item, stagedJson: path.join(stageDir, `${stagedName}.json`) });
      }
      runWolvenKit(cliPath, ['convert', 'serialize', stageDir], projectRoot);
      for (const s of staged) {
        if (!fs.existsSync(s.stagedJson)) {
          throw new Error(`Failed to serialize numeric-hash CR2W ${s.item.rawRel}`);
        }
        const dst = path.join(jsonOutDir, `${s.item.rawRel}.json`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(s.stagedJson, dst);
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
  const serializeMs = Math.max(1, Date.now() - t1);

  const jsonPathByDepot = new Map();
  for (const item of matchedRawForExpected) {
    const jp = path.join(jsonOutDir, `${item.rawRel}.json`);
    if (!fs.existsSync(jp)) {
      throw new Error(`Round-trip serialized JSON missing at ${jp}`);
    }
    jsonPathByDepot.set(item.file.depotPath, jp);
  }

  return { unbundleMs, serializeMs, jsonPathByDepot };
}

/**
 * Verifies assembled archives via either 'full_archive' (3-tier with control.archive)
 * or 'per_file_direct' (direct orig $.Data vs roundtrip-edited $.Data across 100% of files).
 */
export function verifyArchiveRoundTrip({
  cliPath,
  reconstructedFiles,
  builtArchives,
  runDir,
  mode = 'full_archive',
  chunkSize = 200,
  projectRoot = PROJECT_ROOT,
}) {
  if (mode === 'skipped') {
    return {
      passed: true,
      mode: 'skipped',
      totalFilesVerified: 0,
      numericHashFilesVerified: 0,
      controlPayloadDiffs: 0,
      unexpectedControlVsEditedDiffs: 0,
      unexpectedPayloadDiffs: 0,
      matchedEdits: 0,
      controlBuildMs: 0,
      roundTripVerifyMs: 0,
      timings: {},
    };
  }

  const verifyStartMs = Date.now();
  const safeVerifyRoot = assertSafeAssemblyCleanTarget(path.join(runDir, 'v'), projectRoot);
  fs.rmSync(safeVerifyRoot, { recursive: true, force: true });
  fs.mkdirSync(safeVerifyRoot, { recursive: true });

  const filesByTarget = new Map();
  for (const f of reconstructedFiles) {
    if (!filesByTarget.has(f.archiveTarget)) filesByTarget.set(f.archiveTarget, []);
    filesByTarget.get(f.archiveTarget).push(f);
  }

  let controlBuildMs = 0;
  let controlArchiveBytes = 0;
  let unbundleMsTotal = 0;
  let serializeMsTotal = 0;
  let deepDiffMsTotal = 0;
  let controlPayloadDiffs = 0;
  let unexpectedControlVsEditedDiffs = 0;
  let unexpectedPayloadDiffs = 0;
  let matchedEdits = 0;
  let totalFilesVerified = 0;
  let numericHashFilesVerified = 0;

  for (const built of builtArchives) {
    if (built.fileCount === 0) continue;
    const targetFiles = filesByTarget.get(built.archiveTarget) ?? [];

    let controlJsonByDepot = null;
    if (mode === 'full_archive') {
      const ctrlStart = Date.now();
      const ctrlStaging = path.join(runDir, 'cs');
      const ctrlChunks = path.join(runDir, 'cc');
      const ctrlOutDir = path.join(safeVerifyRoot, 'ctrl_out', built.archiveTarget);
      fs.mkdirSync(ctrlOutDir, { recursive: true });

      deserializeJsonFilesToStaging({
        cliPath,
        files: targetFiles,
        jsonSourceField: 'controlJsonPath',
        stagingRoot: ctrlStaging,
        chunkWorkRoot: ctrlChunks,
        chunkSize,
        projectRoot,
      });

      const targetCtrlDir = path.join(ctrlStaging, built.archiveTarget);
      runWolvenKit(cliPath, ['pack', targetCtrlDir, '-o', ctrlOutDir], projectRoot);
      const ctrlPacked = path.join(ctrlOutDir, `${built.archiveTarget}.archive`);
      if (!fs.existsSync(ctrlPacked)) {
        throw new Error(`Control archive not created at ${ctrlPacked}`);
      }
      controlArchiveBytes += fs.statSync(ctrlPacked).size;
      controlBuildMs += Math.max(1, Date.now() - ctrlStart);

      const ctrlUnb = unbundleAndSerializeTarget({
        cliPath,
        archivePath: ctrlPacked,
        expectedFiles: targetFiles,
        rawOutDir: path.join(safeVerifyRoot, 'cr', built.archiveTarget),
        jsonOutDir: path.join(safeVerifyRoot, 'cj', built.archiveTarget),
        projectRoot,
      });
      unbundleMsTotal += ctrlUnb.unbundleMs;
      serializeMsTotal += ctrlUnb.serializeMs;
      controlJsonByDepot = ctrlUnb.jsonPathByDepot;
    }

    const editUnb = unbundleAndSerializeTarget({
      cliPath,
      archivePath: built.builtArchivePath,
      expectedFiles: targetFiles,
      rawOutDir: path.join(safeVerifyRoot, 'er', built.archiveTarget),
      jsonOutDir: path.join(safeVerifyRoot, 'ej', built.archiveTarget),
      projectRoot,
    });
    unbundleMsTotal += editUnb.unbundleMs;
    serializeMsTotal += editUnb.serializeMs;

    const diffStart = Date.now();
    for (const f of targetFiles) {
      totalFilesVerified++;
      if (f.isNumericHash) numericHashFilesVerified++;

      const origDoc = JSON.parse(fs.readFileSync(f.origJsonPath, 'utf8'));
      const editDoc = JSON.parse(fs.readFileSync(editUnb.jsonPathByDepot.get(f.depotPath), 'utf8'));

      const expectedByPath = new Map();
      for (const ed of f.edits) {
        expectedByPath.set(`$.Data.RootChunk.root.Data.entries[${ed.entryIndex}].${ed.field}`, ed);
      }

      if (mode === 'full_archive' && controlJsonByDepot) {
        const ctrlDoc = JSON.parse(fs.readFileSync(controlJsonByDepot.get(f.depotPath), 'utf8'));

        const origVsCtrl = [];
        strictDeepDiff(origDoc, ctrlDoc, '$', origVsCtrl);
        for (const d of origVsCtrl) {
          if (!WRAPPER_METADATA_PATHS.has(d.path)) controlPayloadDiffs++;
        }

        const ctrlVsEdit = [];
        strictDeepDiff(ctrlDoc, editDoc, '$', ctrlVsEdit);
        for (const d of ctrlVsEdit) {
          if (WRAPPER_METADATA_PATHS.has(d.path)) continue;
          const ed = expectedByPath.get(d.path);
          if (!ed || d.before !== ed.sourceText || d.after !== ed.newValue) {
            unexpectedControlVsEditedDiffs++;
          }
        }
      }

      const origVsEditData = [];
      strictDeepDiff(origDoc.Data, editDoc.Data, '$.Data', origVsEditData);
      let fileMatched = 0;
      for (const d of origVsEditData) {
        const ed = expectedByPath.get(d.path);
        if (ed && d.before === ed.sourceText && d.after === ed.newValue) {
          fileMatched++;
        } else {
          unexpectedPayloadDiffs++;
        }
      }
      if (fileMatched !== f.edits.length) {
        unexpectedPayloadDiffs += Math.abs(f.edits.length - fileMatched);
      }
      matchedEdits += fileMatched;
    }
    deepDiffMsTotal += Math.max(1, Date.now() - diffStart);
  }

  fs.rmSync(safeVerifyRoot, { recursive: true, force: true });

  const totalEditsExpected = reconstructedFiles.reduce((s, f) => s + f.edits.length, 0);
  const passed =
    controlPayloadDiffs === 0 &&
    unexpectedControlVsEditedDiffs === 0 &&
    unexpectedPayloadDiffs === 0 &&
    matchedEdits === totalEditsExpected;

  return {
    passed,
    mode,
    totalFilesVerified,
    numericHashFilesVerified,
    controlPayloadDiffs,
    unexpectedControlVsEditedDiffs,
    unexpectedPayloadDiffs,
    matchedEdits,
    controlBuildMs,
    controlArchiveBytes,
    roundTripVerifyMs: Math.max(1, Date.now() - verifyStartMs),
    timings: {
      unbundleMs: unbundleMsTotal,
      serializeMs: serializeMsTotal,
      deepDiffMs: deepDiffMsTotal,
    },
  };
}

/**
 * End-to-end Milestone 4C build orchestrator:
 * Lock -> Resolve -> Reconstruct -> Deserialize (chunked + checkpoint) -> Pack -> Round-Trip Verify -> Atomic Publish -> Post-Check.
 */
export async function executeAssemblyBuild({
  projectRoot = PROJECT_ROOT,
  policy = null,
  archiveMode = null,
  outDir = null,
  resumeBuildId = null,
  verifyMode = null, // 'full_archive' | 'per_file_direct' | 'skipped'
  checkLiveSources = true,
  strictGlossaryDrift = false,
  skipStale = false,
  allowPriorGlossary = false,
  simulateCrashAt = null,
  simulateDeserializeCrashAfterChunk = null,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const plan = await resolveAssemblyPlan({
    projectRoot: resolvedRoot,
    policy,
    archiveMode,
    buildId: resumeBuildId,
    dryRun: false,
    checkLiveSources,
    strictGlossaryDrift,
    skipStale,
    allowPriorGlossary,
  });

  const cfg = plan.cfg;
  const pipelineCfg = plan.pipelineCfg;
  const asmDirs = pipelineCfg.assembly.workDirs;
  const buildId = resumeBuildId ?? plan.manifestPreview.buildId;

  const targetOutDir = assertSafeOutputDir(
    outDir ? path.resolve(resolvedRoot, outDir) : path.resolve(resolvedRoot, cfg.distDir ?? 'dist'),
    cfg,
    resolvedRoot
  );

  const lockPath = path.resolve(resolvedRoot, asmDirs.assemblyRoot, 'assembly.lock');
  const auditPath = path.resolve(resolvedRoot, asmDirs.auditDir, 'audit-log.jsonl');
  const quarantineDir = path.resolve(resolvedRoot, asmDirs.quarantineDir);
  const runDir = assertSafeAssemblyCleanTarget(
    path.resolve(resolvedRoot, asmDirs.runsDir, buildId),
    resolvedRoot
  );
  const checkpointPath = path.join(runDir, 'checkpoints.jsonl');

  const cliPath = path.resolve(resolvedRoot, cfg.wolvenkitCli ?? 'tools/wolvenkit-cli/WolvenKit.CLI.exe');
  if (plan.filePlans.length > 0 && !fs.existsSync(cliPath)) {
    throw new Error(`WolvenKit.CLI not found at ${cliPath}`);
  }

  const effectiveVerifyMode =
    verifyMode ??
    (pipelineCfg.assembly.verifyRoundTripByDefault === false
      ? 'skipped'
      : (pipelineCfg.assembly.defaultVerifyMode ?? 'per_file_direct'));
  const chunkSize = pipelineCfg.assembly.deserializeChunkSize ?? 200;

  const lockRes = acquireRunLock(lockPath, { runId: buildId, command: 'assemble:build' });
  try {
    fs.mkdirSync(runDir, { recursive: true });
    appendAuditEvent(auditPath, {
      eventType: 'assembly_started',
      runId: buildId,
      detail: {
        policy: plan.manifestPreview.policy,
        archiveMode: plan.manifestPreview.archiveMode,
        verifyMode: effectiveVerifyMode,
        changedFiles: plan.filePlans.length,
        edits: plan.resolvedEdits.length,
      },
    });

    const cpRecov = recoverJsonlLog(checkpointPath, { quarantineDir });
    const completedCheckpoints = new Map();
    if (resumeBuildId) {
      for (const cp of cpRecov.records) {
        if (cp.state === 'completed') completedCheckpoints.set(cp.packageId, cp.packageFingerprint);
      }
    }

    const editedJsonDir = path.join(runDir, 'e');
    const controlJsonDir = effectiveVerifyMode === 'full_archive' ? path.join(runDir, 'c') : null;
    const stagingRoot = path.join(runDir, 's');
    const chunkWorkRoot = path.join(runDir, 'd');
    const tempOutDir = path.join(runDir, 'o');
    fs.rmSync(tempOutDir, { recursive: true, force: true });
    fs.mkdirSync(tempOutDir, { recursive: true });

    const recon = reconstructPatchedJsonFiles({
      plan,
      editedJsonDir,
      controlJsonDir,
      projectRoot: resolvedRoot,
    });

    let deserStats = { chunksExecuted: 0, chunksSkippedCheckpoint: 0, elapsedMs: 0 };
    const builtArchives = [];
    let modPackMs = 0;

    if (recon.reconstructedFiles.length > 0) {
      deserStats = deserializeJsonFilesToStaging({
        cliPath,
        files: recon.reconstructedFiles,
        jsonSourceField: 'editedJsonPath',
        stagingRoot,
        chunkWorkRoot,
        chunkSize,
        checkpointPath,
        runId: buildId,
        completedCheckpoints,
        simulateCrashAfterChunk: simulateDeserializeCrashAfterChunk,
        projectRoot: resolvedRoot,
      });

      const packStart = Date.now();
      for (const ao of plan.manifestPreview.archiveOutputs) {
        if (ao.fileCount === 0) continue;
        const targetStaging = path.join(stagingRoot, ao.archiveTarget);
        const packSubOut = path.join(tempOutDir, ao.archiveTarget);
        fs.mkdirSync(packSubOut, { recursive: true });

        runWolvenKit(cliPath, ['pack', targetStaging, '-o', packSubOut], resolvedRoot);
        const rawPacked = path.join(packSubOut, `${ao.archiveTarget}.archive`);
        if (!fs.existsSync(rawPacked)) {
          throw new Error(`Packed archive not produced at ${rawPacked}`);
        }
        const renamedPacked = path.join(tempOutDir, ao.archiveFileName);
        fs.rmSync(renamedPacked, { force: true });
        fs.renameSync(rawPacked, renamedPacked);

        const sha256 = await hashFileSha256(renamedPacked);
        const sizeBytes = fs.statSync(renamedPacked).size;
        builtArchives.push({
          archiveTarget: ao.archiveTarget,
          archiveFileName: ao.archiveFileName,
          fileCount: ao.fileCount,
          editCount: ao.editCount,
          builtArchivePath: renamedPacked,
          sha256,
          sizeBytes,
        });
      }
      modPackMs = Math.max(1, Date.now() - packStart);
    }

    const rtResult =
      builtArchives.length > 0
        ? verifyArchiveRoundTrip({
            cliPath,
            reconstructedFiles: recon.reconstructedFiles,
            builtArchives,
            runDir,
            mode: effectiveVerifyMode,
            chunkSize,
            projectRoot: resolvedRoot,
          })
        : {
            passed: true,
            mode: 'skipped',
            totalFilesVerified: 0,
            numericHashFilesVerified: 0,
            controlPayloadDiffs: 0,
            unexpectedControlVsEditedDiffs: 0,
            unexpectedPayloadDiffs: 0,
            matchedEdits: 0,
            controlBuildMs: 0,
            roundTripVerifyMs: 0,
          };

    if (!rtResult.passed) {
      throw new Error(
        `Round-trip verification FAILED: controlDiffs=${rtResult.controlPayloadDiffs}, unexpectedCtrlVsEdit=${rtResult.unexpectedControlVsEditedDiffs}, unexpectedPayload=${rtResult.unexpectedPayloadDiffs}, matchedEdits=${rtResult.matchedEdits}`
      );
    }

    if (builtArchives.length > 0) {
      publishArchivesAtomically({
        stagedArchives: builtArchives,
        outDir: targetOutDir,
        buildId,
        simulateCrashAt,
      });
    }

    // Post-build source baseline verification (proves game archives untouched)
    const postBaseline = await checkContextBaselineFreshness({
      cfg: plan.cfg,
      contextCfg: plan.contextCfg,
      projectRoot: resolvedRoot,
      checkLiveSources,
    });
    if (!postBaseline.passed) {
      throw new Error(`Post-build baseline check failed (status=${postBaseline.status})`);
    }

    const builtByTarget = new Map(builtArchives.map((b) => [b.archiveTarget, b]));
    const finalManifest = {
      ...plan.manifestPreview,
      status: 'completed',
      completedAt: new Date().toISOString(),
      archiveOutputs: plan.manifestPreview.archiveOutputs.map((ao) => {
        const b = builtByTarget.get(ao.archiveTarget);
        return b
          ? {
              ...ao,
              plannedPath: path.relative(resolvedRoot, path.join(targetOutDir, ao.archiveFileName)).replace(/\\/g, '/'),
              sha256: b.sha256,
              sizeBytes: b.sizeBytes,
            }
          : ao;
      }),
      roundTripVerification: {
        passed: rtResult.passed,
        mode: rtResult.mode,
        totalFilesVerified: rtResult.totalFilesVerified,
        controlPayloadDiffs: rtResult.controlPayloadDiffs,
        unexpectedControlVsEditedDiffs: rtResult.unexpectedControlVsEditedDiffs,
        unexpectedPayloadDiffs: rtResult.unexpectedPayloadDiffs,
        matchedEdits: rtResult.matchedEdits,
        controlBuildMs: rtResult.controlBuildMs,
        roundTripVerifyMs: rtResult.roundTripVerifyMs,
      },
    };

    const manifestSchema = JSON.parse(
      fs.readFileSync(path.join(resolvedRoot, 'schemas', 'assembly-manifest.schema.json'), 'utf8')
    );
    const mVal = validateAgainstSchema(manifestSchema, finalManifest);
    if (!mVal.passed) {
      throw new Error(`Final manifest schema validation failed: ${mVal.errors.join('; ')}`);
    }

    const reportsDir = path.resolve(resolvedRoot, asmDirs.reportsDir);
    writeJsonAtomic(path.join(reportsDir, 'assembly-manifest.json'), finalManifest);
    writeTextAtomic(
      path.join(reportsDir, 'assembly-report.md'),
      buildAssemblyMarkdownReport(finalManifest, {
        warnings: plan.warnings,
        roundTripDetails: rtResult,
      })
    );

    appendAuditEvent(auditPath, {
      eventType: 'archive_published',
      runId: buildId,
      detail: {
        archiveOutputs: finalManifest.archiveOutputs,
        roundTripVerification: finalManifest.roundTripVerification,
        deserStats,
        modPackMs,
      },
    });

    return {
      manifest: finalManifest,
      reconStats: { filesWritten: recon.filesWritten, totalEdits: recon.totalEdits, elapsedMs: recon.elapsedMs },
      deserStats,
      modPackMs,
      roundTripDetails: rtResult,
    };
  } catch (err) {
    appendAuditEvent(auditPath, {
      eventType: 'assembly_failed',
      runId: buildId,
      detail: { message: err.message },
    });
    throw err;
  } finally {
    if (lockRes.acquired) releaseRunLock(lockPath, buildId);
  }
}
