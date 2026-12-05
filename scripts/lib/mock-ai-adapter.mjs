import { AiAdapterError } from './ai-adapter.mjs';

/**
 * Deterministic MockAiAdapter for Phase 4B development & automated testing.
 * Performs ZERO network calls and ZERO paid API usage.
 */
export class MockAiAdapter {
  constructor({ mode = 'clean_valid', failUntilAttempt = 2 } = {}) {
    this.providerId = 'mock';
    this.modelId = 'mock-id-v1';
    this.modelVersion = '1.0.0';
    this.adapterVersion = '4b.1.0';
    this.mode = mode;
    this.failUntilAttempt = failUntilAttempt;
    this.callCount = 0;
  }

  async translateWorkPackage(requestEnvelope, { attempt = 1 } = {}) {
    this.callCount++;

    if (this.mode === 'inject_auth_error') {
      throw new AiAdapterError('Simulated invalid API key', 'AUTH_ERROR');
    }
    if (this.mode === 'inject_rate_limit') {
      throw new AiAdapterError('Simulated HTTP 429 rate limit', 'RATE_LIMITED');
    }
    if (this.mode === 'inject_timeout_then_succeed' && attempt < this.failUntilAttempt) {
      throw new AiAdapterError(`Simulated timeout on attempt ${attempt}`, 'TIMEOUT');
    }
    if (this.mode === 'inject_malformed_json' && attempt < this.failUntilAttempt) {
      return {
        schemaVersion: '4b.1.0',
        envelopeType: 'response',
        requestId: requestEnvelope.requestId,
        packageId: requestEnvelope.packageId,
        packageFingerprint: requestEnvelope.packageFingerprint,
        providerId: this.providerId,
        modelId: this.modelId,
        modelVersion: this.modelVersion,
        adapterVersion: this.adapterVersion,
        promptVersion: requestEnvelope.promptVersion,
        translations: [], // mismatched count triggers MALFORMED_STRUCTURED_OUTPUT
      };
    }

    const translations = (requestEnvelope.items ?? []).map((item) => {
      let translation = `(ID-MOCK) ${item.sourceText}`;
      let uncertaintyReason = null;
      let rawModelConfidence = 0.92;

      if (this.mode === 'inject_token_error' && !item.qaFeedback) {
        // Deliberately strip {placeholder} or <Rich> tags on first pass to test Tier 1 retry
        translation = item.sourceText.replace(/\{[a-zA-Z0-9_]+\}/g, '').replace(/<\/?Rich\b[^>]*>/g, '');
        if (!translation.trim()) translation = 'Teks tanpa token';
      } else if (this.mode === 'inject_glossary_violation' && !item.qaFeedback) {
        translation = translation.replace(/\bNight City\b/gi, 'Kota Malam');
      } else if (this.mode === 'inject_uncertain') {
        uncertaintyReason = 'Mock flagged ambiguous pronoun reference.';
        rawModelConfidence = 0.45;
      }

      return {
        entryKey: item.entryKey,
        field: item.field,
        translation,
        rawModelConfidence,
        uncertaintyReason,
        glossaryTermsUsed: [],
      };
    });

    const promptTokens = (requestEnvelope.items ?? []).reduce(
      (s, it) => s + Math.ceil(it.sourceText.length / 4),
      150
    );
    const completionTokens = translations.reduce(
      (s, tr) => s + Math.ceil(tr.translation.length / 4),
      40
    );

    return {
      schemaVersion: '4b.1.0',
      envelopeType: 'response',
      requestId: requestEnvelope.requestId,
      packageId: requestEnvelope.packageId,
      packageFingerprint: requestEnvelope.packageFingerprint,
      providerId: this.providerId,
      modelId: this.modelId,
      modelVersion: this.modelVersion,
      adapterVersion: this.adapterVersion,
      promptVersion: requestEnvelope.promptVersion,
      translations,
      tokenUsage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimatedCostUsd: 0,
      },
      latencyMs: 1,
    };
  }
}
