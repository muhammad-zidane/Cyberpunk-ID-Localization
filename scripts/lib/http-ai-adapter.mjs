import { AiAdapterError } from './ai-adapter.mjs';
import { compilePromptMessages } from './prompt-compiler.mjs';
import { QuotaExhaustedError } from './quota-guard.mjs';

export function redactSecret(text, secret) {
  let out = String(text ?? '');
  if (secret && typeof secret === 'string' && secret.length > 0) {
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/x-api-key[:=]\s*[^\s,"']+/gi, 'x-api-key=[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
}

/**
 * Unwraps optional ```json ... ``` or ``` ... ``` markdown fences around JSON payloads.
 */
export function stripOptionalJsonFence(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Conservative character-based pre-flight input token heuristic for dense JSON prompts.
 * LIMITATION: This is a safety-oriented upper-bound heuristic (NOT an exact BPE tokenizer count).
 * Actual consumption is reconciled from provider `usage` metadata whenever available.
 */
export function estimateConservativeInputTokens(promptText) {
  return Math.ceil(String(promptText ?? '').length / 2.5) + 128;
}

function toNonNegInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Extracts prompt caching token counts across supported provider response formats.
 */
export function extractCacheTokenUsage(protocol, parsedResp) {
  if (protocol === 'gemini') {
    return {
      cachedInputTokens: toNonNegInt(parsedResp?.usageMetadata?.cachedContentTokenCount),
      cacheCreationTokens: 0,
    };
  }
  if (protocol === 'anthropic') {
    return {
      cachedInputTokens: toNonNegInt(parsedResp?.usage?.cache_read_input_tokens),
      cacheCreationTokens: toNonNegInt(parsedResp?.usage?.cache_creation_input_tokens),
    };
  }
  const usage = parsedResp?.usage;
  return {
    cachedInputTokens: toNonNegInt(
      usage?.prompt_tokens_details?.cached_tokens ??
        usage?.prompt_cache_hit_tokens ??
        usage?.cache_read_input_tokens
    ),
    cacheCreationTokens: toNonNegInt(usage?.cache_creation_input_tokens),
  };
}

export function resolveProviderBaseUrl({
  providerId,
  baseUrl = null,
  baseUrlEnvVar = null,
  baseUrlPattern = null,
}) {
  let rawUrl = null;
  if (baseUrlEnvVar) {
    const envVal = process.env[baseUrlEnvVar];
    if (!envVal || !envVal.trim()) {
      throw new Error(
        `Missing required endpoint URL in environment variable "${baseUrlEnvVar}" for provider "${providerId}". Silent fallback to legacy endpoints is disabled.`
      );
    }
    rawUrl = envVal.trim();
  } else {
    if (!baseUrl || !String(baseUrl).trim()) {
      throw new Error(`Missing baseUrl for provider "${providerId}".`);
    }
    rawUrl = String(baseUrl).trim();
  }

  if (!/^https:\/\//i.test(rawUrl)) {
    throw new Error(`Invalid base URL for provider "${providerId}": must start with https://.`);
  }
  if (baseUrlPattern) {
    const re = new RegExp(baseUrlPattern, 'i');
    if (!re.test(rawUrl)) {
      throw new Error(
        `Invalid base URL for provider "${providerId}": must match required QwenCloud Singapore endpoint pattern (${baseUrlPattern}).`
      );
    }
  }
  return rawUrl.replace(/\/+$/, '');
}

/**
 * Zero-dependency provider-agnostic HTTP AI Adapter supporting:
 *   1. qwen (Alibaba Cloud Model Studio / QwenCloud Singapore OpenAI-compatible)
 *   2. gemini (Google Gemini generateContent API)
 *   3. openai_compatible (other OpenAI-compatible endpoints)
 *
 * Enforces env-var-only API keys, secret redaction, UsageQuotaGuard, and zero paid fallback.
 */
export class HttpAiAdapter {
  constructor({
    providerId,
    protocol = null, // 'openai_compatible' | 'gemini'
    baseUrl = null,
    baseUrlEnvVar = null,
    baseUrlPattern = null,
    modelId,
    modelVersion = 'unpinned',
    apiKeyEnvVar,
    maxOutputTokens = 4096,
    extraRequestBody = null,
    supportsTemperature = true,
    promptCaching = false,
    staticGlossaryBlock = null,
    explicitSystemCacheControl = false,
    anthropicVersion = '2023-06-01',
    timeoutMs = 120000,
    quotaGuard = null,
    fetchFn = globalThis.fetch,
  }) {
    if (!providerId || !modelId || !apiKeyEnvVar) {
      throw new Error('HttpAiAdapter requires providerId, modelId, and apiKeyEnvVar.');
    }
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) {
      throw new Error(`HttpAiAdapter requires positive integer maxOutputTokens, got ${maxOutputTokens}.`);
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`HttpAiAdapter requires positive integer timeoutMs, got ${timeoutMs}.`);
    }
    if (
      extraRequestBody !== null &&
      extraRequestBody !== undefined &&
      (typeof extraRequestBody !== 'object' || Array.isArray(extraRequestBody))
    ) {
      throw new Error('HttpAiAdapter extraRequestBody must be a plain object when provided.');
    }
    this.providerId = providerId;
    this.protocol =
      protocol ??
      (providerId === 'gemini'
        ? 'gemini'
        : providerId === 'anthropic'
          ? 'anthropic'
          : providerId === 'openai'
            ? 'openai'
            : 'openai_compatible');
    this.baseUrl = resolveProviderBaseUrl({ providerId, baseUrl, baseUrlEnvVar, baseUrlPattern });
    this.modelId = modelId;
    this.modelVersion = modelVersion;
    this.adapterVersion = '5a.1.0';
    this.apiKeyEnvVar = apiKeyEnvVar;
    this.maxOutputTokens = maxOutputTokens;
    this.extraRequestBody = extraRequestBody ? { ...extraRequestBody } : null;
    this.supportsTemperature = supportsTemperature !== false;
    this.promptCaching = Boolean(promptCaching);
    this.staticGlossaryBlock =
      typeof staticGlossaryBlock === 'string' && staticGlossaryBlock.length > 0
        ? staticGlossaryBlock
        : null;
    this.explicitSystemCacheControl = Boolean(explicitSystemCacheControl);
    this.anthropicVersion = anthropicVersion ?? '2023-06-01';
    this.timeoutMs = timeoutMs;
    this.quotaGuard = quotaGuard;
    this.fetchFn = fetchFn;
  }

  getApiKey() {
    const key = process.env[this.apiKeyEnvVar];
    if (!key || !key.trim()) {
      throw new AiAdapterError(
        `Missing API key in environment variable "${this.apiKeyEnvVar}" for provider "${this.providerId}".`,
        'AUTH_ERROR'
      );
    }
    return key.trim();
  }

  async translateWorkPackage(requestEnvelope) {
    const apiKey = this.getApiKey();
    const { systemPrompt, userPrompt, legacyCombinedPrompt } = compilePromptMessages(requestEnvelope, {
      promptCaching: this.promptCaching,
      staticGlossaryBlock: this.staticGlossaryBlock,
    });
    const estInputTokens = estimateConservativeInputTokens(
      this.promptCaching ? `${systemPrompt}\n${userPrompt}` : legacyCombinedPrompt
    );
    const reservedTokens = estInputTokens + this.maxOutputTokens;

    let reservation = null;
    if (this.quotaGuard) {
      reservation = await this.quotaGuard.acquireSlot(this.providerId, this.modelId, reservedTokens);
    }

    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let requestDispatched = false;

    try {
      let url;
      let headers;
      let body;

      if (this.protocol === 'gemini') {
        url = `${this.baseUrl}/models/${encodeURIComponent(this.modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        headers = { 'Content-Type': 'application/json' };
        body = JSON.stringify({
          ...(this.promptCaching ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
          contents: [
            {
              role: 'user',
              parts: [{ text: this.promptCaching ? userPrompt : legacyCombinedPrompt }],
            },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            ...(this.supportsTemperature ? { temperature: 0.2 } : {}),
            maxOutputTokens: this.maxOutputTokens,
          },
        });
      } else if (this.protocol === 'anthropic') {
        url = `${this.baseUrl}/messages`;
        headers = {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': this.anthropicVersion,
        };
        body = JSON.stringify({
          ...(this.extraRequestBody ?? {}),
          model: this.modelId,
          ...(this.supportsTemperature ? { temperature: 0.2 } : {}),
          max_tokens: this.maxOutputTokens,
          system: this.promptCaching
            ? [
                {
                  type: 'text',
                  text: systemPrompt,
                  cache_control: { type: 'ephemeral' },
                },
              ]
            : systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        });
      } else {
        url = `${this.baseUrl}/chat/completions`;
        headers = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        };
        body = JSON.stringify({
          ...(this.extraRequestBody ?? {}),
          model: this.modelId,
          ...(this.supportsTemperature ? { temperature: 0.2 } : {}),
          max_tokens: this.maxOutputTokens,
          response_format: { type: 'json_object' },
          messages: this.promptCaching
            ? [
                {
                  role: 'system',
                  content: this.explicitSystemCacheControl
                    ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
                    : systemPrompt,
                },
                { role: 'user', content: userPrompt },
              ]
            : [{ role: 'user', content: legacyCombinedPrompt }],
        });
      }

      if (typeof this.fetchFn !== 'function') {
        throw new AiAdapterError('HttpAiAdapter fetchFn is not callable.', 'INVALID_REQUEST');
      }

      requestDispatched = true;
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });

      const rawBody = await res.text();
      if (!res.ok) {
        if (this.quotaGuard && reservation) {
          this.quotaGuard.reconcileAttempt(reservation, {
            packageId: requestEnvelope.packageId,
            promptTokens: 0,
            completionTokens: 0,
            outcome: 'http_error',
            httpStatus: res.status,
          });
        }
        const safeMsg = redactSecret(rawBody.slice(0, 300), apiKey);
        if (
          res.status === 402 ||
          (res.status === 403 &&
            /AllocationQuota\.FreeTierOnly|FreeTierOnly|Arrearage|insufficient_balance|insufficient_quota|quota/i.test(
              rawBody
            ))
        ) {
          throw new QuotaExhaustedError(
            `Provider ${this.providerId}/${this.modelId} reported free quota exhaustion (HTTP ${res.status}). Paid fallback disabled.`,
            { providerId: this.providerId, modelId: this.modelId }
          );
        }
        if (res.status === 401 || res.status === 403) {
          throw new AiAdapterError(`Provider auth error (${res.status}): ${safeMsg}`, 'AUTH_ERROR');
        }
        if (res.status === 429) {
          if (/quota|exceeded|insufficient_quota|limit_requests/i.test(rawBody)) {
            throw new QuotaExhaustedError(
              `Provider ${this.providerId}/${this.modelId} reported free quota exhaustion (HTTP 429). Paid fallback disabled.`,
              { providerId: this.providerId, modelId: this.modelId }
            );
          }
          throw new AiAdapterError(`Provider rate limited (429): ${safeMsg}`, 'RATE_LIMITED');
        }
        if (res.status >= 500) {
          throw new AiAdapterError(`Provider transient ${res.status}: ${safeMsg}`, 'TRANSIENT_5XX');
        }
        throw new AiAdapterError(`Provider HTTP ${res.status}: ${safeMsg}`, 'INVALID_REQUEST');
      }

      let parsedResp;
      let contentText;
      let promptTokens = estInputTokens;
      let completionTokens = 0;
      let cachedInputTokens = 0;
      let cacheCreationTokens = 0;

      try {
        parsedResp = JSON.parse(rawBody);
        if (this.protocol === 'gemini') {
          contentText = parsedResp?.candidates?.[0]?.content?.parts?.[0]?.text;
          promptTokens = parsedResp?.usageMetadata?.promptTokenCount ?? estInputTokens;
          completionTokens = parsedResp?.usageMetadata?.candidatesTokenCount ?? 0;
        } else if (this.protocol === 'anthropic') {
          contentText =
            parsedResp?.content?.find((b) => b?.type === 'text')?.text ??
            parsedResp?.content?.[0]?.text;
          promptTokens = parsedResp?.usage?.input_tokens ?? estInputTokens;
          completionTokens = parsedResp?.usage?.output_tokens ?? 0;
        } else {
          contentText = parsedResp?.choices?.[0]?.message?.content;
          promptTokens = parsedResp?.usage?.prompt_tokens ?? estInputTokens;
          completionTokens = parsedResp?.usage?.completion_tokens ?? 0;
        }
        ({ cachedInputTokens, cacheCreationTokens } = extractCacheTokenUsage(
          this.protocol,
          parsedResp
        ));
      } catch (err) {
        if (this.quotaGuard && reservation) {
          this.quotaGuard.reconcileAttempt(reservation, {
            packageId: requestEnvelope.packageId,
            promptTokens: estInputTokens,
            completionTokens: this.maxOutputTokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            executionMode: 'sync',
            batchId: null,
            outcome: 'malformed_output',
            httpStatus: res.status,
            usageEstimated: true,
          });
        }
        throw new AiAdapterError(
          `Malformed provider JSON envelope: ${redactSecret(err.message, apiKey)}`,
          'MALFORMED_STRUCTURED_OUTPUT'
        );
      }

      const hasUsageMetadata = Boolean(
        this.protocol === 'gemini' ? parsedResp?.usageMetadata : parsedResp?.usage
      );

      let parsedPayload;
      try {
        parsedPayload =
          typeof contentText === 'string'
            ? JSON.parse(stripOptionalJsonFence(contentText))
            : contentText;
      } catch {
        if (this.quotaGuard && reservation) {
          this.quotaGuard.reconcileAttempt(reservation, {
            packageId: requestEnvelope.packageId,
            promptTokens,
            completionTokens: hasUsageMetadata ? completionTokens : this.maxOutputTokens,
            cachedInputTokens: hasUsageMetadata ? cachedInputTokens : 0,
            cacheCreationTokens: hasUsageMetadata ? cacheCreationTokens : 0,
            executionMode: 'sync',
            batchId: null,
            outcome: 'malformed_output',
            httpStatus: res.status,
            usageEstimated: !hasUsageMetadata,
          });
        }
        throw new AiAdapterError('Provider returned non-JSON translation content.', 'MALFORMED_STRUCTURED_OUTPUT');
      }

      if (!parsedPayload || !Array.isArray(parsedPayload.translations)) {
        const diagItems = (requestEnvelope.items ?? [])
          .map((it) => `${it.entryKey}::${it.field}`)
          .join(',');
        console.error(
          `[diag] MALFORMED_STRUCTURED_OUTPUT package=${requestEnvelope.packageId} items=${diagItems}`
        );
        console.error(
          `[diag] payload=${redactSecret(JSON.stringify(parsedPayload ?? null), apiKey).slice(0, 1500)}`
        );
        if (this.quotaGuard && reservation) {
          this.quotaGuard.reconcileAttempt(reservation, {
            packageId: requestEnvelope.packageId,
            promptTokens,
            completionTokens: hasUsageMetadata ? completionTokens : this.maxOutputTokens,
            cachedInputTokens: hasUsageMetadata ? cachedInputTokens : 0,
            cacheCreationTokens: hasUsageMetadata ? cacheCreationTokens : 0,
            executionMode: 'sync',
            batchId: null,
            outcome: 'malformed_output',
            httpStatus: res.status,
            usageEstimated: !hasUsageMetadata,
          });
        }
        throw new AiAdapterError('Provider JSON missing translations[] array.', 'MALFORMED_STRUCTURED_OUTPUT');
      }

      if (this.quotaGuard && reservation) {
        this.quotaGuard.reconcileAttempt(reservation, {
          packageId: requestEnvelope.packageId,
          promptTokens,
          completionTokens,
          cachedInputTokens,
          cacheCreationTokens,
          executionMode: 'sync',
          batchId: null,
          outcome: 'succeeded',
          httpStatus: res.status,
          usageEstimated: !hasUsageMetadata,
        });
      }

      return {
        schemaVersion: requestEnvelope.schemaVersion ?? '5a.1.0',
        envelopeType: 'response',
        requestId: requestEnvelope.requestId,
        packageId: requestEnvelope.packageId,
        packageFingerprint: requestEnvelope.packageFingerprint,
        providerId: this.providerId,
        modelId: this.modelId,
        modelVersion: this.modelVersion,
        adapterVersion: this.adapterVersion,
        promptVersion: requestEnvelope.promptVersion,
        translations: parsedPayload.translations,
        tokenUsage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedInputTokens,
          cacheCreationTokens,
          estimatedCostUsd: 0,
        },
        latencyMs: Math.max(1, Date.now() - startMs),
      };
    } catch (err) {
      if (this.quotaGuard && reservation && !reservation.settled) {
        if (requestDispatched) {
          const isTimeout = err?.name === 'AbortError';
          this.quotaGuard.reconcileAttempt(reservation, {
            packageId: requestEnvelope.packageId,
            promptTokens: estInputTokens,
            completionTokens: this.maxOutputTokens,
            outcome: isTimeout ? 'timeout' : 'network_error',
            httpStatus: null,
            usageEstimated: true,
          });
        } else {
          // Reliable pre-dispatch failure (request never sent): release slot without charging tokens
          this.quotaGuard.releaseSlot(this.providerId, this.modelId, reservation);
        }
      }
      if (err instanceof QuotaExhaustedError || err instanceof AiAdapterError) {
        throw err;
      }
      if (err?.name === 'AbortError') {
        throw new AiAdapterError(`Provider request timed out after ${this.timeoutMs}ms`, 'TIMEOUT');
      }
      throw new AiAdapterError(redactSecret(err?.message ?? String(err), apiKey), 'NETWORK_ERROR', err);
    } finally {
      clearTimeout(timer);
      if (this.quotaGuard && reservation && !reservation.released) {
        this.quotaGuard.releaseSlot(this.providerId, this.modelId, reservation);
      }
    }
  }
}
