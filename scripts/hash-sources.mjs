import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { collectSourceSnapshot, checkBaselineFreshness } from './lib/baseline-freshness.mjs';

const __filename = fileURLToPath(import.meta.url);

function getReportPath(cfg, projectRoot = PROJECT_ROOT) {
  const reportsDir = path.resolve(projectRoot, cfg.workDirs.reports);
  fs.mkdirSync(reportsDir, { recursive: true });
  return path.join(reportsDir, 'source-hashes.json');
}

export async function captureSourceBaseline(cfg, projectRoot = PROJECT_ROOT) {
  const reportPath = getReportPath(cfg, projectRoot);
  const baseline = await collectSourceSnapshot(cfg);
  const payload = {
    baseline,
    verification: null,
  };
  fs.writeFileSync(reportPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { baseline, reportPath };
}

export async function verifySourceHashes(cfg, projectRoot = PROJECT_ROOT) {
  const reportPath = getReportPath(cfg, projectRoot);
  if (!fs.existsSync(reportPath)) {
    throw new Error(`Baseline report not found at ${reportPath}. Run --capture first.`);
  }
  const existing = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (!existing.baseline) {
    throw new Error(`Invalid baseline report at ${reportPath}: missing baseline object.`);
  }

  const current = await collectSourceSnapshot(cfg);
  const comparisons = {};
  let allMatch = true;

  for (const [key, baseInfo] of Object.entries(existing.baseline.archives)) {
    const curInfo = current.archives[key];
    const shaMatch = Boolean(curInfo) && curInfo.sha256 === baseInfo.sha256;
    const sizeMatch = Boolean(curInfo) && curInfo.sizeBytes === baseInfo.sizeBytes;
    if (!shaMatch || !sizeMatch) {
      allMatch = false;
    }
    comparisons[key] = {
      path: baseInfo.path,
      baselineSha256: baseInfo.sha256,
      currentSha256: curInfo ? curInfo.sha256 : null,
      shaMatch,
      sizeMatch,
    };
  }

  const modDirUnchanged = current.modDirExists === existing.baseline.modDirExists;
  if (!modDirUnchanged) {
    allMatch = false;
  }

  existing.verification = {
    verifiedAt: current.capturedAt,
    passed: allMatch,
    baselineModDirExists: existing.baseline.modDirExists,
    currentModDirExists: current.modDirExists,
    modDirUnchanged,
    comparisons,
  };

  fs.writeFileSync(reportPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  return existing.verification;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const modeCapture = args.has('--capture');
  const modeVerify = args.has('--verify');
  const modeFreshness = args.has('--check-freshness');
  if (args.has('--rehash')) process.env.FORCE_FULL_HASH_VERIFY = '1';

  const selectedModes = [modeCapture, modeVerify, modeFreshness].filter(Boolean).length;
  if (selectedModes !== 1) {
    console.error('Usage: node scripts/hash-sources.mjs --capture | --verify | --check-freshness [--rehash]');
    process.exit(2);
  }

  const cfg = loadPathsConfig();

  if (modeCapture) {
    const { baseline, reportPath } = await captureSourceBaseline(cfg);
    console.log(`Baseline SHA-256 captured at ${baseline.capturedAt}`);
    for (const [key, info] of Object.entries(baseline.archives)) {
      console.log(`  [${key}] ${info.path}`);
      console.log(`       SHA256=${info.sha256} Size=${info.sizeBytes}`);
    }
    console.log(`  modDirExists (${baseline.modDir}): ${baseline.modDirExists}`);
    console.log(`Saved to ${path.relative(PROJECT_ROOT, reportPath)}`);
    return;
  }

  if (modeFreshness) {
    const reportsDir = path.resolve(PROJECT_ROOT, cfg.workDirs.reports);
    const origJsonDir = path.resolve(PROJECT_ROOT, cfg.workDirs.origJson);
    const res = await checkBaselineFreshness({
      cfg,
      reportsDir,
      origJsonDir,
      checkLiveSources: true,
    });
    console.log(`Baseline freshness check: ${res.passed ? 'PASSED' : 'FAILED'} (status=${res.status})`);
    for (const issue of res.issues) {
      console.error(`  [${issue.status}] ${issue.code}: ${issue.message}`);
    }
    for (const w of res.warnings ?? []) {
      console.error(`WARNING: ${w}`);
    }
    if (!res.passed) process.exit(1);
    return;
  }

  const verification = await verifySourceHashes(cfg);
  console.log(`Verification at ${verification.verifiedAt}: ${verification.passed ? 'PASSED' : 'FAILED'}`);
  for (const [key, cmp] of Object.entries(verification.comparisons)) {
    console.log(`  [${key}] shaMatch=${cmp.shaMatch} sizeMatch=${cmp.sizeMatch} (${cmp.currentSha256})`);
  }
  console.log(`  modDirExists=${verification.currentModDirExists} (unchanged=${verification.modDirUnchanged})`);

  if (!verification.passed) {
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
