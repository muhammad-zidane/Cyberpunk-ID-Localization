import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildDynamicUserPayload,
  buildLegacyCombinedPrompt,
  buildStaticSystemPrompt,
  compilePromptMessages,
  STATIC_TRANSLATION_INSTRUCTIONS,
} from '../scripts/lib/prompt-compiler.mjs';
import { extractCacheTokenUsage, HttpAiAdapter } from '../scripts/lib/http-ai-adapter.mjs';
import { UsageQuotaGuard } from '../scripts/lib/quota-guard.mjs';
import { validateAgainstSchema } from '../scripts/lib/schema-validator.mjs';
import { appendJsonlChecked } from '../scripts/lib/translation-storage.mjs';

function makeEnvelope(overrides = {}) {
  return {
    schemaVersion: '5a.1.0',
    envelopeType: 'request',
    requestId: 'req_test_1',
    packageId: 'pkg_0001',
    packageFingerprint: 'A'.repeat(64),
    providerId: 'qwen',
    modelId: 'qwen3.7-plus',
    modelVersion: 'unpinned',
    adapterVersion: '5a.1.0',
    promptVersion: '4b.prompt.1.0',
    packageContext: {
      wave: 'wave2_main_quest',
      category: 'quest_main',
      subCategory: null,
      kind: 'subtitle',
      registerPolicy: 'Bahasa Indonesia alami dan adaptif',
      overlapContextLines: [{ speaker: 'Jackie', text: 'Hey V!' }],
      matchedGlossaryTerms: [{ termId: 't1', source: 'Night City', target: 'Night City' }],
      matchedCharacterProfiles: [],
      referenceHints: [],
    },
    items: [
      {
        entryKey: 'base::q001.json::1::0',
        field: 'femaleVariant',
        sourceText: 'Let us roll, choom.',
      },
    ],
    ...overrides,
  };
}

