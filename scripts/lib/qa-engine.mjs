import { findMatchingApprovedTerms, isKeepEnglishTermPresent } from './glossary-store.mjs';
import { checkTier1TmIntegrity, lookupTmMatch } from './tm-store.mjs';
import { sha256Upper } from './translation-storage.mjs';

/**
 * Tier 1 Hard Structural Gate (universal: AI output, TM reuse, DNT, and human overrides).
 * Delegates to checkTier1TmIntegrity as the single source of truth (including newline parity).
 */
export function validateTier1StructuralGate({ sourceText, candidateText }) {
  return checkTier1TmIntegrity(sourceText, candidateText);
}

/**
 * Conservative heuristic for ui_credits: person names & crew stay English;
 * section titles/UI headers may be translated.
 */
export function isCreditsPersonOrCrewDnt(entry, glossaryStore) {
  const sk = String(entry?.secondaryKey ?? '');
  if (entry?.category !== 'ui_credits' && !sk.startsWith('UI-Credits')) return false;
  if (/Title|Header|Section|Role/i.test(sk)) return false;
  const policy = glossaryStore?.stylePolicies?.creditsPolicy?.personNamesAndCrew;
  return policy === 'keep_english';
}

/**
 * Legal EULA DNT guard (61,921-char CDPR EULA contract — never translate via AI).
 */
export function isLegalEulaDnt(entry) {
  const sk = String(entry?.secondaryKey ?? '');
  if (sk === 'UI-EULA-EULAFullText') return true;
  if (entry?.kind === 'onscreen' && String(entry?.entryId ?? '') === '97053') return true;
  return false;
}

/**
 * Raw editor clipboard JSON DNT guard.
 */
export function isRawDebugJsonDnt(sourceText) {
  return (
    typeof sourceText === 'string' &&
    sourceText.includes('"RootType": "toolsprvSingleElementClipboardHolder"')
  );
}

/**
 * ASCII terminal loading animation DNT guard (e.g., Breach Protocol //ROOT ... 25+ dots)
 * that triggers LLM JSON repetition-loop failures.
 */
export function isAsciiTerminalAnimationDnt(sourceText) {
  return (
    typeof sourceText === 'string' &&
    /^\/\/[A-Z0-9_]+/m.test(sourceText) &&
    /(?:\.\s*){25,}/.test(sourceText)
  );
}

export function normalizeDepotPath(p) {
  let s = String(p ?? '').trim();
  s = s.replace(/^(?:base|ep1)::/i, '');
  s = s.replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/^\\+/, '');
  return s.toLowerCase();
}

export function isValidWemResPath(p) {
  if (typeof p !== 'string') return false;
  if (p.length === 0 || p !== p.trim()) return false;
  if (!/\.wem$/i.test(p)) return false;
  if (/[\r\n\t\0]/.test(p)) return false;
  const base = p.split(/[\\/]/).pop() ?? '';
  if (!/\.wem$/i.test(base)) return false;
  const stem = base.slice(0, -4);
  if (stem.length === 0 || stem.trim().length === 0 || stem !== stem.trim()) return false;
  if (/^\.+$/.test(stem)) return false;
  return true;
}

/**
 * Four K4 files with 100% [db_db] and 0 WEM that are deferred to human review
 * rather than automatic DNT.
 */
export const DEFERRED_DEBUG_REVIEW_FILES = new Set([
  'base\\localization\\en-us\\subtitles\\quest\\mq000\\mq000_02_decorations.json',
  'base\\localization\\en-us\\subtitles\\open_world\\street_stories\\rey_101_bouncer.json',
  'base\\localization\\en-us\\subtitles\\open_world\\street_stories\\rey_101_phone_call.json',
  'base\\localization\\en-us\\subtitles\\open_world\\street_stories\\wat_kab_102_car_interaction_001.json',
]);

const CHICKEN_TEST_FILE_RE = /(?:^|[\\/])[^\\/]*chicken_?test[^\\/]*\.json$/i;
const CHICKEN_TEST_SCENE_RE = /chicken_?test/i;

