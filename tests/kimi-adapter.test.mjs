import assert from 'node:assert/strict';
import { it } from 'node:test';

import { HttpAiAdapter } from '../scripts/lib/http-ai-adapter.mjs';

const BASE_URL = 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1';
const BASE_URL_PATTERN = '^https://ap-southeast-1\\.maas\\.qwencloudapi\\.com/compatible-mode/v1/?$';

async function captureRequest(modelId, supportsTemperature) {
  let captured = null;
  const adapter = new HttpAiAdapter({
    providerId: 'qwen',
    baseUrl: BASE_URL,
    baseUrlPattern: BASE_URL_PATTERN,
    modelId,
    apiKeyEnvVar: 'DASHSCOPE_API_KEY',
    supportsTemperature,
    fetchFn: async (_url, init) => {
      captured = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200 }
      );
    },
  });

  const previousKey = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = 'test-key-kimi-temperature';
  try {
    await adapter.translateWorkPackage({ packageId: 'pkg_test', items: [] });
  } finally {
    if (previousKey === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = previousKey;
  }
  return captured;
}

it('omits temperature for Kimi K3 models that reject it', async () => {
  for (const modelId of ['kimi-k3.1-pro', 'kimi-k3']) {
    const body = await captureRequest(modelId, false);
    assert.equal(body.model, modelId);
    assert.equal(Object.hasOwn(body, 'temperature'), false);
    assert.deepEqual(body.response_format, { type: 'json_object' });
  }
});

it('keeps temperature for models that support it', async () => {
  const body = await captureRequest('qwen3.8-flash', true);
  assert.equal(body.temperature, 0.2);
});