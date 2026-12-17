import { classifyOnScreenEntry } from './inventory-classifier.mjs';
import { resolveCharacterProfile } from './glossary-store.mjs';
import { evaluateDntHardGuard, isWemDebugTagP1Review } from './qa-engine.mjs';

export const VALID_WAVES = [
  'wave0_dnt_legal',
  'wave1_ui_systems',
  'wave2_main_quest',
  'wave3_side_lore_journal',
  'wave4_open_world_voicesets',
  'wave5_p1_risk',
];

const WAVE1_ONSCREEN_CATS = new Set([
  'ui_menu_settings',
  'tutorial_help',
  'gameplay_systems',
  'items_equipment',
  'media_ui',
  'ui_credits',
]);

function mapDntReasonToSubReason(reason) {
  if (reason === 'LEGAL_EULA_DNT') return 'legalEulaDnt';
  if (reason === 'RAW_DEBUG_JSON_DNT') return 'rawDebugJsonDnt';
  if (reason === 'ASCII_TERMINAL_ANIMATION_DNT') return 'asciiTerminalAnimationDnt';
  if (reason === 'CHICKEN_TEST_FILE_DNT') return 'chickenTestFileDnt';
  if (reason === 'DEBUG_PREFIX_ENTRY_DNT') return 'debugPrefixEntryDnt';
  return 'creditsDnt';
}

/**
 * Exhaustive, mutually exclusive wave assignment for every active entryKey.
 * Evaluates DNT Hard Guard per non-empty slot so asymmetric dual-variant entries
 * never lose valid non-DNT sibling slots.
 * Guarantees 100% dataset reconciliation (0 missing, 0 double-counted).
 */
export function assignProductionWave({
  bundle,
  femaleVariant = '',
  maleVariant = '',
  glossaryStore,
  dntExplicitExceptions = [],
}) {
  const effectiveCategory =
    bundle.kind === 'onscreen'
      ? classifyOnScreenEntry(bundle.secondaryKey).category
      : bundle.category;

  const nonEmptySlots = [];
  if (typeof femaleVariant === 'string' && femaleVariant.length > 0) {
    nonEmptySlots.push({ field: 'femaleVariant', sourceText: femaleVariant });
  }
  if (typeof maleVariant === 'string' && maleVariant.length > 0) {
    nonEmptySlots.push({ field: 'maleVariant', sourceText: maleVariant });
  }

  if (nonEmptySlots.length === 0) {
    return {
      wave: 'wave0_dnt_legal',
      subReason: 'empty',
      effectiveCategory,
      p1Cluster: null,
      slotDntBreakdown: [],
      dntSlotCount: 0,
      eligibleSlotCount: 0,
    };
  }

  const slotDntBreakdown = [];
  const eligibleSlots = [];
  for (const slot of nonEmptySlots) {
    const dnt = evaluateDntHardGuard({
      entry: bundle,
      sourceText: slot.sourceText,
      glossaryStore,
      dntExplicitExceptions,
    });
    if (dnt.blocked) {
      slotDntBreakdown.push({
        field: slot.field,
        reason: dnt.reason,
        subReason: mapDntReasonToSubReason(dnt.reason),
      });
    } else {
      eligibleSlots.push(slot);
    }
  }

  if (eligibleSlots.length === 0) {
    return {
      wave: 'wave0_dnt_legal',
      subReason: slotDntBreakdown[0].subReason,
      effectiveCategory,
      p1Cluster: null,
      slotDntBreakdown,
      dntSlotCount: slotDntBreakdown.length,
      eligibleSlotCount: 0,
    };
  }

  const conf = bundle.contextConfidence;
  const hasWemDebugP1 = eligibleSlots.some((s) => isWemDebugTagP1Review(bundle, s.sourceText));
  const isP1 =
    conf === 'insufficient_context' ||
    conf === 'ambiguous' ||
    conf === 'inferred_vo_only' ||
    Boolean(bundle.voiceoverContext?.genderedVoConflict) ||
    hasWemDebugP1;

  if (isP1) {
    let p1Cluster = 'P1-D_unmatched_or_vo_conflict';
    if (bundle.kind === 'onscreen') p1Cluster = 'P1-A_unkeyed_onscreen';
    else if (conf === 'ambiguous') p1Cluster = 'P1-B_ambiguous_subtitle';
    else if (conf === 'inferred_vo_only') p1Cluster = 'P1-C_inferred_vo_only';
    return {
      wave: 'wave5_p1_risk',
      subReason: null,
      effectiveCategory,
      p1Cluster,
      slotDntBreakdown,
      dntSlotCount: slotDntBreakdown.length,
      eligibleSlotCount: eligibleSlots.length,
    };
  }

  if (bundle.kind === 'onscreen' && WAVE1_ONSCREEN_CATS.has(effectiveCategory)) {
    return {
      wave: 'wave1_ui_systems',
      subReason: null,
      effectiveCategory,
      p1Cluster: null,
      slotDntBreakdown,
      dntSlotCount: slotDntBreakdown.length,
      eligibleSlotCount: eligibleSlots.length,
    };
  }

  if (
    bundle.kind === 'subtitle' &&
    (effectiveCategory === 'quest_main' || effectiveCategory === 'quest_ep1_overlay')
  ) {
    return {
      wave: 'wave2_main_quest',
      subReason: null,
      effectiveCategory,
      p1Cluster: null,
      slotDntBreakdown,
      dntSlotCount: slotDntBreakdown.length,
      eligibleSlotCount: eligibleSlots.length,
    };
  }

  if (
    (bundle.kind === 'onscreen' &&
      (effectiveCategory === 'story_quest_lore' || effectiveCategory === 'needs_review_unkeyed')) ||
    (bundle.kind === 'subtitle' &&
      (effectiveCategory === 'quest_side' || effectiveCategory === 'quest_minor'))
  ) {
    return {
      wave: 'wave3_side_lore_journal',
      subReason: null,
      effectiveCategory,
      p1Cluster: null,
      slotDntBreakdown,
      dntSlotCount: slotDntBreakdown.length,
      eligibleSlotCount: eligibleSlots.length,
    };
  }

  return {
    wave: 'wave4_open_world_voicesets',
    subReason: null,
    effectiveCategory,
    p1Cluster: null,
    slotDntBreakdown,
    dntSlotCount: slotDntBreakdown.length,
    eligibleSlotCount: eligibleSlots.length,
  };
}

