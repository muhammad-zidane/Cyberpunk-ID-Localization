import { appendJsonlChecked, loadIncrementalJsonl } from './translation-storage.mjs';

export class QuotaExhaustedError extends Error {
  constructor(message, { providerId, modelId, usage, limits } = {}) {
    super(message);
    this.name = 'QuotaExhaustedError';
    this.errorClass = 'QUOTA_EXHAUSTED';
    this.retryable = false;
    this.providerId = providerId;
    this.modelId = modelId;
    this.usage = usage;
    this.limits = limits;
  }
}

/**
 * Tracks per-provider/per-model token & request usage in an append-only JSONL ledger,
 * enforces free-tier Hard Quota Guard (NEVER auto-fallbacks to paid tier),
 * and provides RPM/TPM sliding-window pacing + concurrency control.
 *
 * NOTE ON LIMITATIONS: Pre-flight token reservations rely on conservative character-based
 * heuristics (NOT an exact BPE tokenizer count). Actual token consumption is reconciled
 * from provider `usage` metadata whenever available; on timeout or post-dispatch network_error
 * without usage metadata, the full worst-case reservedTokens is charged (`usageEstimated: true`).
 */
export class UsageQuotaGuard {
  constructor({
    ledgerPath = null,
    quarantineDir = null,
    limits = {},
    allowPaidFallback = false,
    requireExplicitBudget = true,
  } = {}) {
    if (allowPaidFallback === true) {
      throw new Error('Automatic paid fallback is prohibited by project cost policy.');
    }
    this.ledgerPath = ledgerPath;
    this.allowPaidFallback = false;
    this.requireExplicitBudget = requireExplicitBudget !== false;
    this.limits = limits; // { "provider::model": { maxTotalTokens, maxRequests, rpm, tpm, maxConcurrency } }
    this.totals = new Map();
    this.recentRequests = new Map(); // key -> [{ ts, tokens }]
    this.inFlight = new Map();
    this.inFlightReservedTokens = new Map();

    if (this.ledgerPath) {
      const res = loadIncrementalJsonl({
        filePath: this.ledgerPath,
        sidecarPath: `${this.ledgerPath}.cache.gz`,
        quarantineDir,
        initState: () => new Map(),
        applyRecord: (totals, r) => {
          const key = `${r.providerId}::${r.modelId}`;
          const cur = totals.get(key) ?? {
            requestsUsed: 0,
            promptTokensUsed: 0,
            completionTokensUsed: 0,
            totalTokensUsed: 0,
            cachedInputTokensUsed: 0,
            cacheCreationTokensUsed: 0,
          };
          cur.requestsUsed += r.requests ?? 1;
          cur.promptTokensUsed += r.promptTokens ?? 0;
          cur.completionTokensUsed += r.completionTokens ?? 0;
          cur.totalTokensUsed += r.totalTokens ?? 0;
          cur.cachedInputTokensUsed += r.cachedInputTokens ?? 0;
          cur.cacheCreationTokensUsed += r.cacheCreationTokens ?? 0;
          totals.set(key, cur);
        },
        serializeState: (m) => [...m.entries()],
        deserializeState: (raw) => new Map(raw ?? []),
      });
      this.totals = res.state;
    }
  }

  getLimits(providerId, modelId) {
    return (
      this.limits[`${providerId}::${modelId}`] ??
      this.limits[providerId] ??
      this.limits.default ??
      {}
    );
  }

  getUsage(providerId, modelId) {
    return (
      this.totals.get(`${providerId}::${modelId}`) ?? {
        requestsUsed: 0,
        promptTokensUsed: 0,
        completionTokensUsed: 0,
        totalTokensUsed: 0,
        cachedInputTokensUsed: 0,
        cacheCreationTokensUsed: 0,
      }
    );
  }

