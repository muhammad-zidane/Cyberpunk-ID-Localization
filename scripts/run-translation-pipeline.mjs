import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_ROOT } from './lib/load-config.mjs';
import { runTranslationPipeline } from './lib/translation-orchestrator.mjs';

const __filename = fileURLToPath(import.meta.url);

export function parsePositiveIntFlag(raw, flagName) {
  const str = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(str)) {
    throw new Error(`Invalid ${flagName} value "${raw}": must be a positive integer.`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flagName} value "${raw}": must be a positive integer.`);
  }
  return n;
}

async function main() {
  const argv = process.argv.slice(2);
  let projectRoot = PROJECT_ROOT;
  let dryRun = false;
  let provider = 'mock';
  let modelId = null;
  let maxTokens = null;
  let maxRequests = null;
  let shardFilter = null;
  let waveFilter = null;
  let categoryFilter = null;
  let preset = null;
  const pathIncludes = [];
  const pathExcludes = [];
  let maxPackages = null;
  let maxEntriesOverride = null;
  let resume = true;
  let skipAlreadyPatched = false;
  let maxZeroYieldPackages = 5;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--rehash') process.env.FORCE_FULL_HASH_VERIFY = '1';
    else if (a === '--resume') resume = true;
    else if (a === '--no-resume') resume = false;
    else if (a === '--skip-already-patched') skipAlreadyPatched = true;
    else if (a === '--no-zero-yield-guard') maxZeroYieldPackages = null;
    else if (a === '--max-zero-yield-packages') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --max-zero-yield-packages');
      maxZeroYieldPackages = parsePositiveIntFlag(argv[++i], '--max-zero-yield-packages');
    } else if (a.startsWith('--max-zero-yield-packages=')) {
      maxZeroYieldPackages = parsePositiveIntFlag(
        a.slice('--max-zero-yield-packages='.length),
        '--max-zero-yield-packages'
      );
    }
    else if (a === '--provider' && argv[i + 1]) provider = argv[++i];
    else if (a.startsWith('--provider=')) provider = a.slice('--provider='.length);
    else if (a === '--model' && argv[i + 1]) modelId = argv[++i];
    else if (a.startsWith('--model=')) modelId = a.slice('--model='.length);
    else if (a === '--max-tokens' && argv[i + 1]) maxTokens = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--max-tokens=')) maxTokens = Number.parseInt(a.slice('--max-tokens='.length), 10);
    else if (a === '--max-requests' && argv[i + 1]) maxRequests = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--max-requests=')) maxRequests = Number.parseInt(a.slice('--max-requests='.length), 10);
    else if (a === '--max-entries') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --max-entries');
      maxEntriesOverride = parsePositiveIntFlag(argv[++i], '--max-entries');
    } else if (a.startsWith('--max-entries=')) {
      maxEntriesOverride = parsePositiveIntFlag(a.slice('--max-entries='.length), '--max-entries');
    } else if (a === '--shard' && argv[i + 1]) shardFilter = argv[++i];
    else if (a.startsWith('--shard=')) shardFilter = a.slice('--shard='.length);
    else if (a === '--wave' && argv[i + 1]) waveFilter = argv[++i];
    else if (a.startsWith('--wave=')) waveFilter = a.slice('--wave='.length);
    else if (a === '--category' && argv[i + 1]) categoryFilter = argv[++i];
    else if (a.startsWith('--category=')) categoryFilter = a.slice('--category='.length);
    else if (a === '--preset' && argv[i + 1]) preset = argv[++i];
    else if (a.startsWith('--preset=')) preset = a.slice('--preset='.length);
    else if (a === '--path-include' && argv[i + 1]) pathIncludes.push(argv[++i]);
    else if (a.startsWith('--path-include=')) pathIncludes.push(a.slice('--path-include='.length));
    else if (a === '--path-exclude' && argv[i + 1]) pathExcludes.push(argv[++i]);
    else if (a.startsWith('--path-exclude=')) pathExcludes.push(a.slice('--path-exclude='.length));
    else if (a === '--max-packages' && argv[i + 1]) maxPackages = Number.parseInt(argv[++i], 10);
    else if (a === '--project-root' && argv[i + 1]) projectRoot = path.resolve(argv[++i]);
    else throw new Error(`Unknown CLI argument: ${a}`);
  }

  const summary = await runTranslationPipeline({
    projectRoot,
    dryRun,
    provider,
    modelId,
    maxTokens,
    maxRequests,
    shardFilter,
    waveFilter,
    categoryFilter,
    preset,
    pathIncludes: pathIncludes.length > 0 ? pathIncludes : null,
    pathExcludes: pathExcludes.length > 0 ? pathExcludes : null,
    maxPackages,
    maxEntriesOverride,
    resume,
    skipAlreadyPatched,
    maxZeroYieldPackages,
    checkLiveSources: true,
  });

  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
