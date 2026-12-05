import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createBatchMonitorServer,
  discoverBatchManifests,
} from '../scripts/lib/batch-monitor-server.mjs';
import { PROJECT_ROOT } from '../scripts/lib/load-config.mjs';

function makeTempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-monitor-test-'));
  const cfgDir = path.join(root, 'config');
  const prodBatches = path.join(root, 'work/translation/batches');
  const smokeBatches = path.join(root, 'work/smoke-test-nanogpt/batch-test/batches');

  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(prodBatches, { recursive: true });
  fs.mkdirSync(smokeBatches, { recursive: true });

  fs.copyFileSync(
    path.join(PROJECT_ROOT, 'config/translation-pipeline.json'),
    path.join(cfgDir, 'translation-pipeline.json')
  );

  return { root, prodBatches, smokeBatches };
}

function writeManifest(dir, batchId, overrides = {}) {
  const batchDir = path.join(dir, batchId);
  fs.mkdirSync(batchDir, { recursive: true });
  const manifest = {
    schemaVersion: '5a.1.0',
    localBatchId: batchId,
    providerId: 'nanogpt',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.nano-gpt.com/api/v1',
    modelId: 'openai/gpt-6-luna',
    status: 'in_progress',
    providerBatchId: `prov_${batchId}`,
    inputFileId: `file_in_${batchId}`,
    outputFileId: null,
    errorFileId: null,
    resultsUrl: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:05:00.000Z',
    packages: [
      {
        customId: `${batchId}__pkg1`,
        packageId: 'pkg_1',
        shardName: 'base__quest_main.jsonl',
        itemsMeta: [{ entryKey: 'k1' }, { entryKey: 'k2' }],
      },
    ],
    ingestedPackageIds: [],
    failedPackages: [],
    ...overrides,
  };
  fs.writeFileSync(path.join(batchDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return path.join(batchDir, 'manifest.json');
}

test('discovery finds production and smoke_test manifests, sorts newest first, handles malformed JSON, and never leaks secrets', async () => {
  const { root, prodBatches, smokeBatches } = makeTempProject();
  const secretValue = 'sk-super-secret-monitor-value-999';
  const env = { NANOGPT_API_KEY: secretValue };

  try {
    writeManifest(prodBatches, 'prod_old', {
      updatedAt: '2026-12-01T08:00:00.000Z',
      status: 'completed',
      outputFileId: 'file_out_1',
    });
    writeManifest(smokeBatches, 'smoke_new', {
      updatedAt: '2026-12-03T12:00:00.000Z',
      status: 'in_progress',
    });
    const brokenDir = path.join(prodBatches, 'broken_batch');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{ invalid json', 'utf8');

    const { batches } = discoverBatchManifests({ projectRoot: root, env });
    assert.equal(batches.length, 3);
    assert.equal(batches[0].localBatchId, 'smoke_new');
    assert.equal(batches[0].scope, 'smoke_test');
    assert.equal(batches[0].apiKeyPresent, true);
    assert.equal(batches[1].localBatchId, 'prod_old');
    assert.equal(batches[1].scope, 'production');
    assert.equal(batches[2].status, 'invalid');
    assert.ok(batches[2].parseError);

    const monitor = createBatchMonitorServer({ projectRoot: root, port: 0, env });
    const { url } = await monitor.start();
    try {
      const listRes = await fetch(`${url}/api/batches`);
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.equal(listText.includes(secretValue), false);
      const listJson = JSON.parse(listText);
      assert.equal(listJson.summary.total, 3);
      assert.equal(listJson.summary.active, 1);
      assert.equal(listJson.summary.completed, 1);
      assert.equal(listJson.summary.failed, 1);

      const detailRes = await fetch(
        `${url}/api/batches/${encodeURIComponent('smoke_test:smoke_new')}`
      );
      assert.equal(detailRes.status, 200);
      const detailText = await detailRes.text();
      assert.equal(detailText.includes(secretValue), false);
      const detailJson = JSON.parse(detailText);
      assert.equal(detailJson.batch.packages.length, 1);
      assert.equal(detailJson.batch.packages[0].itemCount, 2);
    } finally {
      await monitor.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('security checks: rejects non-loopback host, missing CSRF token on POST, and path traversal IDs', async () => {
  const { root } = makeTempProject();
  try {
    assert.throws(
      () => createBatchMonitorServer({ projectRoot: root, port: 0, host: '0.0.0.0' }),
      /loopback/i
    );

    const monitor = createBatchMonitorServer({ projectRoot: root, port: 0, env: {} });
    const { url } = await monitor.start();
    try {
      const unauthPoll = await fetch(`${url}/api/batches/production%3Aany/poll`, {
        method: 'POST',
      });
      assert.equal(unauthPoll.status, 403);

      const unauthActive = await fetch(`${url}/api/batches/poll-active`, {
        method: 'POST',
      });
      assert.equal(unauthActive.status, 403);

      const traversalRes = await fetch(`${url}/api/batches/..%2F..%2Fpackage.json`);
      assert.equal(traversalRes.status, 404);
    } finally {
      await monitor.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/batches/:id/poll updates manifest via mocked fetchFn and redacts secret on error', async () => {
  const { root, smokeBatches } = makeTempProject();
  const secretValue = 'sk-secret-for-poll-test-123';
  const env = { NANOGPT_API_KEY: secretValue };

  try {
    const manifestPath = writeManifest(smokeBatches, 'smoke_poll_1', {
      status: 'in_progress',
      providerBatchId: 'batch_remote_1',
    });

    let shouldFail = false;
    const mockFetch = async (url, init) => {
      assert.match(String(url), /\/batches\/batch_remote_1$/);
      assert.equal(init.headers.Authorization, `Bearer ${secretValue}`);
      if (shouldFail) {
        return new Response(`Upstream error with key ${secretValue}`, { status: 500 });
      }
      return new Response(
        JSON.stringify({
          id: 'batch_remote_1',
          status: 'completed',
          output_file_id: 'file_out_remote_1',
          error_file_id: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const monitor = createBatchMonitorServer({
      projectRoot: root,
      port: 0,
      env,
      fetchFn: mockFetch,
    });
    const { url } = await monitor.start();
    try {
      const id = encodeURIComponent('smoke_test:smoke_poll_1');

      shouldFail = true;
      const errRes = await fetch(`${url}/api/batches/${id}/poll`, {
        method: 'POST',
        headers: { 'X-Monitor-Token': monitor.sessionToken },
      });
      assert.equal(errRes.status, 502);
      const errBody = await errRes.json();
      assert.equal(errBody.ok, false);
      assert.equal(errBody.error.includes(secretValue), false);
      assert.match(errBody.error, /\[REDACTED\]/);

      shouldFail = false;
      const okRes = await fetch(`${url}/api/batches/${id}/poll`, {
        method: 'POST',
        headers: { 'X-Monitor-Token': monitor.sessionToken },
      });
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.batch.status, 'completed');
      assert.equal(okBody.detail.outputFileId, 'file_out_remote_1');

      const savedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.equal(savedManifest.status, 'completed');
      assert.equal(savedManifest.outputFileId, 'file_out_remote_1');
    } finally {
      await monitor.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/batches/poll-active polls only submitted and in_progress batches', async () => {
  const { root, prodBatches, smokeBatches } = makeTempProject();
  const env = { NANOGPT_API_KEY: 'sk-active-poll-test' };

  try {
    writeManifest(prodBatches, 'b_submitted', { status: 'submitted', providerBatchId: 'p_sub' });
    writeManifest(smokeBatches, 'b_in_progress', {
      status: 'in_progress',
      providerBatchId: 'p_prog',
    });
    writeManifest(prodBatches, 'b_completed', { status: 'completed', providerBatchId: 'p_done' });
    writeManifest(prodBatches, 'b_ingested', { status: 'ingested', providerBatchId: 'p_ing' });
    writeManifest(prodBatches, 'b_prepared', { status: 'prepared', providerBatchId: null });

    const calledUrls = [];
    const mockFetch = async (url) => {
      calledUrls.push(String(url));
      return new Response(JSON.stringify({ status: 'completed', output_file_id: 'out_x' }), {
        status: 200,
      });
    };

    const monitor = createBatchMonitorServer({
      projectRoot: root,
      port: 0,
      env,
      fetchFn: mockFetch,
    });
    const { url } = await monitor.start();
    try {
      const res = await fetch(`${url}/api/batches/poll-active`, {
        method: 'POST',
        headers: { 'X-Monitor-Token': monitor.sessionToken },
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.polled, 2);
      assert.equal(calledUrls.length, 2);
      assert.ok(calledUrls.some((u) => u.endsWith('/batches/p_sub')));
      assert.ok(calledUrls.some((u) => u.endsWith('/batches/p_prog')));
    } finally {
      await monitor.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('static UI routes serve HTML with injected token, CSS, and JS', async () => {
  const { root } = makeTempProject();
  try {
    const monitor = createBatchMonitorServer({ projectRoot: root, port: 0, env: {} });
    const { url } = await monitor.start();
    try {
      const htmlRes = await fetch(`${url}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
      const html = await htmlRes.text();
      assert.equal(html.includes('__MONITOR_TOKEN__'), false);
      assert.ok(html.includes(monitor.sessionToken));

      const cssRes = await fetch(`${url}/assets/monitor.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

      const jsRes = await fetch(`${url}/assets/monitor.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /text\/javascript/);
    } finally {
      await monitor.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