  assertWithinQuota(providerId, modelId, estimatedTokens = 0) {
    if (typeof estimatedTokens !== 'number' || !Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      throw new QuotaExhaustedError(
        `Invalid estimatedTokens (${estimatedTokens}) for ${providerId}/${modelId}. Failing closed.`,
        { providerId, modelId }
      );
    }

    const lim = this.getLimits(providerId, modelId);
    const cur = this.getUsage(providerId, modelId);
    const key = `${providerId}::${modelId}`;
    const inFlightReq = this.inFlight.get(key) ?? 0;
    const inFlightTok = this.inFlightReservedTokens.get(key) ?? 0;

    if (this.requireExplicitBudget) {
      if (
        typeof lim.maxTotalTokens !== 'number' ||
        !Number.isFinite(lim.maxTotalTokens) ||
        lim.maxTotalTokens <= 0
      ) {
        throw new QuotaExhaustedError(
          `Missing or invalid maxTotalTokens budget for ${providerId}/${modelId}. Failing closed; paid fallback disabled.`,
          { providerId, modelId, usage: cur, limits: lim }
        );
      }
      if (
        lim.maxRequests !== null &&
        lim.maxRequests !== undefined &&
        (typeof lim.maxRequests !== 'number' || !Number.isFinite(lim.maxRequests) || lim.maxRequests <= 0)
      ) {
        throw new QuotaExhaustedError(
          `Invalid maxRequests budget for ${providerId}/${modelId}. Failing closed; paid fallback disabled.`,
          { providerId, modelId, usage: cur, limits: lim }
        );
      }
    }

    if (typeof lim.maxRequests === 'number' && cur.requestsUsed + inFlightReq + 1 > lim.maxRequests) {
      throw new QuotaExhaustedError(
        `Free-tier request quota exhausted for ${providerId}/${modelId} (used=${cur.requestsUsed}, inFlight=${inFlightReq}, cap=${lim.maxRequests}). Stopping cleanly; paid fallback disabled.`,
        { providerId, modelId, usage: cur, limits: lim }
      );
    }
    if (
      typeof lim.maxTotalTokens === 'number' &&
      cur.totalTokensUsed + inFlightTok + estimatedTokens > lim.maxTotalTokens
    ) {
      throw new QuotaExhaustedError(
        `Free-tier token quota exhausted for ${providerId}/${modelId} (used=${cur.totalTokensUsed}, inFlightReserved=${inFlightTok}, estNext=${estimatedTokens}, cap=${lim.maxTotalTokens}). Stopping cleanly; paid fallback disabled.`,
        { providerId, modelId, usage: cur, limits: lim }
      );
    }
  }

