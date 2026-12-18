import fs from 'node:fs';
import { validateAgainstSchema } from './schema-validator.mjs';
import { canonicalStringify, sha256Upper, writeJsonAtomic } from './translation-storage.mjs';

/**
 * Computes deterministic canonical SHA-256 over semantic glossary content ONLY.
 * Excludes glossaryVersion, changeLog, approvedAt, approvedBy, notes, key order, and whitespace.
 */
export function computeGlossaryVersion(glossary) {
  const semanticTerms = (glossary?.terms ?? [])
    .slice()
    .sort((a, b) => String(a.termId).localeCompare(String(b.termId)))
    .map((t) => ({
      termId: t.termId,
      domain: t.domain,
      source: t.source,
      target: t.target,
      policy: t.policy,
      status: t.status ?? 'approved',
      definition: t.definition ?? '',
      usageContext: t.usageContext ?? '',
      allowedVariants: [...(t.allowedVariants ?? [])].sort(),
      forbiddenTranslations: [...(t.forbiddenTranslations ?? [])].sort(),
    }));

  const semanticProfiles = (glossary?.characterProfiles ?? [])
    .slice()
    .sort((a, b) => String(a.actorId).localeCompare(String(b.actorId)))
    .map((p) => ({
      actorId: p.actorId,
      actorAliases: [...(p.actorAliases ?? [])].sort(),
      register: p.register,
      evidenceBasis: p.evidenceBasis ?? '',
      addressingStyleNotes: p.addressingStyleNotes,
      situationalRegisters: (p.situationalRegisters ?? [])
        .slice()
        .sort((a, b) => String(a.situation).localeCompare(String(b.situation)))
        .map((s) => ({ situation: s.situation, registerNote: s.registerNote })),
      relationshipOverrides: (p.relationshipOverrides ?? [])
        .slice()
        .sort((a, b) => String(a.addressee).localeCompare(String(b.addressee)))
        .map((r) => ({ addressee: r.addressee, pronounNote: r.pronounNote })),
    }));

  const payload = {
    languagePair: glossary?.languagePair ?? 'en-us->id-id',
    stylePolicies: glossary?.stylePolicies ?? {},
    terms: semanticTerms,
    characterProfiles: semanticProfiles,
  };
  return sha256Upper(canonicalStringify(payload)).slice(0, 16);
}

export function loadGlossaryStore(glossaryPath, glossarySchema) {
  const doc = JSON.parse(fs.readFileSync(glossaryPath, 'utf8'));
  const val = validateAgainstSchema(glossarySchema, doc);
  if (!val.passed) {
    throw new Error(`Glossary schema validation failed (${glossaryPath}): ${val.errors.join('; ')}`);
  }

  const canonicalVersion = computeGlossaryVersion(doc);
  const approvedTerms = [];
  const termById = new Map();
  const profileByActor = new Map();
  const profileByAlias = new Map();

  for (const t of doc.terms ?? []) {
    termById.set(t.termId, t);
    if ((t.status ?? 'approved') === 'approved') {
      approvedTerms.push(t);
    }
  }
  for (const p of doc.characterProfiles ?? []) {
    profileByActor.set(p.actorId.toLowerCase(), p);
    for (const alias of p.actorAliases ?? []) {
      const key = String(alias).toLowerCase();
      if (!profileByActor.has(key) && !profileByAlias.has(key)) {
        profileByAlias.set(key, p);
      }
    }
  }

  return {
    glossaryPath,
    doc,
    glossaryVersion: canonicalVersion,
    stylePolicies: doc.stylePolicies,
    approvedTerms,
    termById,
    profileByActor,
    profileByAlias,
  };
}

/**
 * Resolves character profile while explicitly distinguishing canonical actorId
 * from an alias match so downstream prompts never confuse alias with verified speaker identity.
 */