describe('WS-1: Prompt Caching & Telemetry Readiness', () => {
  it('produces byte-identical static systemPrompt across different packages with same registerPolicy', () => {
    const envA = makeEnvelope({
      packageId: 'pkg_A',
      packageContext: {
        wave: 'wave2_main_quest',
        category: 'quest_main',
        kind: 'subtitle',
        registerPolicy: 'Bahasa Indonesia alami dan adaptif',
        overlapContextLines: [{ text: 'Line A' }],
        matchedGlossaryTerms: [{ termId: 'g1', source: 'Fixer', target: 'Fixer' }],
        matchedCharacterProfiles: [],
        referenceHints: [],
      },
      items: [{ entryKey: 'k1', field: 'femaleVariant', sourceText: 'Hello A' }],
    });

    const envB = makeEnvelope({
      packageId: 'pkg_B',
      packageContext: {
        wave: 'wave3_side_lore_journal',
        category: 'quest_side',
        kind: 'subtitle',
        registerPolicy: 'Bahasa Indonesia alami dan adaptif',
        overlapContextLines: [{ text: 'Line B' }],
        matchedGlossaryTerms: [],
        matchedCharacterProfiles: [],
        referenceHints: [{ sourceText: 'Hi', targetText: 'Hai', origin: 'tm' }],
      },
      items: [{ entryKey: 'k2', field: 'maleVariant', sourceText: 'Hello B' }],
    });

    const msgA = compilePromptMessages(envA, { promptCaching: true });
    const msgB = compilePromptMessages(envB, { promptCaching: true });

    assert.equal(msgA.systemPrompt, msgB.systemPrompt);
    assert.notEqual(msgA.userPrompt, msgB.userPrompt);

    const uiSys = buildStaticSystemPrompt({ registerPolicy: 'Bahasa Indonesia baku dan ringkas' });
    assert.notEqual(uiSys, msgA.systemPrompt);

    const withGlossary = buildStaticSystemPrompt({
      registerPolicy: 'Bahasa Indonesia alami dan adaptif',
      staticGlossaryBlock: 'Night City -> Night City (DNT)',
    });
    assert.notEqual(withGlossary, msgA.systemPrompt);
    assert.ok(withGlossary.includes('Night City -> Night City (DNT)'));
  });

  it('buildDynamicUserPayload excludes static instructions and outputSchema', () => {
    const env = makeEnvelope();
    const userPayload = buildDynamicUserPayload(env);
    const parsed = JSON.parse(userPayload);

    assert.equal(parsed.wave, 'wave2_main_quest');
    assert.equal(parsed.category, 'quest_main');
    assert.equal(parsed.items.length, 1);
    assert.equal(Object.hasOwn(parsed, 'outputSchema'), false);
    assert.equal(userPayload.includes(STATIC_TRANSLATION_INSTRUCTIONS[0]), false);

    const legacy = buildLegacyCombinedPrompt(env);
    assert.ok(legacy.includes(STATIC_TRANSLATION_INSTRUCTIONS[0]));
    assert.ok(legacy.includes('"outputSchema"'));
  });

  it('HttpAiAdapter sends legacy single-user message when promptCaching is false', async () => {
    let captured = null;
    const adapter = new HttpAiAdapter({
      providerId: 'qwen',
      baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
      modelId: 'qwen3.7-plus',
      apiKeyEnvVar: 'TEST_WS1_KEY',
      fetchFn: async (_url, init) => {
        captured = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200 }
        );
      },
    });

    process.env.TEST_WS1_KEY = 'secret-test-key';
    try {
      await adapter.translateWorkPackage(makeEnvelope());
    } finally {
      delete process.env.TEST_WS1_KEY;
    }

    assert.equal(captured.messages.length, 1);
    assert.equal(captured.messages[0].role, 'user');
    assert.ok(captured.messages[0].content.includes('"outputSchema"'));
  });

  it('HttpAiAdapter sends split system/user messages and systemInstruction when promptCaching is true', async () => {
    const capturedBodies = [];
    const envA = makeEnvelope({ packageId: 'pkg_1' });
    const envB = makeEnvelope({
      packageId: 'pkg_2',
      items: [{ entryKey: 'k2', field: 'femaleVariant', sourceText: 'Different text' }],
    });

    process.env.TEST_WS1_KEY = 'secret-test-key';
    try {
      const openaiAdapter = new HttpAiAdapter({
        providerId: 'deepseek',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.deepseek.com',
        modelId: 'deepseek-chat',
        apiKeyEnvVar: 'TEST_WS1_KEY',
        promptCaching: true,
        fetchFn: async (_url, init) => {
          capturedBodies.push(JSON.parse(init.body));
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify({ translations: [] }) } }],
              usage: { prompt_tokens: 120, completion_tokens: 30, prompt_cache_hit_tokens: 90 },
            }),
            { status: 200 }
          );
        },
      });

      await openaiAdapter.translateWorkPackage(envA);
      await openaiAdapter.translateWorkPackage(envB);

      assert.equal(capturedBodies[0].messages.length, 2);
      assert.equal(capturedBodies[0].messages[0].role, 'system');
      assert.equal(capturedBodies[0].messages[1].role, 'user');
      assert.equal(capturedBodies[0].messages[0].content, capturedBodies[1].messages[0].content);
      assert.notEqual(capturedBodies[0].messages[1].content, capturedBodies[1].messages[1].content);

      let geminiBody = null;
      const geminiAdapter = new HttpAiAdapter({
        providerId: 'gemini',
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        modelId: 'gemini-2.5-flash',
        apiKeyEnvVar: 'TEST_WS1_KEY',
        promptCaching: true,
        fetchFn: async (_url, init) => {
          geminiBody = JSON.parse(init.body);
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [] }) }] } }],
              usageMetadata: {
                promptTokenCount: 150,
                candidatesTokenCount: 25,
                cachedContentTokenCount: 100,
              },
            }),
            { status: 200 }
          );
        },
      });

      const geminiResp = await geminiAdapter.translateWorkPackage(envA);
      assert.equal(geminiBody.systemInstruction.parts[0].text, capturedBodies[0].messages[0].content);
      assert.equal(geminiBody.contents[0].parts[0].text, capturedBodies[0].messages[1].content);
      assert.equal(geminiResp.tokenUsage.cachedInputTokens, 100);
      assert.equal(geminiResp.tokenUsage.cacheCreationTokens, 0);
    } finally {
      delete process.env.TEST_WS1_KEY;
    }
  });

  it('extracts cache tokens for OpenAI, DeepSeek, and Gemini and validates AiEnvelope schema', async () => {
    assert.deepEqual(
      extractCacheTokenUsage('openai_compatible', {
        usage: { prompt_tokens_details: { cached_tokens: 320 }, cache_creation_input_tokens: 40 },
      }),
      { cachedInputTokens: 320, cacheCreationTokens: 40 }
    );
    assert.deepEqual(
      extractCacheTokenUsage('openai_compatible', {
        usage: { prompt_cache_hit_tokens: 210 },
      }),
      { cachedInputTokens: 210, cacheCreationTokens: 0 }
    );
    assert.deepEqual(
      extractCacheTokenUsage('gemini', {
        usageMetadata: { cachedContentTokenCount: 500 },
      }),
      { cachedInputTokens: 500, cacheCreationTokens: 0 }
    );
    assert.deepEqual(extractCacheTokenUsage('openai_compatible', {}), {
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
    });

    const aiSchema = JSON.parse(fs.readFileSync('schemas/ai-envelope.schema.json', 'utf8'));
    process.env.TEST_WS1_KEY = 'secret-test-key';
    try {
      const adapter = new HttpAiAdapter({
        providerId: 'qwen',
        baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
        modelId: 'qwen3.7-plus',
        apiKeyEnvVar: 'TEST_WS1_KEY',
        promptCaching: true,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      translations: [
                        {
                          entryKey: 'base::q001.json::1::0',
                          field: 'femaleVariant',
                          translation: 'Ayo jalan, choom.',
                          rawModelConfidence: 0.95,
                          uncertaintyReason: null,
                          glossaryTermsUsed: [],
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: {
                prompt_tokens: 200,
                completion_tokens: 50,
                prompt_tokens_details: { cached_tokens: 140 },
              },
            }),
            { status: 200 }
          ),
      });

      const resp = await adapter.translateWorkPackage(makeEnvelope());
      assert.equal(resp.tokenUsage.cachedInputTokens, 140);
      assert.equal(resp.tokenUsage.cacheCreationTokens, 0);
      const val = validateAgainstSchema(aiSchema, resp);
      assert.equal(val.passed, true, JSON.stringify(val.errors));
    } finally {
      delete process.env.TEST_WS1_KEY;
    }
  });

  it('UsageQuotaGuard remains backward-compatible with legacy ledgers and persists cache/batch telemetry', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws1-quota-'));
    try {
      const ledgerPath = path.join(tmpDir, 'usage-ledger.jsonl');
      const legacyRecord = {
        schemaVersion: '5a.1.0',
        providerId: 'qwen',
        modelId: 'qwen3.7-plus',
        packageId: 'pkg_legacy',
        requests: 1,
        promptTokens: 1000,
        completionTokens: 400,
        totalTokens: 1400,
        outcome: 'succeeded',
        httpStatus: 200,
        usageEstimated: false,
        estimatedCostUsd: 0,
        timestamp: '2026-11-26T14:53:27.060Z',
      };
      appendJsonlChecked(ledgerPath, legacyRecord);

      const guard1 = new UsageQuotaGuard({
        ledgerPath,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 10 } },
      });
      const before = guard1.getUsage('qwen', 'qwen3.7-plus');
      assert.equal(before.totalTokensUsed, 1400);
      assert.equal(before.cachedInputTokensUsed, 0);
      assert.equal(before.cacheCreationTokensUsed, 0);

      guard1.recordUsage({
        providerId: 'qwen',
        modelId: 'qwen3.7-plus',
        packageId: 'pkg_cached_sync',
        promptTokens: 800,
        completionTokens: 200,
        cachedInputTokens: 600,
        cacheCreationTokens: 50,
        executionMode: 'sync',
        batchId: null,
      });

      guard1.recordUsage({
        providerId: 'qwen',
        modelId: 'qwen3.7-plus',
        packageId: 'pkg_batch_1',
        promptTokens: 500,
        completionTokens: 150,
        cachedInputTokens: 400,
        cacheCreationTokens: 0,
        executionMode: 'batch',
        batchId: 'batch_abc123',
      });

      const guard2 = new UsageQuotaGuard({
        ledgerPath,
        limits: { 'qwen::qwen3.7-plus': { maxTotalTokens: 10000, maxRequests: 10 } },
      });
      const after = guard2.getUsage('qwen', 'qwen3.7-plus');
      assert.equal(after.requestsUsed, 3);
      assert.equal(after.totalTokensUsed, 1400 + 1000 + 650);
      assert.equal(after.cachedInputTokensUsed, 1000);
      assert.equal(after.cacheCreationTokensUsed, 50);

      const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines[1].executionMode, 'sync');
      assert.equal(lines[1].batchId, null);
      assert.equal(lines[2].executionMode, 'batch');
      assert.equal(lines[2].batchId, 'batch_abc123');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