/**
 * Compiles a context-rich, token-efficient AiEnvelope (schemaVersion 5a.1.0)
 * from a WorkPackage and its resolved items.
 */
export function compileWorkPackageRequest({
  workPackage,
  chunkItems,
  glossaryStore,
  pipelineCfg,
  adapter,
  requestId,
  wave = 'wave_unspecified',
  referenceHints = [],
  rejectionIndex = null,
}) {
  const glossaryMap = new Map();
  const profileMap = new Map();

  for (const item of chunkItems) {
    for (const term of item.glossaryHits ?? []) {
      if (!glossaryMap.has(term.termId)) {
        glossaryMap.set(term.termId, {
          termId: term.termId,
          source: term.source,
          target: term.target,
          policy: term.policy,
          definition: term.definition ?? null,
          forbiddenTranslations: term.forbiddenTranslations ?? [],
        });
      }
    }
    const sc = item.bundle?.sceneContext;
    for (const actorName of [sc?.speakerActorName, sc?.addresseeActorName]) {
      if (!actorName) continue;
      const resolved = resolveCharacterProfile(glossaryStore, actorName);
      if (resolved && !profileMap.has(resolved.profile.actorId)) {
        profileMap.set(resolved.profile.actorId, {
          actorId: resolved.profile.actorId,
          matchedVia: resolved.matchedVia,
          rawActorName: resolved.rawActorName,
          register: resolved.profile.register,
          addressingStyleNotes: resolved.profile.addressingStyleNotes,
          situationalRegisters: resolved.profile.situationalRegisters ?? [],
          relationshipOverrides: resolved.profile.relationshipOverrides ?? [],
        });
      }
    }
  }

  const registerPolicy =
    workPackage.kind === 'onscreen'
      ? glossaryStore?.stylePolicies?.uiRegister ?? 'Bahasa Indonesia baku dan ringkas'
      : glossaryStore?.stylePolicies?.dialogueRegister ?? 'Bahasa Indonesia alami dan adaptif';

  const items = chunkItems.map((p) => {
    const x = p.x ?? p;
    const b = x.bundle;
    const sc = b?.sceneContext;
    const lc = b?.lengthContext;
    const jRefs = b?.journalContext?.references ?? [];
    const slotKey = `${x.entryKey}::${x.field}`;
    const rejInfo = rejectionIndex?.get(slotKey) ?? null;

    let qaFeedback = p.qaFeedback ?? null;
    if (rejInfo?.latestNote) {
      qaFeedback = qaFeedback
        ? `${qaFeedback} | Reviewer rejection note: ${rejInfo.latestNote}`
        : `Reviewer rejection note: ${rejInfo.latestNote}`;
    }

    const dur = x.field === 'maleVariant' ? lc?.maleLength : lc?.femaleLength;
    return {
      entryKey: x.entryKey,
      field: x.field,
      sourceText: x.sourceText,
      qaFeedback,
      context: {
        secondaryKey: b?.secondaryKey ?? null,
        contextConfidence: b?.contextConfidence ?? 'insufficient_context',
        speakerActorName: sc?.speakerActorName ?? null,
        addresseeActorName: sc?.addresseeActorName ?? null,
        isPlayerSpeaker: Boolean(sc?.isPlayerSpeaker),
        isPlayerAddressee: Boolean(sc?.isPlayerAddressee),
        playerGenderTarget: sc?.playerGenderTarget ?? null,
        isChoiceOption: Boolean(sc?.isChoiceOption),
        voParams: sc?.voParams ?? null,
        lengthSec: typeof dur === 'number' && dur > 0 ? dur : null,
        journalSummary: jRefs.length
          ? `${jRefs[0].journalCategory}:${jRefs[0].entryType}:${jRefs[0].entryId}`
          : null,
        pairedVariantText: x.pairedVariantText ?? null,
        inferredSpeakerHint: b?.voiceoverContext?.inferredSpeakerHint?.value ?? null,
        rejectedCandidatesCount: rejInfo?.rejectedHashes?.size ?? 0,
      },
    };
  });

  return {
    schemaVersion: '5a.1.0',
    envelopeType: 'request',
    requestId,
    packageId: workPackage.packageId,
    packageFingerprint: workPackage.packageFingerprint,
    providerId: adapter.providerId,
    modelId: adapter.modelId,
    modelVersion: adapter.modelVersion,
    adapterVersion: adapter.adapterVersion,
    promptVersion: pipelineCfg.versions.promptVersion,
    packageContext: {
      wave,
      category: workPackage.category,
      subCategory: null,
      kind: workPackage.kind,
      registerPolicy,
      overlapContextLines: workPackage.overlapContextLines ?? [],
      matchedGlossaryTerms: [...glossaryMap.values()],
      matchedCharacterProfiles: [...profileMap.values()],
      referenceHints: (referenceHints ?? []).slice(0, 3).map((r) => ({
        sourceText: r.sourceText,
        targetText: r.targetText,
        origin: r.origin,
      })),
    },
    items,
  };
}