export function resolveCharacterProfile(store, rawActorName) {
  const key = String(rawActorName ?? '').trim().toLowerCase();
  if (!key) return null;
  if (store?.profileByActor?.has(key)) {
    return {
      profile: store.profileByActor.get(key),
      matchedVia: 'verified_actor_id',
      rawActorName,
    };
  }
  if (store?.profileByAlias?.has(key)) {
    return {
      profile: store.profileByAlias.get(key),
      matchedVia: 'alias',
      rawActorName,
    };
  }
  return null;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Only all-caps single-token labels ("ICE", "RAM") get case-sensitive source
 * matching. All-caps acronyms are frequently followed by an identical lowercase
 * ordinary word ("ice" es batu, "ram"), so a lowercase occurrence must not count
 * as a glossary hit. Proper nouns ("Fixer", "Animals", "Cyberware") keep
 * case-insensitive whole-word matching because the game routinely spells them in
 * lowercase inside dialogue.
 */
function requiresCaseSensitiveSourceMatch(source) {
  const value = String(source ?? '');
  return (
    value.length >= 2 &&
    !/\s/.test(value) &&
    value === value.toUpperCase() &&
    /[A-Z]/.test(value) &&
    /[a-z]/.test(value) === false
  );
}

function termWordPattern(word, { caseSensitive = false, plural = false } = {}) {
  const value = String(word ?? '').trim();
  if (!value) return null;
  const suffix = plural ? '(?:s|es)?' : '';
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}${suffix}(?![\\p{L}\\p{N}_])`,
    caseSensitive ? 'u' : 'iu'
  );
}

export function findMatchingApprovedTerms(store, sourceText) {
  const text = String(sourceText ?? '');
  if (!text) return [];
  const hits = [];
  for (const term of store.approvedTerms) {
    const re = termWordPattern(term.source, {
      caseSensitive: requiresCaseSensitiveSourceMatch(term.source),
    });
    if (re && re.test(text)) {
      hits.push(term);
    }
  }
  return hits;
}

export function isKeepEnglishTermPresent(term, candidateText) {
  const accepted = [term?.source, term?.target, ...(term?.allowedVariants ?? [])].filter(Boolean);
  return accepted.some((variant) => {
    const re = termWordPattern(variant, { caseSensitive: false, plural: true });
    return Boolean(re && re.test(String(candidateText ?? '')));
  });
}

/**
 * Whole-word, case-insensitive forbidden-translation detector. Substring matching
 * flagged ordinary Indonesian words by accident ("DINO" for "Es", "beres", "hewan").
 */
export function containsForbiddenTranslation(term, candidateText) {
  const text = String(candidateText ?? '');
  for (const forbidden of term?.forbiddenTranslations ?? []) {
    const re = termWordPattern(forbidden, { caseSensitive: false, plural: true });
    if (re && re.test(text)) return forbidden;
  }
  return null;
}

/**
 * A forbidden translation is only a real violation when the keep-English term was
 * actually dropped. If the candidate still carries the term ("The Animals aren't
 * real animals" -> "...bukan hewan sungguhan"), any hit is the ordinary vocabulary
 * word, not the jargon being replaced.
 */
export function findForbiddenTranslationViolation(term, candidateText) {
  if (term?.policy === 'keep_english' && isKeepEnglishTermPresent(term, candidateText)) return null;
  return containsForbiddenTranslation(term, candidateText);
}

export function proposeGlossaryTerm(glossaryDoc, term, actor = 'operator') {
  const next = structuredClone(glossaryDoc);
  if ((next.terms ?? []).some((t) => t.termId === term.termId)) {
    throw new Error(`Glossary term "${term.termId}" already exists.`);
  }
  next.terms.push({
    ...term,
    status: 'proposed',
    approvedBy: null,
    approvedAt: null,
  });
  next.changeLog = next.changeLog ?? [];
  next.changeLog.push({
    changeId: `chg_${next.changeLog.length + 1}`,
    termId: term.termId,
    action: 'propose',
    actor,
    timestamp: new Date().toISOString(),
  });
  return next;
}

export function approveGlossaryTerm(glossaryDoc, termId, actor = 'reviewer') {
  const next = structuredClone(glossaryDoc);
  const target = (next.terms ?? []).find((t) => t.termId === termId);
  if (!target) {
    throw new Error(`Glossary term "${termId}" not found.`);
  }
  const now = new Date().toISOString();
  target.status = 'approved';
  target.approvedBy = actor;
  target.approvedAt = now;
  next.changeLog = next.changeLog ?? [];
  next.changeLog.push({
    changeId: `chg_${next.changeLog.length + 1}`,
    termId,
    action: 'approve',
    actor,
    timestamp: now,
  });
  return next;
}

export function saveGlossaryDoc(glossaryPath, glossaryDoc, glossarySchema) {
  const val = validateAgainstSchema(glossarySchema, glossaryDoc);
  if (!val.passed) {
    throw new Error(`Cannot save invalid glossary: ${val.errors.join('; ')}`);
  }
  writeJsonAtomic(glossaryPath, glossaryDoc);
}
