import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPathsConfig, PROJECT_ROOT } from './lib/load-config.mjs';
import {
  loadContextSourcesConfig,
  captureContextBaseline,
  verifyContextBaseline,
} from './lib/context-baseline.mjs';

const __filename = fileURLToPath(import.meta.url);

async function main() {
  const args = new Set(process.argv.slice(2));
  const doCapture = args.has('--capture');
  const doVerify = args.has('--verify');
  const overwrite = args.has('--overwrite');
  if (args.has('--rehash')) process.env.FORCE_FULL_HASH_VERIFY = '1';

  if (!doCapture && !doVerify) {
    throw new Error('Specify --capture [--overwrite] or --verify [--rehash]');
  }

  const cfg = loadPathsConfig({ requireGameRoot: true, projectRoot: PROJECT_ROOT });
  const contextCfg = loadContextSourcesConfig(cfg, PROJECT_ROOT);

  if (doCapture) {
    const { reportPath, payload } = await captureContextBaseline({
      cfg,
      contextCfg,
      projectRoot: PROJECT_ROOT,
      overwrite,
    });
    console.log(
      `Captured context baseline (${Object.keys(payload.baseline.archives).length} archives) -> ${path.relative(PROJECT_ROOT, reportPath)}`
    );
    for (const [k, info] of Object.entries(payload.baseline.archives)) {
      console.log(`  [${k}] ${info.sizeBytes} bytes  SHA256=${info.sha256}`);
    }
    return;
  }

  const res = await verifyContextBaseline({
    cfg,
    contextCfg,
    projectRoot: PROJECT_ROOT,
  });
  if (!res.passed) {
    console.error(`Context baseline verification FAILED (status=${res.status}):`);
    for (const issue of res.issues) {
      console.error(`  [${issue.status}] ${issue.code}: ${issue.message}`);
    }
    process.exit(1);
  }
  for (const w of res.warnings ?? []) {
    console.error(`WARNING: ${w}`);
  }
  console.log(`Context baseline verification PASSED (status=${res.status}):`);
  for (const [k, info] of Object.entries(res.liveContextArchives)) {
    console.log(`  [${k}] shaMatch=true sizeMatch=true (${info.sha256})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
