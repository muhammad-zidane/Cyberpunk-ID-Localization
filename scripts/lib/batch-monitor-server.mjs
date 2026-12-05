import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pollBatchStatus } from './batch-orchestrator.mjs';
import { redactSecret } from './http-ai-adapter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_UI_DIR = path.resolve(__dirname, '..', 'monitor-ui');

/**
 * Returns the default directories scanned for batch manifests.
 */
export function getDefaultScanDirs(projectRoot) {
  return [
    { scope: 'production', dir: path.resolve(projectRoot, 'work/translation/batches') },
    {
      scope: 'smoke_test',
      dir: path.resolve(projectRoot, 'work/smoke-test-nanogpt/batch-test/batches'),
    },
  ];
}

function loadPipelineConfig(projectRoot) {
  const cfgPath = path.resolve(projectRoot, 'config/translation-pipeline.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

function sanitizeBatchRecord(rec) {
  const { _manifestPath, _manifest, ...publicFields } = rec;
  return publicFields;
}

function buildBatchDetail(rec) {
  const summary = sanitizeBatchRecord(rec);
  const manifest = rec._manifest;
  if (!manifest) {
    return {
      ...summary,
      inputFileId: null,
      outputFileId: null,
      errorFileId: null,
      resultsUrl: null,
      baseUrl: null,
      failedPackages: [],
      packages: [],
      cliCommands: {
        status: `node scripts/batch-cli.mjs status --manifest=${rec.relativeManifestPath}`,
        ingest: `node scripts/batch-cli.mjs ingest --manifest=${rec.relativeManifestPath}`,
      },
    };
  }

  const ingestedSet = new Set(manifest.ingestedPackageIds ?? []);
  const failedMap = new Map(
    (manifest.failedPackages ?? []).map((f) => [f.packageId, f.error ?? 'unknown_error'])
  );

  const packages = (manifest.packages ?? []).map((pkg) => ({
    customId: pkg.customId ?? null,
    packageId: pkg.packageId ?? null,
    shardName: pkg.shardName ?? null,
    itemCount: Array.isArray(pkg.itemsMeta) ? pkg.itemsMeta.length : 0,
    ingested: ingestedSet.has(pkg.packageId),
    failedError: failedMap.get(pkg.packageId) ?? null,
  }));

  return {
    ...summary,
    inputFileId: manifest.inputFileId ?? null,
    outputFileId: manifest.outputFileId ?? null,
    errorFileId: manifest.errorFileId ?? null,
    resultsUrl: manifest.resultsUrl ?? null,
    baseUrl: manifest.baseUrl ?? null,
    failedPackages: manifest.failedPackages ?? [],
    packages,
    cliCommands: {
      status: `node scripts/batch-cli.mjs status --manifest=${rec.relativeManifestPath}`,
      ingest: `node scripts/batch-cli.mjs ingest --manifest=${rec.relativeManifestPath}`,
    },
  };
}

function summarizeBatches(batches) {
  const summary = {
    total: batches.length,
    active: 0,
    completed: 0,
    ingested: 0,
    failed: 0,
    prepared: 0,
    partiallyIngested: 0,
  };
  for (const b of batches) {
    if (b.status === 'submitted' || b.status === 'in_progress') summary.active++;
    else if (b.status === 'completed') summary.completed++;
    else if (b.status === 'ingested') summary.ingested++;
    else if (b.status === 'partially_ingested') summary.partiallyIngested++;
    else if (b.status === 'prepared') summary.prepared++;
    else if (b.status === 'failed' || b.status === 'expired' || b.status === 'invalid') {
      summary.failed++;
    }
  }
  return summary;
}

/**
 * Discovers all batch manifests across configured scan directories.
 */
export function discoverBatchManifests({
  projectRoot,
  scanDirs = null,
  pipelineCfg = null,
  env = process.env,
}) {
  const resolvedRoot = path.resolve(projectRoot);
  const cfg = pipelineCfg ?? loadPipelineConfig(resolvedRoot);
  const dirs = scanDirs ?? getDefaultScanDirs(resolvedRoot);
  const records = [];

  for (const { scope, dir } of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(dir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;

      const relativeManifestPath = path.relative(resolvedRoot, manifestPath).replace(/\\/g, '/');
      const hasLocalResults = fs.existsSync(path.join(dir, entry.name, 'results.jsonl'));

      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (err) {
        records.push({
          id: `${scope}:${entry.name}`,
          scope,
          localBatchId: entry.name,
          providerId: null,
          protocol: null,
          modelId: null,
          status: 'invalid',
          parseError: err.message,
          providerBatchId: null,
          createdAt: null,
          updatedAt: null,
          promptCaching: false,
          packageCount: 0,
          ingestedCount: 0,
          failedCount: 0,
          itemCount: 0,
          shards: [],
          hasLocalResults,
          apiKeyEnvVar: null,
          apiKeyPresent: false,
          canPoll: false,
          relativeManifestPath,
          _manifestPath: manifestPath,
          _manifest: null,
        });
        continue;
      }

      const localBatchId = manifest.localBatchId || entry.name;
      const providerId = manifest.providerId ?? null;
      const apiKeyEnvVar = cfg.providers?.registry?.[providerId]?.apiKeyEnvVar ?? null;
      const apiKeyPresent = Boolean(
        apiKeyEnvVar && env[apiKeyEnvVar] && String(env[apiKeyEnvVar]).trim()
      );
      const packages = Array.isArray(manifest.packages) ? manifest.packages : [];
      const shards = [...new Set(packages.map((p) => p.shardName).filter(Boolean))];
      const itemCount = packages.reduce(
        (acc, p) => acc + (Array.isArray(p.itemsMeta) ? p.itemsMeta.length : 0),
        0
      );
      const status = manifest.status ?? 'unknown';
      const canPoll = Boolean(
        manifest.providerBatchId && apiKeyPresent && !['ingested', 'invalid'].includes(status)
      );

      records.push({
        id: `${scope}:${localBatchId}`,
        scope,
        localBatchId,
        providerId,
        protocol: manifest.protocol ?? null,
        modelId: manifest.modelId ?? null,
        status,
        parseError: null,
        providerBatchId: manifest.providerBatchId ?? null,
        createdAt: manifest.createdAt ?? null,
        updatedAt: manifest.updatedAt ?? null,
        promptCaching: Boolean(manifest.promptCaching),
        packageCount: packages.length,
        ingestedCount: Array.isArray(manifest.ingestedPackageIds)
          ? manifest.ingestedPackageIds.length
          : 0,
        failedCount: Array.isArray(manifest.failedPackages) ? manifest.failedPackages.length : 0,
        itemCount,
        shards,
        hasLocalResults,
        apiKeyEnvVar,
        apiKeyPresent,
        canPoll,
        relativeManifestPath,
        _manifestPath: manifestPath,
        _manifest: manifest,
      });
    }
  }

  records.sort((a, b) => {
    const ta = a.updatedAt || a.createdAt || '';
    const tb = b.updatedAt || b.createdAt || '';
    return tb.localeCompare(ta);
  });

  const byId = new Map();
  for (const rec of records) {
    byId.set(rec.id, rec);
  }

  return { batches: records, byId };
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, statusCode, contentType, body) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Creates a local loopback-only HTTP server for monitoring and polling batch jobs.
 */
export function createBatchMonitorServer({
  projectRoot,
  port = 4173,
  host = '127.0.0.1',
  fetchFn = globalThis.fetch,
  scanDirs = null,
  env = process.env,
  uiDir = DEFAULT_UI_DIR,
}) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Batch monitor server only supports loopback hosts (127.0.0.1, localhost, ::1); got "${host}".`
    );
  }

  const resolvedRoot = path.resolve(projectRoot);
  const resolvedUiDir = path.resolve(uiDir ?? DEFAULT_UI_DIR);
  const sessionToken = crypto.randomBytes(24).toString('hex');
  const pollingIds = new Set();

  const discover = () => discoverBatchManifests({ projectRoot: resolvedRoot, scanDirs, env });

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden host header.' });
        return;
      }

      const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
      const pathname = reqUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/') {
        const htmlPath = path.join(resolvedUiDir, 'index.html');
        const html = fs.readFileSync(htmlPath, 'utf8').replaceAll('__MONITOR_TOKEN__', sessionToken);
        sendText(res, 200, 'text/html; charset=utf-8', html);
        return;
      }

      if (method === 'GET' && pathname === '/assets/monitor.css') {
        const css = fs.readFileSync(path.join(resolvedUiDir, 'monitor.css'), 'utf8');
        sendText(res, 200, 'text/css; charset=utf-8', css);
        return;
      }

      if (method === 'GET' && pathname === '/assets/monitor.js') {
        const js = fs.readFileSync(path.join(resolvedUiDir, 'monitor.js'), 'utf8');
        sendText(res, 200, 'text/javascript; charset=utf-8', js);
        return;
      }

      if (method === 'GET' && pathname === '/api/batches') {
        const { batches } = discover();
        const publicBatches = batches.map(sanitizeBatchRecord);
        sendJson(res, 200, {
          scannedAt: new Date().toISOString(),
          summary: summarizeBatches(publicBatches),
          batches: publicBatches,
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/batches/')) {
        const encodedId = pathname.slice('/api/batches/'.length);
        if (!encodedId || encodedId.includes('/')) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
        let id;
        try {
          id = decodeURIComponent(encodedId);
        } catch {
          sendJson(res, 400, { error: 'Invalid batch id encoding.' });
          return;
        }
        const { byId } = discover();
        const rec = byId.get(id);
        if (!rec) {
          sendJson(res, 404, { error: `Batch "${id}" not found.` });
          return;
        }
        sendJson(res, 200, {
          scannedAt: new Date().toISOString(),
          batch: buildBatchDetail(rec),
        });
        return;
      }

      if (method === 'POST') {
        if (req.headers['x-monitor-token'] !== sessionToken) {
          sendJson(res, 403, { error: 'Invalid or missing monitor session token.' });
          return;
        }

        if (pathname === '/api/batches/poll-active') {
          const { batches } = discover();
          const candidates = batches.filter(
            (b) => (b.status === 'submitted' || b.status === 'in_progress') && b.canPoll
          );

          const results = [];
          for (const rec of candidates) {
            if (pollingIds.has(rec.id)) {
              results.push({
                id: rec.id,
                localBatchId: rec.localBatchId,
                ok: false,
                status: rec.status,
                error: 'Poll already in progress for this batch.',
              });
              continue;
            }
            const apiKey = rec.apiKeyEnvVar ? String(env[rec.apiKeyEnvVar] ?? '').trim() : '';
            pollingIds.add(rec.id);
            try {
              const updated = await pollBatchStatus({
                manifestPath: rec._manifestPath,
                apiKey,
                fetchFn,
              });
              results.push({
                id: rec.id,
                localBatchId: rec.localBatchId,
                ok: true,
                status: updated.status,
                error: null,
              });
            } catch (err) {
              results.push({
                id: rec.id,
                localBatchId: rec.localBatchId,
                ok: false,
                status: rec.status,
                error: redactSecret(err.message, apiKey),
              });
            } finally {
              pollingIds.delete(rec.id);
            }
          }

          const refreshed = discover();
          const publicBatches = refreshed.batches.map(sanitizeBatchRecord);
          sendJson(res, 200, {
            ok: true,
            polled: results.length,
            results,
            scannedAt: new Date().toISOString(),
            summary: summarizeBatches(publicBatches),
            batches: publicBatches,
          });
          return;
        }

        const pollMatch = pathname.match(/^\/api\/batches\/([^/]+)\/poll$/);
        if (pollMatch) {
          let id;
          try {
            id = decodeURIComponent(pollMatch[1]);
          } catch {
            sendJson(res, 400, { error: 'Invalid batch id encoding.' });
            return;
          }

          const { byId } = discover();
          const rec = byId.get(id);
          if (!rec) {
            sendJson(res, 404, { error: `Batch "${id}" not found.` });
            return;
          }
          if (!rec.providerBatchId) {
            sendJson(res, 400, { error: `Batch "${rec.localBatchId}" has no providerBatchId.` });
            return;
          }
          if (!rec.apiKeyPresent || !rec.apiKeyEnvVar) {
            sendJson(res, 400, {
              error: `Missing API key environment variable (${rec.apiKeyEnvVar ?? 'unknown'}) for provider "${rec.providerId}".`,
            });
            return;
          }
          if (pollingIds.has(id)) {
            sendJson(res, 409, { error: `Poll already in progress for "${rec.localBatchId}".` });
            return;
          }

          const apiKey = String(env[rec.apiKeyEnvVar] ?? '').trim();
          pollingIds.add(id);
          try {
            await pollBatchStatus({
              manifestPath: rec._manifestPath,
              apiKey,
              fetchFn,
            });
            const refreshed = discover();
            const updatedRec = refreshed.byId.get(id);
            sendJson(res, 200, {
              ok: true,
              batch: sanitizeBatchRecord(updatedRec),
              detail: buildBatchDetail(updatedRec),
            });
          } catch (err) {
            sendJson(res, 502, {
              ok: false,
              error: redactSecret(err.message, apiKey),
            });
          } finally {
            pollingIds.delete(id);
          }
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });

  return {
    server,
    sessionToken,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({
            host,
            port: actualPort,
            url: `http://${host}:${actualPort}`,
          });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