  async acquireSlot(providerId, modelId, estimatedTokens = 0, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms))) {
    this.assertWithinQuota(providerId, modelId, estimatedTokens);
    const key = `${providerId}::${modelId}`;
    const lim = this.getLimits(providerId, modelId);
    const maxConc = lim.maxConcurrency ?? 1;

    while ((this.inFlight.get(key) ?? 0) >= maxConc) {
      await sleepFn(25);
    }

    // Sliding 60s RPM/TPM pacing
    const now = Date.now();
    const window = (this.recentRequests.get(key) ?? []).filter((x) => now - x.ts < 60000);
    if (typeof lim.rpm === 'number' && window.length >= lim.rpm) {
      const waitMs = Math.max(10, 60000 - (now - window[0].ts) + 5);
      await sleepFn(waitMs);
    }
    const windowTokens = window.reduce((s, x) => s + x.tokens, 0);
    if (typeof lim.tpm === 'number' && window.length > 0 && windowTokens + estimatedTokens > lim.tpm) {
      const waitMs = Math.max(10, 60000 - (now - window[0].ts) + 5);
      await sleepFn(waitMs);
    }

    // Re-check hard quota right after waiting to prevent concurrent race past cap
    this.assertWithinQuota(providerId, modelId, estimatedTokens);

    this.inFlight.set(key, (this.inFlight.get(key) ?? 0) + 1);
    this.inFlightReservedTokens.set(key, (this.inFlightReservedTokens.get(key) ?? 0) + estimatedTokens);
    const updatedWin = (this.recentRequests.get(key) ?? []).filter((x) => Date.now() - x.ts < 60000);
    updatedWin.push({ ts: Date.now(), tokens: estimatedTokens });
    this.recentRequests.set(key, updatedWin);

    return {
      key,
      providerId,
      modelId,
      reservedTokens: estimatedTokens,
      released: false,
      settled: false,
    };
  }

  releaseSlot(providerId, modelId, reservation = null) {
    if (reservation) {
      if (reservation.released) return;
      reservation.released = true;
    }
    const key = `${providerId}::${modelId}`;
    const cur = this.inFlight.get(key) ?? 0;
    this.inFlight.set(key, Math.max(0, cur - 1));
    const resTok = reservation?.reservedTokens ?? 0;
    if (resTok > 0) {
      const curTok = this.inFlightReservedTokens.get(key) ?? 0;
      this.inFlightReservedTokens.set(key, Math.max(0, curTok - resTok));
    }
  }

  reconcileAttempt(
    reservation,
    {
      packageId = null,
      promptTokens = 0,
      completionTokens = 0,
      cachedInputTokens = 0,
      cacheCreationTokens = 0,
      executionMode = 'sync',
      batchId = null,
      outcome = 'succeeded',
      httpStatus = null,
      usageEstimated = false,
    } = {}
  ) {
    if (!reservation || reservation.settled) return null;
    reservation.settled = true;
    this.releaseSlot(reservation.providerId, reservation.modelId, reservation);
    return this.recordUsage({
      providerId: reservation.providerId,
      modelId: reservation.modelId,
      packageId,
      promptTokens,
      completionTokens,
      cachedInputTokens,
      cacheCreationTokens,
      executionMode,
      batchId,
      outcome,
      httpStatus,
      usageEstimated,
    });
  }

  recordUsage({
    providerId,
    modelId,
    packageId = null,
    promptTokens = 0,
    completionTokens = 0,
    cachedInputTokens = 0,
    cacheCreationTokens = 0,
    executionMode = 'sync',
    batchId = null,
    outcome = 'succeeded',
    httpStatus = null,
    usageEstimated = false,
  }) {
    const key = `${providerId}::${modelId}`;
    const totalTokens = promptTokens + completionTokens;
    const cur = this.getUsage(providerId, modelId);
    const next = {
      requestsUsed: cur.requestsUsed + 1,
      promptTokensUsed: cur.promptTokensUsed + promptTokens,
      completionTokensUsed: cur.completionTokensUsed + completionTokens,
      totalTokensUsed: cur.totalTokensUsed + totalTokens,
      cachedInputTokensUsed: cur.cachedInputTokensUsed + cachedInputTokens,
      cacheCreationTokensUsed: cur.cacheCreationTokensUsed + cacheCreationTokens,
    };
    this.totals.set(key, next);

    if (this.ledgerPath) {
      appendJsonlChecked(this.ledgerPath, {
        schemaVersion: '5a.1.0',
        providerId,
        modelId,
        packageId,
        requests: 1,
        promptTokens,
        completionTokens,
        totalTokens,
        cachedInputTokens,
        cacheCreationTokens,
        executionMode,
        batchId,
        outcome,
        httpStatus,
        usageEstimated: Boolean(usageEstimated),
        estimatedCostUsd: 0,
        timestamp: new Date().toISOString(),
      });
    }
    return next;
  }

  getSummary() {
    const out = {};
    for (const [key, usage] of this.totals.entries()) {
      const [providerId, modelId] = key.split('::');
      const lim = this.getLimits(providerId, modelId);
      out[key] = {
        ...usage,
        inFlightRequests: this.inFlight.get(key) ?? 0,
        inFlightReservedTokens: this.inFlightReservedTokens.get(key) ?? 0,
        maxTotalTokens: lim.maxTotalTokens ?? null,
        maxRequests: lim.maxRequests ?? null,
        remainingTokens: typeof lim.maxTotalTokens === 'number' ? Math.max(0, lim.maxTotalTokens - usage.totalTokensUsed) : null,
        remainingRequests: typeof lim.maxRequests === 'number' ? Math.max(0, lim.maxRequests - usage.requestsUsed) : null,
      };
    }
    return out;
  }
}
