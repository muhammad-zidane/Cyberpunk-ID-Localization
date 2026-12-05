import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import {
  validateManifestReferences,
  validateFormattingTokens,
} from './lib/validation-rules.mjs';
import { checkBaselineFreshness } from './lib/baseline-freshness.mjs';

const __filename = fileURLToPath(import.meta.url);

function loadJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return { raw, data: JSON.parse(raw) };
}

function verifyEntryIdentity(entry, change) {
  const errors = [];
  if (change.primaryKey !== undefined && String(entry.primaryKey) !== String(change.primaryKey)) {
    errors.push(`primaryKey mismatch: expected ${change.primaryKey}, got ${entry.primaryKey}`);
  }
  if (change.secondaryKey !== undefined && String(entry.secondaryKey) !== String(change.secondaryKey)) {
    errors.push(`secondaryKey mismatch: expected ${change.secondaryKey}, got ${entry.secondaryKey}`);
  }
  if (change.stringId !== undefined && String(entry.stringId) !== String(change.stringId)) {
    errors.push(`stringId mismatch: expected ${change.stringId}, got ${entry.stringId}`);
  }
  return errors;
}

function compareNonTargetObjects(origObj, editObj, currentPath, allowedPaths, diffs) {
  if (origObj === editObj) return;
  if (
    origObj === null ||
    editObj === null ||
    typeof origObj !== 'object' ||
    typeof editObj !== 'object'
  ) {
    if (!allowedPaths.has(currentPath)) {
      diffs.push({ path: currentPath, before: origObj, after: editObj });
    }
    return;
  }

  if (Array.isArray(origObj) !== Array.isArray(editObj)) {
    diffs.push({ path: currentPath, beforeType: typeof origObj, afterType: typeof editObj });
    return;
  }

  if (Array.isArray(origObj)) {
    if (origObj.length !== editObj.length) {
      diffs.push({ path: `${currentPath}.length`, before: origObj.length, after: editObj.length });
      return;
    }
    for (let i = 0; i < origObj.length; i++) {
      compareNonTargetObjects(origObj[i], editObj[i], `${currentPath}[${i}]`, allowedPaths, diffs);
    }
    return;
  }

  const origKeys = Object.keys(origObj);
  const editKeys = Object.keys(editObj);
  if (origKeys.length !== editKeys.length || !origKeys.every((k, i) => k === editKeys[i])) {
    diffs.push({ path: `${currentPath}.$keys`, before: origKeys, after: editKeys });
    return;
  }
  for (const key of origKeys) {
    compareNonTargetObjects(origObj[key], editObj[key], `${currentPath}.${key}`, allowedPaths, diffs);
  }
}

