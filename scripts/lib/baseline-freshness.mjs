import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function normalizeFsPath(p) {
  return path.normalize(String(p ?? '')).toLowerCase();
}

export function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()));
  });
}

function readHashCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) return { v: 1, entries: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed && parsed.v === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // corrupt cache -> rebuild
  }
  return { v: 1, entries: {} };
}

function writeHashCache(cachePath, cache) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, cachePath);
  } catch {
    // best effort; next check recomputes
  }
}

export function isForcedFullHashVerify(env = process.env) {
  const raw = String(env.FORCE_FULL_HASH_VERIFY ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

const DEFAULT_HASH_CACHE_MAX_AGE_DAYS = 7;

function resolveMaxHashCacheAgeDays(explicit) {
  const raw = explicit ?? process.env.HASH_CACHE_MAX_AGE_DAYS;
  if (raw === null || raw === undefined || raw === '') return DEFAULT_HASH_CACHE_MAX_AGE_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) ? n : DEFAULT_HASH_CACHE_MAX_AGE_DAYS;
}

/**
 * Content hash with a stat-keyed (path + size + mtimeMs) persistent cache.
 * Unchanged large archives reuse the previously verified SHA-256 instead of
 * being re-read from disk on every pipeline chunk; any size/mtime change
 * forces a fresh hash and therefore still fails closed on stale sources.
 *
 * Set `forceRehash` (or FORCE_FULL_HASH_VERIFY=1) to bypass cache hits for a
 * full verification; `verifiedAt` records the last fresh hash time and old
 * entries emit a warning when `warnings` is provided.
 */
export async function hashFileSha256Cached(
  filePath,
  { cachePath = null, forceRehash = false, warnings = null, maxAgeDays = null } = {}
) {
  const stat = fs.statSync(filePath);
  const key = normalizeFsPath(filePath);
  const force = forceRehash || isForcedFullHashVerify();
  const cache = readHashCache(cachePath);
  const hit = cache.entries[key];
  if (
    !force &&
    hit &&
    hit.sizeBytes === stat.size &&
    hit.mtimeMs === stat.mtimeMs &&
    typeof hit.sha256 === 'string'
  ) {
    if (Array.isArray(warnings)) {
      const maxDays = resolveMaxHashCacheAgeDays(maxAgeDays);
      if (maxDays > 0) {
        const verifiedMs = typeof hit.verifiedAt === 'string' ? Date.parse(hit.verifiedAt) : NaN;
        if (!Number.isFinite(verifiedMs)) {
          warnings.push(
            `Hash cache entry for ${filePath} has no verifiedAt timestamp; run a full verification (--rehash or delete ${cachePath}) to refresh it.`
          );
        } else {
          const ageDays = (Date.now() - verifiedMs) / 86400000;
          if (ageDays > maxDays) {
            warnings.push(
              `Hash cache entry for ${filePath} was last fully verified at ${hit.verifiedAt} (${ageDays.toFixed(1)} days ago, threshold ${maxDays}d); run with --rehash / FORCE_FULL_HASH_VERIFY=1 or delete ${cachePath} for a full verification.`
            );
          }
        }
      }
    }
    return hit.sha256;
  }
  const sha256 = await hashFileSha256(filePath);
  cache.entries[key] = {
    path: filePath,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256,
    verifiedAt: new Date().toISOString(),
  };
  writeHashCache(cachePath, cache);
  return sha256;
}

export function getRequiredArchiveKeys(cfg) {
  const keys = new Set();
  for (const sample of cfg?.sampleFiles ?? []) {
    if (sample?.archive) keys.add(sample.archive);
  }
  if (keys.size === 0) {
    for (const key of Object.keys(cfg?.sourceArchives ?? {})) {
      keys.add(key);
    }
  }
  return [...keys];
}

export async function collectSourceSnapshot(cfg) {
  const archives = {};
  for (const [key, archivePath] of Object.entries(cfg.sourceArchives ?? {})) {
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Source archive missing (${key}): ${archivePath}`);
    }
    const stat = fs.statSync(archivePath);
    const sha256 = await hashFileSha256(archivePath);
    archives[key] = {
      path: archivePath,
      sizeBytes: stat.size,
      mtimeIso: stat.mtime.toISOString(),
      sha256,
    };
  }
  return {
    capturedAt: new Date().toISOString(),
    modDir: cfg.modDir,
    modDirExists: cfg.modDir ? fs.existsSync(cfg.modDir) : false,
    archives,
  };
}

function summarizeStatus(issues) {
  if (issues.some((i) => i.status === 'stale')) return 'stale';
  if (issues.some((i) => i.status === 'missing')) return 'missing';
  if (issues.some((i) => i.status === 'unverifiable')) return 'unverifiable';
  return 'fresh';
}

function readJsonChecked(filePath) {
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * Bootstrap-safe check used before sample extraction: verifies source-hashes.json
 * exists and matches live source archives without requiring sample-extraction.json.
 */
export async function checkSourceBaselineOnly({ cfg, reportsDir, checkLiveSources = true }) {
  const issues = [];
  const warnings = [];
  const requiredKeys = getRequiredArchiveKeys(cfg);
  const sourceHashesPath = path.join(reportsDir, 'source-hashes.json');

  let baseline = null;
  if (!fs.existsSync(sourceHashesPath)) {
    issues.push({
      status: 'missing',
      code: 'BASELINE_MISSING',
      message: `Baseline report missing at ${sourceHashesPath}. Run hash:capture first.`,
    });
  } else {
    const parsed = readJsonChecked(sourceHashesPath);
    if (!parsed.ok || !parsed.data?.baseline?.archives) {
      issues.push({
        status: 'stale',
        code: 'BASELINE_INVALID',
        message: `Baseline report at ${sourceHashesPath} is invalid or corrupted.`,
      });
    } else {
      baseline = parsed.data.baseline;
      for (const key of requiredKeys) {
        if (!baseline.archives[key]?.sha256) {
          issues.push({
            status: 'missing',
            code: 'BASELINE_ARCHIVE_MISSING',
            message: `Baseline is missing archive entry "${key}". Run hash:capture.`,
          });
        }
      }
    }
  }

  const liveArchives = {};
  if (checkLiveSources) {
    if (!cfg?.gameRoot) {
      issues.push({
        status: 'unverifiable',
        code: 'GAME_ROOT_UNCONFIGURED',
        message:
          'Cannot verify live source archives because gameRoot is not configured (set CYBERPUNK_GAME_DIR or config/paths.local.json).',
      });
    } else {
      for (const key of requiredKeys) {
        const archivePath = cfg.sourceArchives?.[key];
        if (!archivePath) {
          issues.push({
            status: 'unverifiable',
            code: 'SOURCE_ARCHIVE_UNCONFIGURED',
            message: `Source archive path for "${key}" is not configured.`,
          });
          continue;
        }
        try {
          const stat = fs.statSync(archivePath);
          if (!stat.isFile()) {
            issues.push({
              status: 'unverifiable',
              code: 'LIVE_ARCHIVE_INACCESSIBLE',
              message: `Live source archive "${key}" is not a regular file: ${archivePath}`,
            });
            continue;
          }
          const sha256 = await hashFileSha256Cached(archivePath, {
            cachePath: path.join(reportsDir, 'archive-hash-cache.json'),
            warnings,
          });
          liveArchives[key] = { path: archivePath, sizeBytes: stat.size, sha256 };

          const baseInfo = baseline?.archives?.[key];
          if (baseInfo) {
            if (normalizeFsPath(baseInfo.path) !== normalizeFsPath(archivePath)) {
              issues.push({
                status: 'stale',
                code: 'LIVE_SOURCE_PATH_CHANGED',
                message: `Source path changed for "${key}": baseline=${baseInfo.path}, current=${archivePath}`,
              });
            } else if (baseInfo.sha256 !== sha256 || baseInfo.sizeBytes !== stat.size) {
              issues.push({
                status: 'stale',
                code: 'LIVE_SOURCE_CHANGED',
                message: `Live source archive "${key}" changed since baseline capture (${baseInfo.sha256} -> ${sha256}).`,
              });
            }
          }
        } catch (err) {
          issues.push({
            status: 'unverifiable',
            code: 'LIVE_ARCHIVE_INACCESSIBLE',
            message: `Cannot access live source archive "${key}" at ${archivePath}: ${err.code ?? err.message}`,
          });
        }
      }
    }
  }

  const status = summarizeStatus(issues);
  return {
    passed: status === 'fresh',
    status,
    checkedAt: new Date().toISOString(),
    issues,
    warnings,
    baseline,
    liveArchives,
  };
}

/**
 * Full pipeline freshness check across source-hashes.json, live source archives,
 * sample-extraction.json, and extracted orig-json files.
 */
export async function checkBaselineFreshness({
  cfg,
  reportsDir,
  origJsonDir,
  checkLiveSources = true,
}) {
  const baseCheck = await checkSourceBaselineOnly({ cfg, reportsDir, checkLiveSources });
  const issues = [...baseCheck.issues];
  const warnings = [...(baseCheck.warnings ?? [])];
  const requiredKeys = getRequiredArchiveKeys(cfg);
  const extractionPath = path.join(reportsDir, 'sample-extraction.json');

  let extraction = null;
  if (!fs.existsSync(extractionPath)) {
    issues.push({
      status: 'missing',
      code: 'EXTRACTION_REPORT_MISSING',
      message: `Sample extraction report missing at ${extractionPath}. Run extract:sample first.`,
    });
  } else {
    const parsed = readJsonChecked(extractionPath);
    if (!parsed.ok || !parsed.data || !Array.isArray(parsed.data.files)) {
      issues.push({
        status: 'stale',
        code: 'EXTRACTION_REPORT_INVALID',
        message: `Sample extraction report at ${extractionPath} is invalid or corrupted.`,
      });
    } else {
      extraction = parsed.data;
    }
  }

  if (extraction) {
    if (!extraction.sourceArchives || typeof extraction.baselineCapturedAt !== 'string') {
      issues.push({
        status: 'stale',
        code: 'LEGACY_EXTRACTION_REPORT',
        message:
          'Sample extraction report predates baseline freshness tracking (missing sourceArchives/baselineCapturedAt). Re-run extract:sample.',
      });
    } else {
      if (baseCheck.baseline?.capturedAt) {
        const baseTime = Date.parse(baseCheck.baseline.capturedAt);
        const extTime = Date.parse(extraction.extractedAt);
        if (Number.isFinite(baseTime) && Number.isFinite(extTime) && extTime < baseTime) {
          issues.push({
            status: 'stale',
            code: 'EXTRACTION_OLDER_THAN_BASELINE',
            message: `Sample extraction (${extraction.extractedAt}) predates current baseline (${baseCheck.baseline.capturedAt}). Re-run extract:sample.`,
          });
        }
      }

      for (const key of requiredKeys) {
        const extArch = extraction.sourceArchives[key];
        const baseArch = baseCheck.baseline?.archives?.[key];
        if (!extArch?.sha256) {
          issues.push({
            status: 'stale',
            code: 'EXTRACTION_MISSING_ARCHIVE_HASH',
            message: `Sample extraction report is missing SHA-256 for archive "${key}".`,
          });
        } else if (
          baseArch &&
          (extArch.sha256 !== baseArch.sha256 || extArch.sizeBytes !== baseArch.sizeBytes)
        ) {
          issues.push({
            status: 'stale',
            code: 'EXTRACTION_BASELINE_MISMATCH',
            message: `Extracted samples for "${key}" came from a different archive snapshot than current baseline. Re-run extract:sample.`,
          });
        }
      }
    }

    const fileMap = new Map(extraction.files.map((f) => [f.id, f]));
    for (const sample of cfg.sampleFiles ?? []) {
      const origPath = path.join(origJsonDir, sample.relativePath + '.json');
      if (!fs.existsSync(origPath)) {
        issues.push({
          status: 'missing',
          code: 'ORIG_JSON_MISSING',
          message: `Extracted orig-json missing for "${sample.id}": ${origPath}`,
        });
        continue;
      }

      const rf = fileMap.get(sample.id);
      if (!rf || typeof rf.origJsonSha256 !== 'string') {
        issues.push({
          status: 'stale',
          code: 'EXTRACTION_MISSING_FILE_HASH',
          message: `Sample extraction report lacks origJsonSha256 for "${sample.id}". Re-run extract:sample.`,
        });
        continue;
      }

      const currentOrigSha = await hashFileSha256(origPath);
      if (currentOrigSha !== rf.origJsonSha256) {
        issues.push({
          status: 'stale',
          code: 'ORIG_JSON_MODIFIED',
          message: `Extracted orig-json for "${sample.id}" was modified after extraction (expected ${rf.origJsonSha256}, got ${currentOrigSha}).`,
        });
      }
    }
  }

  const status = summarizeStatus(issues);
  return {
    passed: status === 'fresh',
    status,
    checkedAt: new Date().toISOString(),
    baselineCapturedAt: baseCheck.baseline?.capturedAt ?? null,
    extractedAt: extraction?.extractedAt ?? null,
    issues,
    warnings,
  };
}