/**
 * Inspects ContextBundle voiceover & length evidence (not raw archive binary listing)
 * to determine whether valid .wem audio paths are mapped for this entry.
 *
 * - Tier A ('wem_path_and_duration'): valid .wem path in chunkRecords + positive non-conflicting lengthContext
 * - Tier B ('wem_path_only'): valid .wem path in chunkRecords without positive lengthContext
 * - 'voiceovermap_without_wem': voiceovermap evidence or empty/non-.wem chunkRecords only (NOT valid WEM audio)
 * - 'none': no voiceover evidence
 */
export function inspectWemAudioEvidence(entry) {
  const chunks = Array.isArray(entry?.voiceoverContext?.chunkRecords)
    ? entry.voiceoverContext.chunkRecords
    : [];
  const hasWemPath = chunks.some(
    (c) => isValidWemResPath(c?.femaleResPath) || isValidWemResPath(c?.maleResPath)
  );
  const lc = entry?.lengthContext;
  const hasPositiveLength = Boolean(
    lc &&
      lc.lengthConflict !== true &&
      ((typeof lc.femaleLength === 'number' && Number.isFinite(lc.femaleLength) && lc.femaleLength > 0) ||
        (typeof lc.maleLength === 'number' && Number.isFinite(lc.maleLength) && lc.maleLength > 0))
  );
  const hasVoiceoverMap = Boolean(
    chunks.length > 0 ||
      (Array.isArray(entry?.evidence) &&
        entry.evidence.some((ev) => ev?.sourceKind === 'voiceovermap'))
  );

  let status = 'none';
  if (hasWemPath && hasPositiveLength) {
    status = 'wem_path_and_duration';
  } else if (hasWemPath) {
    status = 'wem_path_only';
  } else if (hasVoiceoverMap) {
    status = 'voiceovermap_without_wem';
  }

  return {
    hasWemAudio: hasWemPath,
    hasWemPath,
    hasPositiveLength,
    hasVoiceoverMapOnly: !hasWemPath && hasVoiceoverMap,
    status,
  };
}

/**
 * Returns true when ContextBundle maps at least one valid .wem path in voiceoverContext.chunkRecords.
 */
export function hasMappedWemAudio(entry) {
  return inspectWemAudioEvidence(entry).hasWemAudio;
}

/**
 * File-level DNT guard for chicken_test / chickentest subtitle debug files.
 * Requires verified chicken_test scene context and no mapped .wem audio.
 * Never matches generic *_test.json or *_setup.json files.
 */
export function isChickenTestFileDnt(entry) {
  if (entry?.kind !== 'subtitle') return false;
  const depotPath = normalizeDepotPath(entry?.depotPath);
  if (!CHICKEN_TEST_FILE_RE.test(depotPath)) return false;
  if (hasMappedWemAudio(entry)) return false;
  const sc = entry?.sceneContext;
  if (!sc || typeof sc !== 'object') return false;
  const selectedScenePath = typeof sc.selectedScenePath === 'string' ? sc.selectedScenePath.trim() : '';
  if (!selectedScenePath || !CHICKEN_TEST_SCENE_RE.test(selectedScenePath)) {
    return false;
  }
  if (!Array.isArray(sc.candidateScenes) || sc.candidateScenes.length === 0) {
    return false;
  }
  const normalizedCandidates = new Set();
  for (const c of sc.candidateScenes) {
    if (!c || typeof c.scenePath !== 'string') return false;
    const cp = c.scenePath.trim();
    if (!cp || !CHICKEN_TEST_SCENE_RE.test(cp)) return false;
    normalizedCandidates.add(normalizeDepotPath(cp));
  }
  if (!normalizedCandidates.has(normalizeDepotPath(selectedScenePath))) {
    return false;
  }
  if (sc.multiSceneShared === true && normalizedCandidates.size < 2) {
    return false;
  }
  return true;
}

/**
 * Entry-level DNT guard for [db_db]-prefixed strings without mapped .wem audio,
 * excluding the 4 deferred K4 files.
 */
export function isDebugPrefixEntryDnt(entry, sourceText) {
  if (typeof sourceText !== 'string' || !sourceText.startsWith('[db_db]')) return false;
  if (hasMappedWemAudio(entry)) return false;
  if (DEFERRED_DEBUG_REVIEW_FILES.has(normalizeDepotPath(entry?.depotPath))) return false;
  return true;
}

