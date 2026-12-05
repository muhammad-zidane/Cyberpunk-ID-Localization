import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBatchMonitorServer } from './lib/batch-monitor-server.mjs';
import { PROJECT_ROOT } from './lib/load-config.mjs';

const __filename = fileURLToPath(import.meta.url);

function printHelp() {
  console.log(`Usage:
  node scripts/batch-monitor.mjs [--port=<num>] [--project-root=<dir>] [--help]

Options:
  --port=<num>          Local port to listen on (default: 4173)
  --project-root=<dir>  Project root directory (default: repository root)
  --help, -h            Show this help message`);
}

function parseArgs(argv) {
  let port = 4173;
  let projectRoot = PROJECT_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      return { help: true, port, projectRoot };
    }
    if (a === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      port = Number(a.slice('--port='.length));
    } else if (a === '--project-root' && argv[i + 1]) {
      projectRoot = path.resolve(argv[++i]);
    } else if (a.startsWith('--project-root=')) {
      projectRoot = path.resolve(a.slice('--project-root='.length));
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  return { help: false, port, projectRoot };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const monitor = createBatchMonitorServer({
    projectRoot: opts.projectRoot,
    port: opts.port,
    host: '127.0.0.1',
  });

  const info = await monitor.start();
  console.log(`Batch API Monitor running at ${info.url}`);
  console.log(`Project root: ${opts.projectRoot}`);
  console.log(
    'Note: Polling reads provider API keys from environment variables (e.g. NANOGPT_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY).'
  );
  console.log('Press Ctrl+C to stop.');

  const shutdown = async () => {
    await monitor.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