export async function validatePoc(options = {}) {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const checkFreshness = options.checkFreshness ?? true;
  const checkLiveSources = options.checkLiveSources ?? true;
  const writeReport = options.writeReport ?? true;

  const cfg = options.cfg ?? loadPathsConfig({ requireGameRoot: false });
  const manifest =
    options.manifest ??
    JSON.parse(fs.readFileSync(path.resolve(projectRoot, cfg.pocChanges), 'utf8'));

  const origDir = path.resolve(projectRoot, cfg.workDirs.origJson);
  const editedDir = path.resolve(projectRoot, cfg.workDirs.editedJson);
  const reportsDir = path.resolve(projectRoot, cfg.workDirs.reports);
  if (writeReport) {
    fs.mkdirSync(reportsDir, { recursive: true });
  }

  const errors = [];
  const fileResults = [];
  const changeResults = [];

  const refCheck = validateManifestReferences(cfg, manifest);
  for (const err of refCheck.errors) {
    errors.push(err);
  }

  let freshnessResult = null;
  if (checkFreshness) {
    freshnessResult = await checkBaselineFreshness({
      cfg,
      reportsDir,
      origJsonDir: origDir,
      checkLiveSources,
    });
    if (!freshnessResult.passed) {
      for (const issue of freshnessResult.issues) {
        errors.push(`Freshness [${issue.status}] ${issue.code}: ${issue.message}`);
      }
    }
  }

  const changesBySample = new Map();
  if (Array.isArray(manifest?.changes)) {
    for (const ch of manifest.changes) {
      if (!ch || typeof ch !== 'object') continue;
      if (!changesBySample.has(ch.sampleId)) changesBySample.set(ch.sampleId, []);
      changesBySample.get(ch.sampleId).push(ch);
    }
  }

  for (const sample of cfg.sampleFiles ?? []) {
    const jsonRel = sample.relativePath + '.json';
    const origPath = path.join(origDir, jsonRel);
    const editPath = path.join(editedDir, jsonRel);

    if (!fs.existsSync(origPath)) {
      errors.push(`Missing orig-json file: ${origPath}`);
      continue;
    }
    if (!fs.existsSync(editPath)) {
      errors.push(`Missing edited-json file: ${editPath}`);
      continue;
    }

    const origParsed = loadJson(origPath);
    const editParsed = loadJson(editPath);

    if (editParsed.raw.includes('\uFFFD') && !origParsed.raw.includes('\uFFFD')) {
      errors.push(`UTF-8 replacement character (U+FFFD) detected in ${jsonRel}`);
    }

    const origEntries = origParsed.data?.Data?.RootChunk?.root?.Data?.entries;
    const editEntries = editParsed.data?.Data?.RootChunk?.root?.Data?.entries;

    if (!Array.isArray(origEntries) || !Array.isArray(editEntries)) {
      errors.push(`Invalid entries array in ${jsonRel}`);
      continue;
    }
    if (origEntries.length !== editEntries.length) {
      errors.push(
        `Entry count mismatch in ${jsonRel}: orig=${origEntries.length}, edited=${editEntries.length}`
      );
    }

    const sampleChanges = changesBySample.get(sample.id) ?? [];
    const allowedPaths = new Set();

    for (const ch of sampleChanges) {
      const origEntry = origEntries[ch.index];
      const editEntry = editEntries[ch.index];
      if (!origEntry || !editEntry) {
        errors.push(`Change #${ch.id} index ${ch.index} out of bounds in ${jsonRel}`);
        continue;
      }

      const idErrors = [
        ...verifyEntryIdentity(origEntry, ch),
        ...verifyEntryIdentity(editEntry, ch),
      ];
      for (const e of idErrors) errors.push(`Change #${ch.id}: ${e}`);

      const origVal = origEntry[ch.field];
      const editVal = editEntry[ch.field];
      if (origVal !== ch.expectedOld) {
        errors.push(
          `Change #${ch.id} expectedOld mismatch: expected "${ch.expectedOld}", got "${origVal}"`
        );
      }
      if (editVal !== ch.newValue) {
        errors.push(
          `Change #${ch.id} newValue mismatch: expected "${ch.newValue}", got "${editVal}"`
        );
      }
      if (typeof editVal !== 'string' || editVal.length === 0) {
        errors.push(`Change #${ch.id} newValue must be a non-empty string`);
      }

      const tokenCheck = validateFormattingTokens(ch.expectedOld, ch.newValue);
      for (const errMsg of tokenCheck.errors) {
        errors.push(`Change #${ch.id} ${errMsg}`);
      }

      allowedPaths.add(`$.Data.RootChunk.root.Data.entries[${ch.index}].${ch.field}`);
      changeResults.push({
        id: ch.id,
        sampleId: sample.id,
        index: ch.index,
        field: ch.field,
        richTagsPreserved: tokenCheck.richTagsPreserved,
        placeholdersPreserved: tokenCheck.placeholdersPreserved,
        stageCuesPreserved: tokenCheck.stageCuesPreserved,
        stageCueErrors: tokenCheck.stageCueErrors,
      });
    }

    const unintendedDiffs = [];
    compareNonTargetObjects(origParsed.data, editParsed.data, '$', allowedPaths, unintendedDiffs);
    if (unintendedDiffs.length > 0) {
      errors.push(`${jsonRel}: ${unintendedDiffs.length} unintended diff(s) outside manifest`);
    }

    fileResults.push({
      sampleId: sample.id,
      relativePath: sample.relativePath,
      entryCount: editEntries.length,
      checkedChanges: sampleChanges.length,
      unintendedDiffCount: unintendedDiffs.length,
    });
  }

  const totalManifestChanges = Array.isArray(manifest?.changes) ? manifest.changes.length : 0;
  if (changeResults.length !== totalManifestChanges) {
    errors.push(
      `Validated change count mismatch: validated=${changeResults.length}, manifest=${totalManifestChanges}`
    );
  }

  const report = {
    validatedAt: new Date().toISOString(),
    passed: errors.length === 0,
    totalSamples: cfg.sampleFiles?.length ?? 0,
    totalManifestChanges,
    validatedChanges: changeResults.length,
    errorCount: errors.length,
    freshness: freshnessResult
      ? {
          passed: freshnessResult.passed,
          status: freshnessResult.status,
          baselineCapturedAt: freshnessResult.baselineCapturedAt,
          extractedAt: freshnessResult.extractedAt,
          issueCount: freshnessResult.issues.length,
          issues: freshnessResult.issues,
        }
      : null,
    errors,
    files: fileResults,
    changes: changeResults,
  };

  if (writeReport) {
    const reportPath = path.join(reportsDir, 'validation.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  console.log(
    `Validation ${report.passed ? 'PASSED' : 'FAILED'}: ${report.validatedChanges}/${report.totalManifestChanges} manifest changes verified, errors=${report.errorCount}`
  );
  if (!report.passed) {
    for (const err of errors) console.error(`  ERROR: ${err}`);
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  validatePoc()
    .then((report) => {
      if (!report.passed) process.exit(1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