/**
 * Returns true when a non-DNT entry contains [db_db] and has mapped WEM audio
 * (e.g. the 15 mq062_15_escape_exit_cellblock.json entries). Always routes to P1 human review
 * regardless of contextConfidence.
 */
export function isWemDebugTagP1Review(entry, sourceText) {
  return (
    typeof sourceText === 'string' &&
    sourceText.includes('[db_db]') &&
    hasMappedWemAudio(entry)
  );
}

/**
 * Returns true when a non-DNT entry belongs to one of the 4 deferred K4 debug files
 * and contains [db_db].
 */
export function isDeferredDebugReviewEntry(entry, sourceText) {
  return (
    typeof sourceText === 'string' &&
    sourceText.includes('[db_db]') &&
    DEFERRED_DEBUG_REVIEW_FILES.has(normalizeDepotPath(entry?.depotPath))
  );
}

/**
 * Shared DNT Hard Guard evaluated BEFORE TM / patch / human override resolution.
 */
export function evaluateDntHardGuard({ entry, sourceText = '', glossaryStore, dntExplicitExceptions = [] }) {
  let dntReason = null;
  if (isLegalEulaDnt(entry)) {
    dntReason = 'LEGAL_EULA_DNT';
  } else if (isRawDebugJsonDnt(sourceText)) {
    dntReason = 'RAW_DEBUG_JSON_DNT';
  } else if (isAsciiTerminalAnimationDnt(sourceText)) {
    dntReason = 'ASCII_TERMINAL_ANIMATION_DNT';
  } else if (isCreditsPersonOrCrewDnt(entry, glossaryStore)) {
    dntReason = 'CREDITS_PERSON_OR_CREW_DNT';
  } else if (isChickenTestFileDnt(entry)) {
    dntReason = 'CHICKEN_TEST_FILE_DNT';
  } else if (isDebugPrefixEntryDnt(entry, sourceText)) {
    dntReason = 'DEBUG_PREFIX_ENTRY_DNT';
  }

  if (!dntReason) {
    return {
      isDnt: false,
      blocked: false,
      exceptionUsed: null,
      reason: null,
    };
  }

  const exceptions = Array.isArray(dntExplicitExceptions) ? dntExplicitExceptions : [];
  const sk = String(entry?.secondaryKey ?? '');
  const ek = entry?.entryKey ?? null;
  const matched = exceptions.find(
    (ex) =>
      ex &&
      typeof ex.approvedBy === 'string' &&
      ex.approvedBy.trim().length > 0 &&
      typeof ex.reason === 'string' &&
      ex.reason.trim().length > 0 &&
      ((ex.entryKey && ek && ex.entryKey === ek) ||
        (ex.secondaryKey && sk && ex.secondaryKey === sk))
  );

  if (matched) {
    return {
      isDnt: true,
      blocked: false,
      exceptionUsed: matched,
      reason: `DNT_EXPLICIT_EXCEPTION_USED (approvedBy=${matched.approvedBy})`,
    };
  }

  return {
    isDnt: true,
    blocked: true,
    exceptionUsed: null,
    reason: dntReason,
  };
}

export function runPreAiCheck({
  entry,
  field,
  sourceText,
  contextBundle,
  glossaryStore,
  tmStore,
  expectedBaselineSha256,
  entryFingerprint,
  pipelineCfg,
  rejectionIndex = null,
  effectiveCategory = null,
}) {
  if (typeof sourceText !== 'string' || sourceText.length === 0) {
    return { action: 'skip_empty', glossaryHits: [], tmMatch: null };
  }

  const glossaryHits = glossaryStore ? findMatchingApprovedTerms(glossaryStore, sourceText) : [];

  // DNT Hard Guard MUST run BEFORE TM lookup
  const dnt = evaluateDntHardGuard({
    entry,
    sourceText,
    glossaryStore,
    dntExplicitExceptions: pipelineCfg?.assembly?.dntExplicitExceptions ?? [],
  });
  if (dnt.blocked) {
    const tier1 = validateTier1StructuralGate({ sourceText, candidateText: sourceText });
    if (tier1.passed) {
      return {
        action: 'keep_english_credits',
        glossaryHits,
        tmMatch: null,
        dnt,
      };
    }
  }

  const rejectedHashes = rejectionIndex?.get(`${entry.entryKey}::${field}`)?.rejectedHashes ?? null;

  if (tmStore) {
    const tmMatch = lookupTmMatch(tmStore, {
      entryKey: entry.entryKey,
      field,
      sourceText,
      category: effectiveCategory ?? entry.category,
      kind: entry.kind,
      contextBundle,
      expectedBaselineSha256,
      glossaryVersion: glossaryStore?.glossaryVersion ?? null,
      entryFingerprint,
      rejectedHashes,
    });
    if (tmMatch.hit) {
      return {
        action: 'use_tm',
        tmMatch,
        glossaryHits,
      };
    }
  }

  return {
    action: 'translate_ai',
    glossaryHits,
    tmMatch: null,
  };
}

