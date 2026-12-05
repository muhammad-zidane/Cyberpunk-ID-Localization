import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './load-config.mjs';
import { checkTier1TmIntegrity } from './tm-store.mjs';
import { sha256Upper } from './translation-storage.mjs';

const WINDOWS_SAFE_MAX_PATH = 245;

function normPath(p) {
  return String(p ?? '').replace(/\//g, '\\').toLowerCase();
}

function resolveCanonicalWithExistingAncestor(targetPath) {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) return fs.realpathSync(abs);
  const missingParts = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missingParts.unshift(path.basename(cur));
    cur = parent;
  }
  const baseReal = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(baseReal, ...missingParts);
}

/**
 * Validates that a clean/write target is strictly a subdirectory inside <projectRoot>/work/assembly
 * and never points to projectRoot, work/, work/assembly itself, or any outside directory.
 */
export function assertSafeAssemblyCleanTarget(targetDir, projectRoot = PROJECT_ROOT) {
  const canonicalProject = fs.existsSync(projectRoot)
    ? fs.realpathSync(projectRoot)
    : path.resolve(projectRoot);
  const workDir = path.resolve(canonicalProject, 'work');
  const allowedRoot = path.resolve(workDir, 'assembly');
  const canonicalAllowedRoot = resolveCanonicalWithExistingAncestor(allowedRoot);
  const canonicalTarget = resolveCanonicalWithExistingAncestor(targetDir);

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
      `Refusing out-of-scope assembly directory: ${canonicalTarget} (must be inside ${canonicalAllowedRoot})`
    );
  }
  return canonicalTarget;
}

/**
 * Hard guard refusing any output path inside gameRoot, modDir, work/inventory, or work/context.
 */
