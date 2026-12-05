import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import { checkSourceBaselineOnly, hashFileSha256 } from './lib/baseline-freshness.mjs';

function walkFiles(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push({
        fullPath: full,
        relativePath: path.relative(baseDir, full),
        sizeBytes: fs.statSync(full).size,
      });
    }
  }
  return results;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExactPathRegex(relPath) {
  const parts = relPath.split(/[/\\]+/).map(escapeRegex);
  return '^' + parts.join('[/\\\\]') + '$';
}

function runCli(cliPath, args) {
  return execFileSync(cliPath, args, {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function main() {
  const cfg = loadPathsConfig();
  const reportsDir = path.resolve(PROJECT_ROOT, cfg.workDirs.reports);

  // Bootstrap-safe check: requires baseline capture + live source match, NOT prior extraction
  const baselineCheck = await checkSourceBaselineOnly({
    cfg,
    reportsDir,
    checkLiveSources: true,
  });
  if (!baselineCheck.passed) {
    const detail = baselineCheck.issues.map((i) => `[${i.status}] ${i.code}: ${i.message}`).join('\n  ');
    throw new Error(`Source baseline check failed (status=${baselineCheck.status}):\n  ${detail}`);
  }

  const cliPath = path.resolve(PROJECT_ROOT, cfg.wolvenkitCli);
  if (!fs.existsSync(cliPath)) {
    throw new Error(`WolvenKit.CLI not found at ${cliPath}`);
  }

  const rawDir = path.resolve(PROJECT_ROOT, cfg.workDirs.rawSample);
  const origJsonDir = path.resolve(PROJECT_ROOT, cfg.workDirs.origJson);

  fs.rmSync(rawDir, { recursive: true, force: true });
  fs.rmSync(origJsonDir, { recursive: true, force: true });
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(origJsonDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  const cliVersion = runCli(cliPath, ['--version']).trim();
  console.log(`WolvenKit.CLI version: ${cliVersion}`);

  for (const sample of cfg.sampleFiles) {
    const archivePath = cfg.sourceArchives[sample.archive];
    if (!archivePath || !fs.existsSync(archivePath)) {
      throw new Error(`Archive not found for sample ${sample.id}: ${archivePath}`);
    }
    const regex = buildExactPathRegex(sample.relativePath);
    console.log(`Extracting [${sample.id}] ${sample.relativePath} from ${sample.archive}...`);
    runCli(cliPath, [
      'unbundle',
      archivePath,
      '-o',
      rawDir,
      '-gp',
      cfg.gameRoot,
      '-r',
      regex,
    ]);
  }

  const extracted = walkFiles(rawDir);
  const expectedRelSet = new Set(
    cfg.sampleFiles.map((s) => path.normalize(s.relativePath).toLowerCase())
  );

  if (extracted.length !== cfg.sampleFiles.length) {
    throw new Error(
      `Expected exactly ${cfg.sampleFiles.length} extracted files, got ${extracted.length}:\n` +
        extracted.map((f) => ` - ${f.relativePath}`).join('\n')
    );
  }

  for (const f of extracted) {
    if (!expectedRelSet.has(path.normalize(f.relativePath).toLowerCase())) {
      throw new Error(`Unexpected extracted file: ${f.relativePath}`);
    }
  }

  const reportFiles = [];

  for (const sample of cfg.sampleFiles) {
    const rawFile = path.join(rawDir, sample.relativePath);
    if (!fs.existsSync(rawFile)) {
      throw new Error(`Expected extracted raw file missing: ${rawFile}`);
    }
    const rawBytes = fs.statSync(rawFile).size;
    const targetJsonSubdir = path.join(origJsonDir, path.dirname(sample.relativePath));
    fs.mkdirSync(targetJsonSubdir, { recursive: true });

    console.log(`Converting [${sample.id}] CR2W -> JSON...`);
    runCli(cliPath, ['convert', 'serialize', rawFile, '-o', targetJsonSubdir]);

    const expectedJsonName = path.basename(sample.relativePath) + '.json';
    let jsonFile = path.join(targetJsonSubdir, expectedJsonName);
    if (!fs.existsSync(jsonFile)) {
      const candidates = fs
        .readdirSync(targetJsonSubdir)
        .filter((n) => n.toLowerCase().endsWith('.json'));
      if (candidates.length !== 1) {
        throw new Error(
          `Could not locate converted JSON in ${targetJsonSubdir}. Found: ${candidates.join(', ')}`
        );
      }
      jsonFile = path.join(targetJsonSubdir, candidates[0]);
    }

    const jsonBytes = fs.statSync(jsonFile).size;
    const origJsonSha256 = await hashFileSha256(jsonFile);
    const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    const rootData = parsed?.Data?.RootChunk?.root?.Data;
    const entries = rootData?.entries;
    if (!Array.isArray(entries)) {
      throw new Error(
        `Unexpected JSON structure in ${jsonFile}: Data.RootChunk.root.Data.entries is not an array`
      );
    }

    if (sample.id === 'base_onscreens' && entries.length !== 62229) {
      throw new Error(
        `Expected 62229 entries in ${sample.relativePath}, got ${entries.length}`
      );
    }

    reportFiles.push({
      id: sample.id,
      archive: sample.archive,
      kind: sample.kind,
      relativePath: sample.relativePath,
      rawBytes,
      jsonRelativePath: path.relative(PROJECT_ROOT, jsonFile),
      jsonBytes,
      origJsonSha256,
      rootType: rootData.$type ?? null,
      entryCount: entries.length,
    });
  }

  const report = {
    extractedAt: new Date().toISOString(),
    baselineCapturedAt: baselineCheck.baseline.capturedAt,
    wolvenkitVersion: cliVersion,
    extractedFileCount: extracted.length,
    sourceArchives: baselineCheck.liveArchives,
    files: reportFiles,
  };

  const reportPath = path.join(reportsDir, 'sample-extraction.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\nSample extraction complete:');
  for (const rf of reportFiles) {
    console.log(
      `  [${rf.id}] entries=${rf.entryCount} type=${rf.rootType} json=${rf.jsonRelativePath}`
    );
  }
  console.log(`Report saved to ${path.relative(PROJECT_ROOT, reportPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
