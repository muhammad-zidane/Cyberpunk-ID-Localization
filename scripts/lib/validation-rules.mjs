import path from 'node:path';

function normalizeRelPath(relPath) {
  return path.normalize(String(relPath ?? '')).toLowerCase();
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Validates that config sampleFiles and manifest changes form a consistent,
 * non-overlapping, uniquely identified set before any edit or packing runs.
 */
export function validateManifestReferences(cfg, manifest) {
  const errors = [];
  const sampleById = new Map();

  if (!Array.isArray(cfg?.sampleFiles) || cfg.sampleFiles.length === 0) {
    errors.push('Configuration sampleFiles must be a non-empty array');
    return { passed: false, errors, sampleById };
  }

  for (let i = 0; i < cfg.sampleFiles.length; i++) {
    const sample = cfg.sampleFiles[i];
    if (!sample || typeof sample.id !== 'string' || sample.id.trim().length === 0) {
      errors.push(`Configuration sampleFiles[${i}] has invalid or empty id`);
      continue;
    }
    if (sampleById.has(sample.id)) {
      errors.push(`Duplicate sample id "${sample.id}" in config/paths.json sampleFiles`);
      continue;
    }
    if (typeof sample.relativePath !== 'string' || sample.relativePath.trim().length === 0) {
      errors.push(`Configuration sampleFiles[${i}] ("${sample.id}") has invalid relativePath`);
      continue;
    }
    sampleById.set(sample.id, sample);
  }

  if (!manifest || !Array.isArray(manifest.changes)) {
    errors.push('Manifest changes must be an array');
    return { passed: false, errors, sampleById };
  }

  const seenChangeIds = new Set();
  const seenTargets = new Set();
  const knownIdsList = [...sampleById.keys()].join(', ');

  for (let i = 0; i < manifest.changes.length; i++) {
    const ch = manifest.changes[i];
    const changeLabel = `Change #${ch?.id ?? `at[${i}]`}`;

    if (!ch || typeof ch !== 'object') {
      errors.push(`${changeLabel}: entry must be an object`);
      continue;
    }

    if (ch.id === undefined || ch.id === null || String(ch.id).trim().length === 0) {
      errors.push(`Manifest changes[${i}]: missing change id`);
    } else {
      const idStr = String(ch.id);
      if (seenChangeIds.has(idStr)) {
        errors.push(`Duplicate manifest change id "${idStr}"`);
      } else {
        seenChangeIds.add(idStr);
      }
    }

    if (typeof ch.sampleId !== 'string' || ch.sampleId.trim().length === 0) {
      errors.push(`${changeLabel}: missing or invalid sampleId`);
      continue;
    }

    const sample = sampleById.get(ch.sampleId);
    if (!sample) {
      errors.push(
        `${changeLabel}: unknown sampleId "${ch.sampleId}" (registered samples: ${knownIdsList})`
      );
      continue;
    }

    if (
      typeof ch.relativePath !== 'string' ||
      normalizeRelPath(ch.relativePath) !== normalizeRelPath(sample.relativePath)
    ) {
      errors.push(
        `${changeLabel}: relativePath "${ch.relativePath}" does not match sample "${ch.sampleId}" ("${sample.relativePath}")`
      );
    }

    if (!Number.isInteger(ch.index) || ch.index < 0) {
      errors.push(`${changeLabel}: invalid array index "${ch.index}"`);
      continue;
    }

    if (typeof ch.field !== 'string' || ch.field.trim().length === 0) {
      errors.push(`${changeLabel}: missing target field`);
      continue;
    }

    const targetKey = `${ch.sampleId}::${ch.index}::${ch.field}`;
    if (seenTargets.has(targetKey)) {
      errors.push(`${changeLabel}: duplicate target (${ch.sampleId}[${ch.index}].${ch.field})`);
    } else {
      seenTargets.add(targetKey);
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    sampleById,
  };
}

/**
 * Character-by-character analyzer for '[' and ']' stage cues and their local
 * line context ('line-prefix' vs 'inline') within a single localization string.
 */
export function analyzeBracketStructure(text) {
  const s = String(text ?? '');
  let depth = 0;
  let maxDepth = 0;
  let openCount = 0;
  let closeCount = 0;
  let strayCloseCount = 0;
  let emptyCueCount = 0;
  let unbalanced = false;
  let linePrefixActive = true;
  let spanStart = -1;
  let spanContext = 'inline';
  const spans = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\n') {
      if (depth === 0) linePrefixActive = true;
      continue;
    }
    if (ch === '[') {
      if (depth === 0) {
        spanStart = i;
        spanContext = linePrefixActive ? 'line-prefix' : 'inline';
      }
      depth++;
      openCount++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === ']') {
      closeCount++;
      if (depth === 0) {
        unbalanced = true;
        strayCloseCount++;
        linePrefixActive = false;
      } else {
        depth--;
        if (depth === 0) {
          const raw = s.slice(spanStart, i + 1);
          const inner = s.slice(spanStart + 1, i);
          const trimmed = inner.trim();
          const isEmpty = trimmed.length === 0;
          if (isEmpty) emptyCueCount++;
          spans.push({
            raw,
            inner,
            trimmed,
            isEmpty,
            context: spanContext,
          });
          spanStart = -1;
        }
      }
    } else if (depth === 0 && ch !== ' ' && ch !== '\t' && ch !== '\r') {
      linePrefixActive = false;
    }
  }

  const unclosedOpenCount = depth;
  if (depth > 0) {
    unbalanced = true;
  }

  return {
    openCount,
    closeCount,
    maxDepth,
    unbalanced,
    strayCloseCount,
    unclosedOpenCount,
    emptyCueCount,
    spans,
  };
}