export const OUTPUT_SCHEMA_TEMPLATE = Object.freeze({
  translations: [
    {
      entryKey: 'string',
      field: 'femaleVariant|maleVariant',
      translation: 'string',
      rawModelConfidence: 'number 0..1',
      uncertaintyReason: 'string|null',
      glossaryTermsUsed: ['string'],
    },
  ],
});

export const STATIC_TRANSLATION_INSTRUCTIONS = Object.freeze([
  'Translate the following localization items from en-us to id-id.',
  'Return ONLY valid JSON matching outputSchema. Preserve ALL <Rich>, </>, <Input>, <Image>, {...}, [stage cue], and newline counts verbatim. For <kiroshi l="..." o="..." t="..." b="..." a="..."/>, keep l and o verbatim and ALWAYS translate t (plus non-empty b/a) into Indonesian. For <mothertongue l="..." m="..." b="..." a="..."/>, keep l and m verbatim and ALWAYS translate non-empty b/a into Indonesian.',
  'Style (Hybrid Natural): (1) Anti-calque: translate pragmatic meaning/intent, not literal English structure; (2) Keep register consistent within a dialogue per character and context; (3) Localize interjections/vocalizations by sound, function, and context instead of keeping English spelling by default; (4) Preserve meaningful punctuation including Unicode ellipsis (\u2026 U+2026) without unnecessary normalization; (5) Gender neutrality: when playerGenderTarget is "both" or there is no separate maleVariant, NEVER use gendered honorifics ("Bapak"/"Ibu"/"Mas"/"Mbak") for the player; use gender-neutral "Anda"/"kamu"/"lo" matching register.',
  'Register consistency (critical): Use matchedCharacterProfiles plus context.speakerActorName/addresseeActorName to choose ONE register per speaker for the whole batch. Follow the profile\'s register, addressingStyleNotes, situationalRegisters, and relationshipOverrides when present; they override generic defaults. Do not mix formal pronouns (saya/Anda) with street slang (gue/lo) in the same speaker unless the profile explicitly allows code-switching. Street/close characters default to casual aku/kamu or gue/lo; corporate/official characters default to formal-pragmatic saya/Anda. Do not upgrade casual dialogue to formal Indonesian, and do not downgrade formal dialogue to slang.',
  'Preserve profanity, sarcasm, and emotional intensity at the source level; do not sanitize, soften, or invent non-Indonesian words. When unsure, use plain natural Indonesian instead of a literal calque.',
  'Register examples: "Don\'t keep me waiting." -> "Jangan bikin aku nunggu." (casual); "Easy for you to say." -> "Gampang buat kamu bilang begitu."; "I understand, Mr. Takemura." -> "Saya mengerti, Tuan Takemura."',
  'Formal-character guardrail: Do NOT casualize formal speakers. For Myers, Takemura, Reed in professional/agent mode, Delamain, corporate officials/announcements, and any speaker whose matchedCharacterProfiles register is formal/authoritative, use formal-pragmatic saya/Anda consistently. Only use aku/kamu for a formal character when the scene is explicitly intimate/personal and the profile allows it. Never switch a formal character to gue/lo.',
  'Profanity guardrail: Translate or naturally integrate profanity into Indonesian. Do NOT leave English profanity tokens such as "fuck", "fuckin\'", "shit", "bitch", or "asshole" inside Indonesian output, and do not soften the source intensity. Use natural Indonesian equivalents that fit the character and register (for example "sialan", "bangsat", "persetan", "keparat"). Never invent non-words or unrelated replacements.',
  'Idiom examples (translate meaning, not words): "Chin up" -> "Semangat" or "Tegakkan kepala"; "bit off more than I could chew" -> "mengambil lebih banyak daripada yang bisa kutangani"; "up to my neck in shit" -> "sudah terbenam sampai leher dalam masalah" (or a stronger natural equivalent); "Easy for you to say" -> "Gampang buat kamu bilang begitu".',
]);