export function assertSafeOutputDir(outputDir, cfg, projectRoot = PROJECT_ROOT) {
  const canonicalOut = resolveCanonicalWithExistingAncestor(outputDir);
  const outLower = canonicalOut.toLowerCase();

  const isSameOrInside = (parentPath) => {
    if (!parentPath) return false;
    const p = resolveCanonicalWithExistingAncestor(parentPath);
    const rel = path.relative(p, canonicalOut);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  if (cfg?.gameRoot && isSameOrInside(cfg.gameRoot)) {
    throw new Error(`Refusing to write assembly output inside gameRoot (${cfg.gameRoot}): ${canonicalOut}`);
  }
  if (cfg?.modDir) {
    const absMod = path.isAbsolute(cfg.modDir)
      ? cfg.modDir
      : cfg?.gameRoot
        ? path.resolve(cfg.gameRoot, cfg.modDir)
        : null;
    if (absMod && isSameOrInside(absMod)) {
      throw new Error(`Refusing to write assembly output inside modDir (${absMod}): ${canonicalOut}`);
    }
  }

  const canonicalProject = fs.existsSync(projectRoot)
    ? fs.realpathSync(projectRoot)
    : path.resolve(projectRoot);
  for (const protectedSub of ['work/inventory', 'work/context']) {
    const p = path.resolve(canonicalProject, protectedSub);
    if (isSameOrInside(p)) {
      throw new Error(`Refusing to write assembly output inside read-only ${protectedSub}: ${outLower}`);
    }
  }

  return canonicalOut;
}

/**
 * Reconstructs sparse patched localization JSON files from read-only work/inventory/json/
 * into an isolated directory inside work/assembly/.
 */
export function reconstructPatchedJsonFiles({
  plan,
  editedJsonDir,
  controlJsonDir = null,
  projectRoot = PROJECT_ROOT,
}) {
  const startMs = Date.now();
  const safeEditedDir = assertSafeAssemblyCleanTarget(editedJsonDir, projectRoot);
  fs.rmSync(safeEditedDir, { recursive: true, force: true });
  fs.mkdirSync(safeEditedDir, { recursive: true });

  let safeControlDir = null;
  if (controlJsonDir) {
    safeControlDir = assertSafeAssemblyCleanTarget(controlJsonDir, projectRoot);
    fs.rmSync(safeControlDir, { recursive: true, force: true });
    fs.mkdirSync(safeControlDir, { recursive: true });
  }

  let filesWritten = 0;
  let totalEdits = 0;
  const reconstructedFiles = [];

  for (const fp of plan.filePlans) {
    const pair = plan.pairLookup.get(`${fp.archive}::${normPath(fp.depotPath)}`);
    if (!pair || !fs.existsSync(pair.absPath)) {
      throw new Error(`Source inventory JSON missing for ${fp.archive}::${fp.depotPath}`);
    }

    const rawContent = fs.readFileSync(pair.absPath, 'utf8');
    const doc = JSON.parse(rawContent);
    const rootType = doc?.Data?.RootChunk?.root?.Data?.$type;
    const entries = doc?.Data?.RootChunk?.root?.Data?.entries;

    if (
      (rootType !== 'localizationPersistenceOnScreenEntries' &&
        rootType !== 'localizationPersistenceSubtitleEntries') ||
      !Array.isArray(entries)
    ) {
      throw new Error(`Non-reconstructable JSON structure (${rootType}) in ${pair.absPath}`);
    }

    const origCount = entries.length;
    const isOnscreen = rootType === 'localizationPersistenceOnScreenEntries';
    const expectedEditedSlots = new Set();

    for (const ed of fp.edits) {
      const entry = entries[ed.entryIndex];
      if (!entry) {
        throw new Error(`Entry index ${ed.entryIndex} out of bounds in ${fp.depotPath}`);
      }
      const actualId = isOnscreen ? String(entry.primaryKey ?? '') : String(entry.stringId ?? '');
      if (actualId !== String(ed.entryId)) {
        throw new Error(
          `Entry ID mismatch at ${fp.depotPath}[${ed.entryIndex}]: got "${actualId}", expected "${ed.entryId}"`
        );
      }
      if (typeof entry[ed.field] !== 'string') {
        throw new Error(`Field ${ed.field} is not a string at ${fp.depotPath}[${ed.entryIndex}]`);
      }
      const actualSha = sha256Upper(entry[ed.field]);
      if (actualSha !== ed.expectedOldSha256) {
        throw new Error(
          `Source hash mismatch at ${fp.depotPath}[${ed.entryIndex}].${ed.field}: got ${actualSha}, expected ${ed.expectedOldSha256}`
        );
      }
      const tier1 = checkTier1TmIntegrity(entry[ed.field], ed.newValue);
      if (!tier1.passed) {
        throw new Error(
          `Tier 1 structural check failed during reconstruction at ${ed.entryKey}.${ed.field}: ${tier1.errors.join('; ')}`
        );
      }
      entry[ed.field] = ed.newValue;
      expectedEditedSlots.add(`${ed.entryIndex}::${ed.field}`);
      totalEdits++;
    }

    if (entries.length !== origCount || expectedEditedSlots.size !== fp.edits.length) {
      throw new Error(`Post-edit invariant check failed on ${fp.depotPath}`);
    }

    const dstPath = path.join(safeEditedDir, fp.archiveTarget, `${fp.depotPath}.json`);
    if (dstPath.length >= WINDOWS_SAFE_MAX_PATH) {
      throw new Error(
        `Windows MAX_PATH safety limit exceeded (${dstPath.length} >= ${WINDOWS_SAFE_MAX_PATH}): ${dstPath}`
      );
    }
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, JSON.stringify(doc, null, 2), 'utf8');
    filesWritten++;

    let ctrlPath = null;
    if (safeControlDir) {
      ctrlPath = path.join(safeControlDir, fp.archiveTarget, `${fp.depotPath}.json`);
      if (ctrlPath.length >= WINDOWS_SAFE_MAX_PATH) {
        throw new Error(
          `Windows MAX_PATH safety limit exceeded (${ctrlPath.length} >= ${WINDOWS_SAFE_MAX_PATH}): ${ctrlPath}`
        );
      }
      fs.mkdirSync(path.dirname(ctrlPath), { recursive: true });
      fs.writeFileSync(ctrlPath, rawContent, 'utf8');
    }

    reconstructedFiles.push({
      archive: fp.archive,
      archiveTarget: fp.archiveTarget,
      depotPath: fp.depotPath,
      isNumericHash: fp.isNumericHash,
      hashDecimal: fp.hashDecimal ?? null,
      origJsonPath: pair.absPath,
      editedJsonPath: dstPath,
      controlJsonPath: ctrlPath,
      edits: fp.edits,
    });
  }

  return {
    filesWritten,
    totalEdits,
    reconstructedFiles,
    elapsedMs: Math.max(1, Date.now() - startMs),
  };
}