/**
 * Validates stage cues at the single-entry level using context-aware pairing
 * ('line-prefix' vs 'inline') without imposing global cross-entry rules.
 */
export function validateStageCues(expectedOld, newValue) {
  const orig = analyzeBracketStructure(expectedOld);
  const next = analyzeBracketStructure(newValue);
  const errors = [];

  if (orig.unbalanced) {
    if (next.openCount !== orig.openCount || next.closeCount !== orig.closeCount) {
      errors.push(
        `unbalanced source brackets must preserve exact counts (orig [=${orig.openCount}, ]=${orig.closeCount}; new [=${next.openCount}, ]=${next.closeCount})`
      );
    }
    return { passed: errors.length === 0, errors, orig, next };
  }

  if (next.unbalanced) {
    errors.push(
      `unbalanced stage cue brackets (unclosed '['=${next.unclosedOpenCount}, stray ']'=${next.strayCloseCount})`
    );
  }

  if (next.maxDepth > orig.maxDepth) {
    errors.push(
      `nested stage cue brackets introduced (maxDepth orig=${orig.maxDepth}, new=${next.maxDepth})`
    );
  }

  if (orig.emptyCueCount === 0 && next.emptyCueCount > 0) {
    errors.push(`empty or whitespace-only stage cue introduced (count=${next.emptyCueCount})`);
  }

  if (next.spans.length !== orig.spans.length) {
    errors.push(`stage cue count mismatch: orig=${orig.spans.length}, new=${next.spans.length}`);
  }

  if (!next.unbalanced && orig.spans.length === next.spans.length && orig.spans.length > 0) {
    for (let i = 0; i < orig.spans.length; i++) {
      for (let j = i + 1; j < orig.spans.length; j++) {
        if (orig.spans[i].context !== orig.spans[j].context) continue;

        const origI = orig.spans[i].trimmed.toLowerCase();
        const origJ = orig.spans[j].trimmed.toLowerCase();
        const nextI = next.spans[i].trimmed.toLowerCase();
        const nextJ = next.spans[j].trimmed.toLowerCase();

        if (origI === origJ && nextI !== nextJ) {
          errors.push(
            `repeated stage cue ${orig.spans[i].raw} (${orig.spans[i].context}) translated inconsistently: ${next.spans[i].raw} vs ${next.spans[j].raw}`
          );
        } else if (origI !== origJ && nextI === nextJ) {
          errors.push(
            `distinct stage cues ${orig.spans[i].raw} and ${orig.spans[j].raw} (${orig.spans[i].context}) collapsed into duplicate ${next.spans[i].raw}`
          );
        }
      }
    }
  }

  return {
    passed: errors.length === 0,
    errors,
    orig,
    next,
  };
}

function parseXmlAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)="((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function validateSelfClosingGameTags(tagName, verbatimAttrs, nonEmptyIfSourceAttrs, expectedOld, newValue) {
  // Attribute values may contain escaped quotes and nested tags (e.g. <Rich> inside
  // <mothertongue a="...">), so a plain [^>]* pattern would stop at the nested '>'.
  const attrPattern = String.raw`(?:\s+[a-zA-Z0-9_:-]+\s*=\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))*`;
  const tagRe = new RegExp(`<${tagName}\\b(${attrPattern})\\s*\\/>`, 'g');
  const openRe = new RegExp(`<${tagName}\\b`, 'g');
  const origStr = String(expectedOld ?? '');
  const nextStr = String(newValue ?? '');

  const origMatches = [...origStr.matchAll(tagRe)];
  const nextMatches = [...nextStr.matchAll(tagRe)];
  const origOpenCount = (origStr.match(openRe) ?? []).length;
  const nextOpenCount = (nextStr.match(openRe) ?? []).length;
  const errors = [];

  if (nextOpenCount !== nextMatches.length || origOpenCount !== origMatches.length) {
    if (nextOpenCount !== nextMatches.length) {
      errors.push(`malformed or unclosed <${tagName} .../> tag`);
    }
  }
  if (origMatches.length !== nextMatches.length) {
    errors.push(`<${tagName}> tag count mismatch (orig=${origMatches.length}, new=${nextMatches.length})`);
    return errors;
  }

  for (let i = 0; i < origMatches.length; i++) {
    const oa = parseXmlAttributes(origMatches[i][1]);
    const na = parseXmlAttributes(nextMatches[i][1]);
    for (const k of verbatimAttrs) {
      if (oa[k] !== na[k]) {
        errors.push(`<${tagName}> verbatim attribute "${k}" modified (expected "${oa[k] ?? ''}", got "${na[k] ?? ''}")`);
      }
    }
    for (const k of nonEmptyIfSourceAttrs) {
      if (typeof oa[k] === 'string' && oa[k].length > 0 && (!na[k] || na[k].trim().length === 0)) {
        errors.push(`<${tagName}> translatable attribute "${k}" became empty`);
      }
    }
  }
  return errors;
}

/**
 * Validates <Rich>/<Input>/<Image>/<kiroshi>/<mothertongue> tags, {placeholder}/ICU tokens,
 * and stage cue pairing for one edit (Tier 1 Hard Gate v2).
 */
export function validateFormattingTokens(expectedOld, newValue) {
  const origStr = String(expectedOld ?? '');
  const nextStr = String(newValue ?? '');

  const origRich = origStr.match(/<Rich\b[^>]*>|<\/Rich>|<\/>/g) ?? [];
  const nextRich = nextStr.match(/<Rich\b[^>]*>|<\/Rich>|<\/>/g) ?? [];
  const richTagsPreserved = arraysEqual(origRich, nextRich);

  const origInputImage = origStr.match(/<(?:Input|Image)\b[^>]*>/g) ?? [];
  const nextInputImage = nextStr.match(/<(?:Input|Image)\b[^>]*>/g) ?? [];
  const inputImagePreserved = arraysEqual(origInputImage, nextInputImage);

  const origPlaceholders = origStr.match(/\{[a-zA-Z0-9_]+(?:\s*,\s*[^{}\r\n]+)?\}/g) ?? [];
  const nextPlaceholders = nextStr.match(/\{[a-zA-Z0-9_]+(?:\s*,\s*[^{}\r\n]+)?\}/g) ?? [];
  const placeholdersPreserved = arraysEqual(origPlaceholders, nextPlaceholders);

  const kiroshiErrors = validateSelfClosingGameTags('kiroshi', ['l', 'o'], ['t'], origStr, nextStr);
  const motherTongueErrors = validateSelfClosingGameTags('mothertongue', ['l', 'm'], [], origStr, nextStr);

  const cueCheck = validateStageCues(expectedOld, newValue);
  const errors = [];

  if (!richTagsPreserved) errors.push('<Rich> / </> tag mismatch');
  if (!inputImagePreserved) errors.push('<Input> / <Image> tag mismatch');
  if (!placeholdersPreserved) errors.push('placeholder {...} mismatch');
  for (const ke of kiroshiErrors) errors.push(ke);
  for (const me of motherTongueErrors) errors.push(me);
  for (const cueErr of cueCheck.errors) errors.push(cueErr);

  return {
    passed: errors.length === 0,
    richTagsPreserved,
    inputImagePreserved,
    placeholdersPreserved,
    kiroshiPreserved: kiroshiErrors.length === 0,
    motherTonguePreserved: motherTongueErrors.length === 0,
    stageCuesPreserved: cueCheck.passed,
    stageCueErrors: cueCheck.errors,
    errors,
  };
}