/**
 * Post-AI Two-Tier QA Engine:
 *   - Tier 1 Hard Structural Gate (blocking)
 *   - Tier 2 Glossary/DNT compliance (blocking for retry, then P0)
 *   - Tier 2 Uncalibrated Soft Warnings (CPS/length ratio/omission/expansion/English leak) -> NEVER hard gate
 *   - Context/model uncertainty kept strictly separate from qaScore
 */
export function runPostAiQa({
  item,
  candidateTranslation,
  rawModelConfidence = null,
  uncertaintyReason = null,
  contextBundle,
  glossaryHits = [],
  pipelineCfg,
  qaAttempt = 1,
  rejectedHashes = null,
}) {
  const findings = [];
  const sourceText = item.sourceText;

  // 0. Absolute Rejection Memory Guard (blocks repeating human-rejected translation)
  if (rejectedHashes && typeof candidateTranslation === 'string' && rejectedHashes.has(sha256Upper(candidateTranslation))) {
    findings.push({
      tier: 'tier1_hard',
      severity: 'error',
      code: 'REJECTED_CANDIDATE_REPEAT',
      message: 'Candidate matches a previously human-rejected translation for this slot.',
    });
  }

  // 1. Tier 1 Hard Structural Gate
  const tier1 = validateTier1StructuralGate({ sourceText, candidateText: candidateTranslation });
  for (const err of tier1.errors) {
    findings.push({ tier: 'tier1_hard', severity: 'error', code: 'TIER1_STRUCTURAL', message: err });
  }

  // 2. Tier 2 Glossary & DNT enforcement
  const lowerCand = String(candidateTranslation ?? '').toLowerCase();
  for (const term of glossaryHits) {
    if (term.policy === 'keep_english') {
      if (!isKeepEnglishTermPresent(term, candidateTranslation)) {
        findings.push({
          tier: 'tier2_glossary',
          severity: 'error',
          code: 'GLOSSARY_DNT_MISSING',
          message: `Keep-English term "${term.source}" missing from translation.`,
        });
      }
    }
    for (const forbidden of term.forbiddenTranslations ?? []) {
      if (forbidden && lowerCand.includes(forbidden.toLowerCase())) {
        findings.push({
          tier: 'tier2_glossary',
          severity: 'error',
          code: 'GLOSSARY_FORBIDDEN_TERM',
          message: `Forbidden translation "${forbidden}" used for term "${term.source}".`,
        });
      }
    }
  }

  // 3. Tier 2 Uncalibrated Soft Warnings (NEVER hard gate!)
  const thresholds = pipelineCfg?.qaThresholds ?? {};
  const candLen = String(candidateTranslation ?? '').length;
  const srcLen = sourceText.length;

  if (srcLen >= 12 && candLen > 0) {
    const ratio = candLen / srcLen;
    if (thresholds.maxLengthRatioSoftWarning && ratio > thresholds.maxLengthRatioSoftWarning) {
      findings.push({
        tier: 'tier2_soft_warning',
        severity: 'warning',
        code: 'SOFT_LENGTH_EXPANSION',
        message: `Uncalibrated length ratio ${ratio.toFixed(2)} > ${thresholds.maxLengthRatioSoftWarning}.`,
      });
    } else if (thresholds.minLengthRatioSoftWarning && ratio < thresholds.minLengthRatioSoftWarning) {
      findings.push({
        tier: 'tier2_soft_warning',
        severity: 'warning',
        code: 'SOFT_LENGTH_OMISSION',
        message: `Uncalibrated length ratio ${ratio.toFixed(2)} < ${thresholds.minLengthRatioSoftWarning}.`,
      });
    }
  }

  // CPS soft warning against verified positive VO duration (>= 0; skip -1 sentinels!)
  const lenCtx = contextBundle?.lengthContext;
  if (lenCtx && thresholds.maxCpsSoftWarning) {
    const dur =
      item.field === 'maleVariant'
        ? lenCtx.maleLength
        : lenCtx.femaleLength;
    if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) {
      const cps = candLen / dur;
      if (cps > thresholds.maxCpsSoftWarning) {
        findings.push({
          tier: 'tier2_soft_warning',
          severity: 'warning',
          code: 'SOFT_SUBTITLE_CPS',
          message: `Uncalibrated CPS ${cps.toFixed(1)} > ${thresholds.maxCpsSoftWarning} (VO=${dur.toFixed(2)}s).`,
        });
      }
    }
  }

  // Conservative untranslated English leak check (soft warning only)
  if (
    srcLen >= 20 &&
    String(candidateTranslation ?? '').trim().toLowerCase() === sourceText.trim().toLowerCase() &&
    glossaryHits.every((t) => t.policy !== 'keep_english')
  ) {
    findings.push({
      tier: 'tier2_soft_warning',
      severity: 'warning',
      code: 'SOFT_UNTRANSLATED_VERBATIM',
      message: 'Translation matches source verbatim; verify if keep_english was intended.',
    });
  }

  // Protect non-DNT [db_db] entries (e.g. WEM-backed mq062_15 or deferred K4) from auto-pass
  if (typeof sourceText === 'string' && sourceText.includes('[db_db]')) {
    findings.push({
      tier: 'tier2_soft_warning',
      severity: 'warning',
      code: 'DEBUG_TAG_REQUIRES_HUMAN_REVIEW',
      message:
        'Source contains [db_db] outside automatic DNT (WEM audio or deferred K4); requires human review.',
    });
  }

  const hasTier1Error = findings.some((f) => f.tier === 'tier1_hard' && f.severity === 'error');
  const hasTier2Error = findings.some((f) => f.tier === 'tier2_glossary' && f.severity === 'error');
  const hasSoftWarning = findings.some((f) => f.severity === 'warning');

  const errorPenalty = findings.filter((f) => f.severity === 'error').length * 35;
  const warnPenalty = findings.filter((f) => f.severity === 'warning').length * 10;
  const qaScore = Math.max(0, 100 - errorPenalty - warnPenalty);

  const hardGatePassed = !hasTier1Error;
  const maxQaRetries = pipelineCfg?.retryPolicy?.maxQaRetries ?? 2;

  const ctxConf = contextBundle?.contextConfidence ?? 'insufficient_context';
  const isWemDebugP1 = isWemDebugTagP1Review(contextBundle, sourceText);
  const hasContextRisk =
    ctxConf === 'insufficient_context' ||
    ctxConf === 'ambiguous' ||
    ctxConf === 'inferred_vo_only' ||
    Boolean(contextBundle?.voiceoverContext?.genderedVoConflict) ||
    Boolean(uncertaintyReason) ||
    isWemDebugP1;

  let routingDecision = 'auto_pass';
  let reviewPriority = null;

  if (hasTier1Error || hasTier2Error) {
    if (qaAttempt <= maxQaRetries) {
      routingDecision = 'retry_with_feedback';
    } else {
      routingDecision = 'route_human_review';
      reviewPriority = 'P0_BLOCKED';
    }
  } else if (hasContextRisk) {
    routingDecision = 'route_human_review';
    reviewPriority = 'P1_INSUFFICIENT_CONTEXT';
  } else if (hasSoftWarning) {
    routingDecision = 'route_human_review';
    reviewPriority = 'P2_HIGH_VISIBILITY';
  }

  return {
    hardGatePassed,
    qaScore,
    contextConfidence: ctxConf,
    rawModelConfidence,
    uncertaintyReason,
    routingDecision,
    reviewPriority,
    findings,
  };
}
