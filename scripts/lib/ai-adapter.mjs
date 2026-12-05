import { validateAgainstSchema } from './schema-validator.mjs';

export const RETRYABLE_ERROR_CLASSES = new Set([
  'TIMEOUT',
  'RATE_LIMITED',
  'TRANSIENT_5XX',
  'NETWORK_ERROR',
  'MALFORMED_STRUCTURED_OUTPUT',
]);

export class AiAdapterError extends Error {
  constructor(message, errorClass, cause = null) {
    super(message);
    this.name = 'AiAdapterError';
    this.errorClass = errorClass;
    this.retryable = RETRYABLE_ERROR_CLASSES.has(errorClass);
    this.cause = cause;
  }
}

export function validateAiResponseAlignment(requestEnvelope, responseEnvelope, aiEnvelopeSchema = null) {
  if (aiEnvelopeSchema) {
    const val = validateAgainstSchema(aiEnvelopeSchema, responseEnvelope);
    if (!val.passed) {
      throw new AiAdapterError(
        `AI response failed ai-envelope schema: ${val.errors.join('; ')}`,
        'MALFORMED_STRUCTURED_OUTPUT'
      );
    }
  }
  if (responseEnvelope.envelopeType !== 'response') {
    throw new AiAdapterError('Expected envelopeType="response"', 'MALFORMED_STRUCTURED_OUTPUT');
  }

  const reqKeys = new Set(
    (requestEnvelope.items ?? []).map((it) => `${it.entryKey}::${it.field}`)
  );
  const resList = responseEnvelope.translations ?? [];
  const resKeys = new Set();
  for (const tr of resList) {
    const k = `${tr.entryKey}::${tr.field}`;
    if (!reqKeys.has(k)) {
      throw new AiAdapterError(`Unexpected translation key in AI response: ${k}`, 'MALFORMED_STRUCTURED_OUTPUT');
    }
    if (resKeys.has(k)) {
      throw new AiAdapterError(`Duplicate translation key in AI response: ${k}`, 'MALFORMED_STRUCTURED_OUTPUT');
    }
    resKeys.add(k);
  }
  if (resKeys.size !== reqKeys.size) {
    throw new AiAdapterError(
      `AI response item count mismatch: expected ${reqKeys.size}, got ${resKeys.size}`,
      'MALFORMED_STRUCTURED_OUTPUT'
    );
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function invokeAdapterWithRetry(
  adapter,
  requestEnvelope,
  {
    aiEnvelopeSchema = null,
    retryPolicy = { maxAdapterRetries: 3, baseBackoffMs: 200, maxBackoffMs: 5000 },
    sleepFn = defaultSleep,
  } = {}
) {
  if (aiEnvelopeSchema) {
    const reqVal = validateAgainstSchema(aiEnvelopeSchema, requestEnvelope);
    if (!reqVal.passed) {
      throw new AiAdapterError(`Invalid AI request envelope: ${reqVal.errors.join('; ')}`, 'INVALID_REQUEST');
    }
  }

  const maxAttempts = 1 + (retryPolicy.maxAdapterRetries ?? 3);
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await adapter.translateWorkPackage(requestEnvelope, { attempt });
      validateAiResponseAlignment(requestEnvelope, response, aiEnvelopeSchema);
      return { response, attempts: attempt };
    } catch (err) {
      if (err?.retryable === false && !(err instanceof AiAdapterError)) {
        throw err;
      }
      const adapterErr =
        err instanceof AiAdapterError
          ? err
          : new AiAdapterError(err?.message ?? String(err), 'NETWORK_ERROR', err);
      lastErr = adapterErr;

      if (!adapterErr.retryable || attempt >= maxAttempts) {
        throw adapterErr;
      }

      const delay = Math.min(
        retryPolicy.maxBackoffMs ?? 5000,
        (retryPolicy.baseBackoffMs ?? 200) * 2 ** (attempt - 1)
      );
      if (delay > 0) await sleepFn(delay);
    }
  }

  throw lastErr;
}
