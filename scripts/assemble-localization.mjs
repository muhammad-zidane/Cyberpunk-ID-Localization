import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT } from './lib/load-config.mjs';
import { resolveAssemblyPlan } from './lib/assembly-resolver.mjs';
import { executeAssemblyBuild } from './lib/assembly-packer.mjs';
import { buildAssemblyMarkdownReport } from './lib/assembly-report.mjs';

const __filename = fileURLToPath(import.meta.url);

export function parseAssembleCliArgs(argv) {
  let projectRoot = PROJECT_ROOT;
  let mode = 'dry_run';
  let policy = null;
  let archiveMode = null;
  let verifyMode = null;
  let strictGlossaryDrift = false;
  let skipStale = false;
  let allowPriorGlossary = false;
  let resumeBuildId = null;
  let outDir = null;
  let shardFilter = null;
  let format = 'json';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') mode = 'dry_run';
    else if (a === '--build') mode = 'build';
    else if (a === '--split') archiveMode = 'split';
    else if (a === '--combined') archiveMode = 'combined';
    else if (a === '--full-archive') verifyMode = 'full_archive';
    else if (a === '--strict-glossary-drift') strictGlossaryDrift = true;
    else if (a === '--skip-stale') skipStale = true;
    else if (a === '--allow-prior-glossary') allowPriorGlossary = true;
    else if (a === '--policy' && argv[i + 1]) policy = argv[++i];
    else if (a.startsWith('--policy=')) policy = a.slice('--policy='.length);
    else if (a === '--verify-mode' && argv[i + 1]) verifyMode = argv[++i];
    else if (a.startsWith('--verify-mode=')) verifyMode = a.slice('--verify-mode='.length);
    else if (a === '--resume' && argv[i + 1]) resumeBuildId = argv[++i];
    else if (a.startsWith('--resume=')) resumeBuildId = a.slice('--resume='.length);
    else if (a === '--out-dir' && argv[i + 1]) outDir = argv[++i];
    else if (a.startsWith('--out-dir=')) outDir = a.slice('--out-dir='.length);
    else if (a === '--shard' && argv[i + 1]) shardFilter = argv[++i];
    else if (a.startsWith('--shard=')) shardFilter = a.slice('--shard='.length);
    else if (a === '--format' && argv[i + 1]) format = argv[++i];
    else if (a.startsWith('--format=')) format = a.slice('--format='.length);
    else if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else if (a.startsWith('--project-root=')) projectRoot = path.resolve(a.slice('--project-root='.length));
    else throw new Error(`Unknown CLI argument: ${a}`);
  }

  if (format !== 'json' && format !== 'markdown') {
    throw new Error(`Invalid --format "${format}". Allowed: json, markdown`);
  }

  return {
    projectRoot,
    mode,
    policy,
    archiveMode,
    verifyMode,
    strictGlossaryDrift,
    skipStale,
    allowPriorGlossary,
    resumeBuildId,
    outDir,
    shardFilter,
    format,
  };
}

async function main() {
  const opts = parseAssembleCliArgs(process.argv.slice(2));

  if (opts.mode === 'dry_run') {
    const plan = await resolveAssemblyPlan({
      projectRoot: opts.projectRoot,
      policy: opts.policy,
      archiveMode: opts.archiveMode,
      dryRun: true,
      checkLiveSources: true,
      strictGlossaryDrift: opts.strictGlossaryDrift,
      skipStale: opts.skipStale,
      allowPriorGlossary: opts.allowPriorGlossary,
      shardFilter: opts.shardFilter,
    });

    if (opts.format === 'markdown') {
      console.log(buildAssemblyMarkdownReport(plan.manifestPreview, { warnings: plan.warnings }));
    } else {
      console.log(
        JSON.stringify(
          {
            manifest: plan.manifestPreview,
            warnings: plan.warnings,
          },
          null,
          2
        )
      );
    }
    return;
  }

  const res = await executeAssemblyBuild({
    projectRoot: opts.projectRoot,
    policy: opts.policy,
    archiveMode: opts.archiveMode,
    outDir: opts.outDir,
    resumeBuildId: opts.resumeBuildId,
    verifyMode: opts.verifyMode,
    checkLiveSources: true,
    strictGlossaryDrift: opts.strictGlossaryDrift,
    skipStale: opts.skipStale,
    allowPriorGlossary: opts.allowPriorGlossary,
  });

  if (opts.format === 'markdown') {
    console.log(
      buildAssemblyMarkdownReport(res.manifest, {
        roundTripDetails: res.roundTripDetails,
      })
    );
  } else {
    console.log(JSON.stringify(res, null, 2));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
