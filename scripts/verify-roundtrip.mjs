import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { validateManifestReferences } from './lib/validation-rules.mjs';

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

function runCli(cliPath, args) {
  return execFileSync(cliPath, args, {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function unbundleAndSerialize(cliPath, cfg, archivePath, rawOutDir, jsonOutDir) {
  fs.rmSync(rawOutDir, { recursive: true, force: true });
  fs.rmSync(jsonOutDir, { recursive: true, force: true });
  fs.mkdirSync(rawOutDir, { recursive: true });
  fs.mkdirSync(jsonOutDir, { recursive: true });

  // Full unbundle of ONLY the target archive (do NOT pass -gp, which causes WolvenKit.CLI 9.1.1 to unbundle all game archives when no filter is set)
  runCli(cliPath, ['unbundle', archivePath, '-o', rawOutDir]);

  const extractedRelPaths = walkFiles(rawOutDir).map((p) => path.normalize(p));
  const expectedRelPaths = cfg.sampleFiles.map((s) => path.normalize(s.relativePath));

  const extractedLower = new Set(extractedRelPaths.map((p) => p.toLowerCase()));
  const expectedLower = new Set(expectedRelPaths.map((p) => p.toLowerCase()));

  const missing = expectedRelPaths.filter((p) => !extractedLower.has(p.toLowerCase()));
  const extra = extractedRelPaths.filter((p) => !expectedLower.has(p.toLowerCase()));

  if (missing.length > 0 || extra.length > 0 || extractedRelPaths.length !== expectedRelPaths.length) {
    throw new Error(
      `Archive path mismatch for ${archivePath}: count=${extractedRelPaths.length} expected=${expectedRelPaths.length} missing=[${missing.join(', ')}] extra=[${extra.join(', ')}]`
    );
  }

  for (const sample of cfg.sampleFiles) {
    const rawFile = path.join(rawOutDir, sample.relativePath);
    const targetSubdir = path.join(jsonOutDir, path.dirname(sample.relativePath));
    fs.mkdirSync(targetSubdir, { recursive: true });
    runCli(cliPath, ['convert', 'serialize', rawFile, '-o', targetSubdir]);
    const expectedJson = path.join(targetSubdir, path.basename(sample.relativePath) + '.json');
    if (!fs.existsSync(expectedJson)) {
      throw new Error(`Serialized JSON missing at ${expectedJson}`);
    }
  }

  return extractedRelPaths;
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

const WRAPPER_METADATA_PATHS = new Set([
  '$.Header.ExportedDateTime',
  '$.Header.ArchiveFileName',
]);

function main() {
  const cfg = loadPathsConfig({ requireGameRoot: false });
  const manifest = loadJson(path.resolve(PROJECT_ROOT, cfg.pocChanges));
  const refCheck = validateManifestReferences(cfg, manifest);
  if (!refCheck.passed) {
    throw new Error(`Manifest reference validation failed:\n  ${refCheck.errors.join('\n  ')}`);
  }
  const cliPath = path.resolve(PROJECT_ROOT, cfg.wolvenkitCli);

  const origDir = path.resolve(PROJECT_ROOT, cfg.workDirs.origJson);
  const controlStaging = path.resolve(PROJECT_ROOT, cfg.workDirs.controlStaging);
  const controlArchive = path.join(path.dirname(path.dirname(controlStaging)), 'control.archive');
  const editedArchive = path.join(path.resolve(PROJECT_ROOT, cfg.distDir), cfg.pocArchiveName);

  const controlRawDir = path.resolve(PROJECT_ROOT, cfg.workDirs.roundtripControlRaw);
  const controlJsonDir = path.resolve(PROJECT_ROOT, cfg.workDirs.roundtripControlJson);
  const editedRawDir = path.resolve(PROJECT_ROOT, cfg.workDirs.roundtripEditedRaw);
  const editedJsonDir = path.resolve(PROJECT_ROOT, cfg.workDirs.roundtripEditedJson);
  const reportsDir = path.resolve(PROJECT_ROOT, cfg.workDirs.reports);
  fs.mkdirSync(reportsDir, { recursive: true });

  console.log('Unbundling & serializing Control archive...');
  const controlArchivePaths = unbundleAndSerialize(cliPath, cfg, controlArchive, controlRawDir, controlJsonDir);

  console.log('Unbundling & serializing Edited PoC archive...');
  const editedArchivePaths = unbundleAndSerialize(cliPath, cfg, editedArchive, editedRawDir, editedJsonDir);

  const changesBySample = new Map();
  for (const ch of manifest.changes) {
    if (!changesBySample.has(ch.sampleId)) changesBySample.set(ch.sampleId, []);
    changesBySample.get(ch.sampleId).push(ch);
  }

  let totalEntriesChecked = 0;
  let totalControlPayloadDiffs = 0;
  let totalUnexpectedControlVsEditedDiffs = 0;
  let totalUnexpectedOrigVsEditedPayloadDiffs = 0;
  let totalExpectedDiffsMatched = 0;

  const metadataWrapperDiffs = [];
  const matchedManifestDiffs = [];
  const unexpectedDiffSamples = [];
  const perFileResults = [];

  for (const sample of cfg.sampleFiles) {
    const jsonRel = sample.relativePath + '.json';
    const origDoc = loadJson(path.join(origDir, jsonRel));
    const ctrlDoc = loadJson(path.join(controlJsonDir, jsonRel));
    const editDoc = loadJson(path.join(editedJsonDir, jsonRel));

    const origEntries = origDoc?.Data?.RootChunk?.root?.Data?.entries;
    const editEntries = editDoc?.Data?.RootChunk?.root?.Data?.entries;
    if (!Array.isArray(origEntries) || !Array.isArray(editEntries)) {
      throw new Error(`Invalid entries array during round-trip verification for ${sample.relativePath}`);
    }
    totalEntriesChecked += origEntries.length;

    // 1. Comparison A: orig-json vs control-json (Zero-Edit Control)
    const origVsCtrlDiffs = [];
    strictDeepDiff(origDoc, ctrlDoc, '$', origVsCtrlDiffs);

    let fileControlPayloadDiffs = 0;
    for (const d of origVsCtrlDiffs) {
      if (WRAPPER_METADATA_PATHS.has(d.path)) {
        metadataWrapperDiffs.push({
          comparison: 'orig-vs-control',
          sampleId: sample.id,
          ...d,
        });
      } else {
        fileControlPayloadDiffs++;
        if (unexpectedDiffSamples.length < 25) {
          unexpectedDiffSamples.push({ comparison: 'orig-vs-control', sampleId: sample.id, ...d });
        }
      }
    }
    totalControlPayloadDiffs += fileControlPayloadDiffs;

    // Map approved manifest changes for this sample
    const sampleChanges = changesBySample.get(sample.id) ?? [];
    const expectedByPath = new Map();
    for (const ch of sampleChanges) {
      const targetPath = `$.Data.RootChunk.root.Data.entries[${ch.index}].${ch.field}`;
      expectedByPath.set(targetPath, ch);
    }

    // 2. Comparison B: control-json vs roundtrip-edited-json (Same-Serializer Baseline)
    const ctrlVsEditDiffs = [];
    strictDeepDiff(ctrlDoc, editDoc, '$', ctrlVsEditDiffs);

    let fileUnexpectedCtrlVsEdit = 0;
    let fileMatchedCtrlVsEdit = 0;
    for (const d of ctrlVsEditDiffs) {
      if (WRAPPER_METADATA_PATHS.has(d.path)) {
        metadataWrapperDiffs.push({
          comparison: 'control-vs-edited',
          sampleId: sample.id,
          ...d,
        });
      } else if (expectedByPath.has(d.path)) {
        const ch = expectedByPath.get(d.path);
        if (d.before === ch.expectedOld && d.after === ch.newValue) {
          fileMatchedCtrlVsEdit++;
        } else {
          fileUnexpectedCtrlVsEdit++;
          if (unexpectedDiffSamples.length < 25) {
            unexpectedDiffSamples.push({ comparison: 'control-vs-edited(valueMismatch)', sampleId: sample.id, ...d });
          }
        }
      } else {
        fileUnexpectedCtrlVsEdit++;
        if (unexpectedDiffSamples.length < 25) {
          unexpectedDiffSamples.push({ comparison: 'control-vs-edited', sampleId: sample.id, ...d });
        }
      }
    }
    totalUnexpectedControlVsEditedDiffs += fileUnexpectedCtrlVsEdit;

    // 3. Comparison C: orig-json $.Data vs roundtrip-edited-json $.Data (Source-to-Final Payload Proof)
    const origDataVsEditData = [];
    strictDeepDiff(origDoc.Data, editDoc.Data, '$.Data', origDataVsEditData);

    let fileUnexpectedPayload = 0;
    let fileMatchedOrigVsEdit = 0;
    for (const d of origDataVsEditData) {
      if (expectedByPath.has(d.path)) {
        const ch = expectedByPath.get(d.path);
        if (d.before === ch.expectedOld && d.after === ch.newValue) {
          fileMatchedOrigVsEdit++;
          matchedManifestDiffs.push({
            id: ch.id,
            sampleId: sample.id,
            relativePath: sample.relativePath,
            index: ch.index,
            field: ch.field,
            before: d.before,
            after: d.after,
          });
        } else {
          fileUnexpectedPayload++;
          if (unexpectedDiffSamples.length < 25) {
            unexpectedDiffSamples.push({ comparison: 'orig-vs-edited(valueMismatch)', sampleId: sample.id, ...d });
          }
        }
      } else {
        fileUnexpectedPayload++;
        if (unexpectedDiffSamples.length < 25) {
          unexpectedDiffSamples.push({ comparison: 'orig-vs-edited', sampleId: sample.id, ...d });
        }
      }
    }

    if (fileMatchedCtrlVsEdit !== sampleChanges.length || fileMatchedOrigVsEdit !== sampleChanges.length) {
      throw new Error(
        `Manifest match count mismatch for ${sample.id}: expected=${sampleChanges.length}, ctrlVsEdit=${fileMatchedCtrlVsEdit}, origVsEdit=${fileMatchedOrigVsEdit}`
      );
    }

    totalUnexpectedOrigVsEditedPayloadDiffs += fileUnexpectedPayload;
    totalExpectedDiffsMatched += fileMatchedOrigVsEdit;

    perFileResults.push({
      sampleId: sample.id,
      relativePath: sample.relativePath,
      entryCount: origEntries.length,
      expectedManifestChanges: sampleChanges.length,
      matchedManifestChanges: fileMatchedOrigVsEdit,
      controlPayloadDiffs: fileControlPayloadDiffs,
      unexpectedControlVsEditedDiffs: fileUnexpectedCtrlVsEdit,
      unexpectedPayloadDiffs: fileUnexpectedPayload,
    });
  }

  const passed =
    totalControlPayloadDiffs === 0 &&
    totalUnexpectedControlVsEditedDiffs === 0 &&
    totalUnexpectedOrigVsEditedPayloadDiffs === 0 &&
    totalExpectedDiffsMatched === manifest.changes.length;

  const report = {
    verifiedAt: new Date().toISOString(),
    passed,
    controlArchive: path.relative(PROJECT_ROOT, controlArchive),
    editedArchive: path.relative(PROJECT_ROOT, editedArchive),
    editedArchiveSizeBytes: fs.statSync(editedArchive).size,
    controlArchivePaths,
    editedArchivePaths,
    summary: {
      totalFilesChecked: cfg.sampleFiles.length,
      totalEntriesChecked,
      expectedDiffsTotal: manifest.changes.length,
      expectedDiffsMatched: totalExpectedDiffsMatched,
      controlPayloadDiffs: totalControlPayloadDiffs,
      unexpectedControlVsEditedDiffs: totalUnexpectedControlVsEditedDiffs,
      unexpectedPayloadDiffs: totalUnexpectedOrigVsEditedPayloadDiffs,
      metadataWrapperDiffCount: metadataWrapperDiffs.length,
    },
    perFileResults,
    matchedManifestDiffs,
    metadataWrapperDiffs,
    unexpectedDiffSamples,
  };

  const reportPath = path.join(reportsDir, 'roundtrip-diff.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log(`Round-trip verification ${passed ? 'PASSED' : 'FAILED'}:`);
  console.log(`  totalFilesChecked=${report.summary.totalFilesChecked}, totalEntriesChecked=${totalEntriesChecked}`);
  console.log(`  expectedDiffsMatched=${totalExpectedDiffsMatched}/${manifest.changes.length}`);
  console.log(`  controlPayloadDiffs=${totalControlPayloadDiffs}`);
  console.log(`  unexpectedControlVsEditedDiffs=${totalUnexpectedControlVsEditedDiffs}`);
  console.log(`  unexpectedPayloadDiffs=${totalUnexpectedOrigVsEditedPayloadDiffs}`);
  console.log(`  metadataWrapperDiffsRecorded=${metadataWrapperDiffs.length}`);
  console.log(`Report saved to ${path.relative(PROJECT_ROOT, reportPath)}`);

  if (!passed) process.exit(1);
}

main();