/**
 * Builds a deterministic, byte-identical static system prompt per registerPolicy
 * (and optional staticGlossaryBlock) for prompt caching.
 */
let promptNonceCounter = 0;

// TokenPortal caches by prompt text across models; a per-call nonce avoids replaying stale errors.
function buildPromptNonceLine() {
  if (process.env.TRANSLATION_PROMPT_NONCE !== '1') return null;
  promptNonceCounter += 1;
  const id = process.env.TRANSLATION_PROMPT_NONCE_ID ?? String(process.pid);
  return `Prompt cache-bust: ${id}-${Date.now()}-${promptNonceCounter}`;
}

export function buildStaticSystemPrompt({
  registerPolicy = 'Bahasa Indonesia natural',
  staticGlossaryBlock = null,
} = {}) {
  const lines = [
    ...STATIC_TRANSLATION_INSTRUCTIONS,
    `Register policy: ${registerPolicy}`,
    `Output schema:\n${JSON.stringify(OUTPUT_SCHEMA_TEMPLATE)}`,
  ];
  if (typeof staticGlossaryBlock === 'string' && staticGlossaryBlock.length > 0) {
    lines.push(`Static glossary/DNT reference:\n${staticGlossaryBlock}`);
  }
  const nonceLine = buildPromptNonceLine();
  if (nonceLine) lines.push(nonceLine);
  return lines.join('\n');
}

/**
 * Builds the per-package dynamic user payload without static instructions or outputSchema.
 */
export function buildDynamicUserPayload(requestEnvelope) {
  const ctx = requestEnvelope?.packageContext ?? {};
  return JSON.stringify({
    wave: ctx.wave ?? null,
    category: ctx.category ?? null,
    overlapContextLines: ctx.overlapContextLines ?? [],
    matchedGlossaryTerms: ctx.matchedGlossaryTerms ?? [],
    matchedCharacterProfiles: ctx.matchedCharacterProfiles ?? [],
    referenceHints: ctx.referenceHints ?? [],
    items: requestEnvelope?.items ?? [],
  });
}

/**
 * Preserves the legacy single-string prompt format for non-cached synchronous calls.
 */
export function buildLegacyCombinedPrompt(requestEnvelope) {
  const ctx = requestEnvelope?.packageContext ?? {};
  const payload = {
    registerPolicy: ctx.registerPolicy ?? 'Bahasa Indonesia natural',
    wave: ctx.wave ?? null,
    category: ctx.category ?? null,
    overlapContextLines: ctx.overlapContextLines ?? [],
    matchedGlossaryTerms: ctx.matchedGlossaryTerms ?? [],
    matchedCharacterProfiles: ctx.matchedCharacterProfiles ?? [],
    referenceHints: ctx.referenceHints ?? [],
    items: requestEnvelope?.items ?? [],
    outputSchema: OUTPUT_SCHEMA_TEMPLATE,
  };
  const lines = [...STATIC_TRANSLATION_INSTRUCTIONS, JSON.stringify(payload)];
  const nonceLine = buildPromptNonceLine();
  if (nonceLine) lines.push(nonceLine);
  return lines.join('\n');
}

/**
 * Compiles prompt messages for either cache-friendly split mode or legacy combined mode.
 */
export function compilePromptMessages(
  requestEnvelope,
  { promptCaching = false, staticGlossaryBlock = null } = {}
) {
  const registerPolicy = requestEnvelope?.packageContext?.registerPolicy ?? 'Bahasa Indonesia natural';
  return {
    systemPrompt: buildStaticSystemPrompt({ registerPolicy, staticGlossaryBlock }),
    userPrompt: buildDynamicUserPayload(requestEnvelope),
    legacyCombinedPrompt: buildLegacyCombinedPrompt(requestEnvelope),
    promptCaching: Boolean(promptCaching),
  };
}
