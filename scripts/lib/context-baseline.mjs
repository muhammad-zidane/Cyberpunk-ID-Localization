import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './load-config.mjs';
import { hashFileSha256, hashFileSha256Cached, checkSourceBaselineOnly } from './baseline-freshness.mjs';

export function loadContextSourcesConfig(cfg, projectRoot = PROJECT_ROOT) {
  const cfgPath = path.join(projectRoot, 'config', 'context-sources.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const resolvedArchives = {};
  for (const [key, relOrAbs] of Object.entries(raw.contextArchives ?? {})) {
    if (path.isAbsolute(relOrAbs)) {
      resolvedArchives[key] = path.normalize(relOrAbs);
    } else if (cfg?.gameRoot) {
      resolvedArchives[key] = path.resolve(cfg.gameRoot, relOrAbs);
    } else {
      resolvedArchives[key] = relOrAbs;
    }
  }
  return {
    ...raw,
    contextArchives: resolvedArchives,
  };
}

export async function collectContextArchiveSnapshot(contextCfg) {
  const archives = {};
  for (const key of Object.keys(contextCfg.contextArchives ?? {}).sort()) {
    const archivePath = contextCfg.contextArchives[key];
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Context source archive missing (${key}): ${archivePath}`);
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
    archives,
  };
}

/**
 * Captures SHA-256 baseline for all context source archives.
 * Refuses to overwrite an existing baseline unless overwrite === true.
 */
export async function captureContextBaseline({
  cfg,
  contextCfg,
  projectRoot = PROJECT_ROOT,
  overwrite = false,
} = {}) {
  const reportPath = path.resolve(projectRoot, contextCfg.workDirs.contextBaselineReport);
  if (fs.existsSync(reportPath) && !overwrite) {
    throw new Error(
      `Context baseline already exists at ${reportPath}. Refusing to overwrite without --overwrite.`
    );
  }

  const reportsDir = path.resolve(projectRoot, cfg.workDirs.reports);
  const textCheck = await checkSourceBaselineOnly({
    cfg,
    reportsDir,
    checkLiveSources: true,
  });
  if (!textCheck.passed) {
    const detail = textCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Text source baseline check failed (status=${textCheck.status}):\n  ${detail}`);
  }

  const baseline = await collectContextArchiveSnapshot(contextCfg);
  const payload = {
    baseline,
    textBaselineCapturedAt: textCheck.baseline.capturedAt,
    verification: null,
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { reportPath, payload };
}

/**
 * Fail-closed check for BOTH text source baseline (M1-M3) and context source baseline (4A).
 * Explicitly distinguishes fresh, stale, missing, and unverifiable.
 */
export async function checkContextBaselineFreshness({
  cfg,
  contextCfg,
  projectRoot = PROJECT_ROOT,
  checkLiveSources = true,
} = {}) {
  const issues = [];
  const warnings = [];
  const reportsDir = path.resolve(projectRoot, cfg.workDirs.reports);
  const textCheck = await checkSourceBaselineOnly({
    cfg,
    reportsDir,
    checkLiveSources,
  });
  for (const issue of textCheck.issues) {
    issues.push(issue);
  }
  for (const warning of textCheck.warnings ?? []) {
    warnings.push(warning);
  }

  const reportPath = path.resolve(projectRoot, contextCfg.workDirs.contextBaselineReport);
  let contextBaseline = null;
  if (!fs.existsSync(reportPath)) {
    issues.push({
      status: 'missing',
      code: 'CONTEXT_BASELINE_MISSING',
      message: `Context baseline missing at ${reportPath}. Run context:hash:capture first.`,
    });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      if (!parsed?.baseline?.archives) {
        issues.push({
          status: 'stale',
          code: 'CONTEXT_BASELINE_INVALID',
          message: `Context baseline at ${reportPath} is invalid or corrupted.`,
        });
      } else {
        contextBaseline = parsed.baseline;
        for (const key of Object.keys(contextCfg.contextArchives ?? {}).sort()) {
          if (!contextBaseline.archives[key]?.sha256) {
            issues.push({
              status: 'missing',
              code: 'CONTEXT_BASELINE_ARCHIVE_MISSING',
              message: `Context baseline is missing entry "${key}".`,
            });
          }
        }
      }
    } catch {
      issues.push({
        status: 'stale',
        code: 'CONTEXT_BASELINE_PARSE_ERROR',
        message: `Context baseline at ${reportPath} could not be parsed as JSON.`,
      });
    }
  }

  const liveContextArchives = {};
  if (checkLiveSources) {
    if (!cfg?.gameRoot) {
      issues.push({
        status: 'unverifiable',
        code: 'CONTEXT_GAME_ROOT_UNCONFIGURED',
        message: 'Cannot verify live context archives because gameRoot is not configured.',
      });
    } else {
      for (const key of Object.keys(contextCfg.contextArchives ?? {}).sort()) {
        const archivePath = contextCfg.contextArchives[key];
        if (!archivePath || !fs.existsSync(archivePath)) {
          issues.push({
            status: 'unverifiable',
            code: 'CONTEXT_LIVE_ARCHIVE_UNACCESSIBLE',
            message: `Context archive "${key}" cannot be accessed at ${archivePath}`,
          });
          continue;
        }
        const stat = fs.statSync(archivePath);
        const sha256 = await hashFileSha256Cached(archivePath, {
          cachePath: path.join(reportsDir, 'archive-hash-cache.json'),
          warnings,
        });
        liveContextArchives[key] = {
          path: archivePath,
          sizeBytes: stat.size,
          sha256,
        };
        const baseRec = contextBaseline?.archives?.[key];
        if (baseRec) {
          if (baseRec.sha256 !== sha256 || baseRec.sizeBytes !== stat.size) {
            issues.push({
              status: 'stale',
              code: 'CONTEXT_SOURCE_ARCHIVE_CHANGED',
              message: `Live context archive "${key}" changed since baseline capture.`,
            });
          }
        }
      }
    }
  }

  let status = 'fresh';
  if (issues.some((i) => i.status === 'stale')) status = 'stale';
  else if (issues.some((i) => i.status === 'missing')) status = 'missing';
  else if (issues.some((i) => i.status === 'unverifiable')) status = 'unverifiable';

  return {
    passed: issues.length === 0,
    status,
    issues,
    warnings,
    textBaseline: textCheck.baseline,
    contextBaseline,
    liveContextArchives,
  };
}

export async function verifyContextBaseline({
  cfg,
  contextCfg,
  projectRoot = PROJECT_ROOT,
} = {}) {
  const reportPath = path.resolve(projectRoot, contextCfg.workDirs.contextBaselineReport);
  const check = await checkContextBaselineFreshness({
    cfg,
    contextCfg,
    projectRoot,
    checkLiveSources: true,
  });

  if (fs.existsSync(reportPath)) {
    const doc = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    doc.verification = {
      verifiedAt: new Date().toISOString(),
      passed: check.passed,
      status: check.status,
      issues: check.issues,
    };
    fs.writeFileSync(reportPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }
  return check;
}
