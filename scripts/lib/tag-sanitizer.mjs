const PLACEHOLDER_RX = /%[sd]|\{[^}]*\}/g;
const NEWLINE_RX = /\\n|\n/g;

export const SANITIZER_VERSION = '1.0.0';
export const TRANSLATABLE_ATTRS = new Set(['t', 'b', 'a']);
export const INVARIANT_ATTRS = new Set([
  'o', 'm', 'l', 'id', 'context', 'actionName', 'size', 'width', 'height',
]);

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'so',
  'you', 'your', 'yours', 'i', 'me', 'my', 'we', 'our', 'he', 'she', 'it',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'from', 'by', 'as', 'not', 'no', 'do', 'does', 'did', 'have',
  'has', 'had', 'will', 'would', 'can', 'could', 'should', 'must',
]);

function balanceQuotes(tag) {
  if (!tag.includes('=')) return tag;
  const quoteCount = (tag.match(/(?<!\\)"/g) ?? []).length;
  if (quoteCount % 2 === 0) return tag;
  return tag.replace(/(\/?>)$/, '"$1');
}

export function parseAttrs(tag) {
  const attrs = [];
  let index = tag.indexOf(' ');
  if (index === -1) return attrs;

  while (index < tag.length) {
    while (index < tag.length && /[\s/]/.test(tag[index])) index++;
    if (index >= tag.length || tag[index] === '>') break;

    const nameStart = index;
    while (index < tag.length && /[A-Za-z0-9_-]/.test(tag[index])) index++;
    const name = tag.slice(nameStart, index);

    while (index < tag.length && /\s/.test(tag[index])) index++;
    if (tag[index] !== '=') {
      index++;
      continue;
    }
    index++;
    while (index < tag.length && /\s/.test(tag[index])) index++;

    const quote = tag[index];
    if (quote !== '"' && quote !== "'") {
      index++;
      continue;
    }
    index++;
    const valueStart = index;
    while (index < tag.length) {
      if (tag[index] === '\\') {
        index += 2;
        continue;
      }
      if (tag[index] === quote) break;
      index++;
    }
    attrs.push({ name, value: tag.slice(valueStart, index) });
    index++;
  }
  return attrs;
}

function parseOutputValues(tag, names) {
  const values = new Map();
  const strict = new Map(parseAttrs(tag).map((attr) => [attr.name, attr.value]));
  for (let index = 0; index < names.length; index++) {
    const name = names[index];
    const next = names[index + 1];
    const boundary = next
      ? `(?=\\s+${escapeRegExp(next)}\\s*=)`
      : `(?=\\s*\\/?>\\s*$)`;
    const pattern = new RegExp(`\\b${escapeRegExp(name)}="([\\s\\S]*)"${boundary}`);
    const match = tag.match(pattern);
    const candidates = [strict.get(name), match?.[1]].filter((value) => value != null);
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.length - a.length);
      values.set(name, candidates[0]);
    }
  }
  return values;
}

function findTagEnd(text, start) {
  let index = start + 1;
  let quote = null;
  while (index < text.length) {
    const char = text[index];
    if (quote) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index;
    }
    index++;
  }
  return -1;
}

function quoteAwareSpans(text) {
  const spans = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('<', index);
    if (start === -1) break;
    const end = findTagEnd(text, start);
    if (end === -1) break;
    spans.push({ start, end });
    index = end + 1;
  }
  return spans;
}

function tagSpans(text) {
  if (/<Rich\b/.test(text)) return quoteAwareSpans(text);
  const spans = [];
  const pattern = /<[^>]*>/g;
  let match;
  while ((match = pattern.exec(text))) {
    spans.push({ start: match.index, end: match.index + match[0].length - 1 });
  }
  return spans;
}

export function extractTags(text) {
  return tagSpans(text).map((span) => text.slice(span.start, span.end + 1));
}

function mapTags(text, replacer) {
  const spans = tagSpans(text);
  let output = '';
  let last = 0;
  let tagIndex = 0;
  for (const span of spans) {
    output += text.slice(last, span.start);
    output += replacer(text.slice(span.start, span.end + 1), tagIndex++);
    last = span.end + 1;
  }
  return output + text.slice(last);
}

function stripTags(text) {
  return mapTags(text, () => ' ');
}

function tagName(tag) {
  const match = tag.match(/^<\s*\/?\s*([A-Za-z_][\w-]*)/);
  return match ? match[1] : null;
}

function isSelfClosing(tag) {
  return /\/>\s*$/.test(tag);
}

function escapeAttr(value) {
  return String(value).replace(/\\"/g, '"').replace(/"/g, '\\"');
}

function repairMissingEqualsInTag(tag) {
  let output = '';
  let index = 0;
  let inQuote = false;
  let quote = null;
  let fixes = 0;

  while (index < tag.length) {
    const char = tag[index];
    if (inQuote) {
      output += char;
      if (char === '\\' && index + 1 < tag.length) {
        output += tag[index + 1];
        index += 2;
        continue;
      }
      if (char === quote) inQuote = false;
      index++;
      continue;
    }
    if (char === '"' || char === "'") {
      inQuote = true;
      quote = char;
      output += char;
      index++;
      continue;
    }
    if (/\s/.test(char)) {
      const rest = tag.slice(index + 1);
      const match = rest.match(/^([A-Za-z][\w-]*)(\s*)"/);
      if (match && (TRANSLATABLE_ATTRS.has(match[1]) || INVARIANT_ATTRS.has(match[1]))) {
        output += `${char}${match[1]}${match[2]}="`;
        index += 1 + match[1].length + match[2].length + 1;
        inQuote = true;
        quote = '"';
        fixes++;
        continue;
      }
    }
    output += char;
    index++;
  }

  return { tag: output, fixes };
}

function rebuildTag(sourceTag, outputTag) {
  const repairedOutput = repairMissingEqualsInTag(outputTag);
  const safeOutputTag = repairedOutput.tag;
  const sourceName = tagName(sourceTag);
  const outputName = tagName(safeOutputTag);
  if (sourceName == null && outputName == null) {
    return { tag: outputTag, unresolved: false, unresolvedAttrs: [], movedOToT: false, equalsRepairs: 0 };
  }
  if (!sourceName || sourceName !== outputName) {
    return { tag: outputTag, unresolved: true, movedOToT: false, equalsRepairs: 0 };
  }

  const sourceAttrs = parseAttrs(sourceTag);
  if (sourceAttrs.length === 0) {
    return { tag: sourceTag, unresolved: false, unresolvedAttrs: [], movedOToT: false, equalsRepairs: 0 };
  }

  const outputAttrs = parseOutputValues(
    balanceQuotes(safeOutputTag),
    sourceAttrs.map((attr) => attr.name)
  );
  const sourceMap = new Map(sourceAttrs.map((attr) => [attr.name, attr.value]));
  const unresolvedAttrs = [];
  let movedOToT = false;

  const parts = [];
  for (const attr of sourceAttrs) {
    let value = attr.value;
    if (TRANSLATABLE_ATTRS.has(attr.name)) {
      const outputValue = outputAttrs.get(attr.name);
      const sourceHasText = /[A-Za-z0-9]/.test(attr.value);
      const sourceIsShortPunctuation = attr.value.length <= 3 && !sourceHasText;

      if (attr.name === 'a' && sourceIsShortPunctuation) {
        value = attr.value;
      } else if (attr.name === 't') {
        const sourceT = sourceMap.get('t');
        const outputT = outputAttrs.get('t');
        const outputO = outputAttrs.get('o');
        const tUnchanged = outputT == null || outputT === sourceT || outputT.trim() === '';
        if (tUnchanged && outputO != null && outputO !== sourceMap.get('o')) {
          value = outputO;
          movedOToT = true;
        } else if (outputT != null && outputT.trim() !== '') {
          value = outputT.replace(/(?<!\\)"\s*$/, '');
        } else {
          unresolvedAttrs.push(attr.name);
        }
      } else if (outputValue != null && outputValue.trim() !== '') {
        value = outputValue.replace(/(?<!\\)"\s*$/, '');
      } else if (sourceHasText) {
        unresolvedAttrs.push(attr.name);
      }
    }
    parts.push(`${attr.name}="${escapeAttr(value)}"`);
  }

  const closing = isSelfClosing(sourceTag) ? '/>' : '>';
  return {
    tag: `<${sourceName} ${parts.join(' ')}${closing}`,
    unresolved: unresolvedAttrs.length > 0,
    unresolvedAttrs,
    movedOToT,
    equalsRepairs: repairedOutput.fixes,
  };
}

export function repairNestedQuotes(text) {
  const count = (text.match(/\\"">/g) ?? []).length;
  return {
    output: count > 0 ? text.replace(/\\"">/g, '\\">') : text,
    count,
  };
}

export function sanitizeTagStructure(sourceText, outputText) {
  const sourceTags = extractTags(sourceText);
  const outputTags = extractTags(outputText);
  if (sourceTags.length === 0) {
    return { output: outputText, action: 'no_tags', unresolved: 0, movedOToT: 0, quoteRepairs: 0, equalsRepairs: 0 };
  }
  if (sourceTags.length !== outputTags.length) {
    return { output: outputText, action: 'unresolved_tag_count', unresolved: 1, movedOToT: 0, quoteRepairs: 0, equalsRepairs: 0 };
  }

  let index = 0;
  let unresolved = 0;
  let movedOToT = 0;
  let equalsRepairs = 0;
  let changed = false;
  let output = mapTags(outputText, (outputTag) => {
    const sourceTag = sourceTags[index++];
    const rebuilt = rebuildTag(sourceTag, outputTag);
    if (rebuilt.unresolved) unresolved++;
    if (rebuilt.movedOToT) movedOToT++;
    if (rebuilt.equalsRepairs) equalsRepairs += rebuilt.equalsRepairs;
    if (rebuilt.tag !== outputTag) changed = true;
    return rebuilt.tag;
  });

  const quoteRepair = repairNestedQuotes(output);
  if (quoteRepair.count > 0) {
    output = quoteRepair.output;
    changed = true;
  }

  return {
    output,
    action: unresolved > 0
      ? 'partial_unresolved'
      : quoteRepair.count > 0
        ? 'repaired_nested_quotes'
        : changed
          ? 'restored_tags'
          : 'unchanged_tags',
    unresolved,
    movedOToT,
    quoteRepairs: quoteRepair.count,
    equalsRepairs,
  };
}

export function tagSkeleton(text) {
  return extractTags(text).map((tag) =>
    tag.replace(/=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g, '=""')
  );
}

export function invariantAttributes(text) {
  const values = [];
  for (const tag of extractTags(text)) {
    for (const attr of parseAttrs(tag)) {
      if (TRANSLATABLE_ATTRS.has(attr.name)) continue;
      if (INVARIANT_ATTRS.has(attr.name) || !/\s/.test(attr.value) || /^[\d.+\-]+$/.test(attr.value)) {
        values.push(`${attr.name}=${attr.value}`);
      }
    }
  }
  return values;
}

function hasTranslatableText(text) {
  const outside = stripTags(text)
    .replace(/%[sd]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\\n/g, ' ');
  if (/[a-z]{2,}/.test(outside)) return true;

  for (const tag of extractTags(text)) {
    for (const attr of parseAttrs(tag)) {
      if (!TRANSLATABLE_ATTRS.has(attr.name)) continue;
      if (/\s/.test(attr.value) && /[a-z]{2,}/.test(attr.value)) return true;
    }
  }
  return false;
}

function translatableAttributeMisses(sourceText, outputText) {
  const sourceTags = extractTags(sourceText);
  const outputTags = extractTags(outputText);
  const misses = [];
  for (let index = 0; index < Math.min(sourceTags.length, outputTags.length); index++) {
    const sourceAttrs = new Map(parseAttrs(sourceTags[index]).map((attr) => [attr.name, attr.value]));
    const outputAttrs = new Map(parseAttrs(outputTags[index]).map((attr) => [attr.name, attr.value]));
    for (const [name, value] of sourceAttrs) {
      if (!TRANSLATABLE_ATTRS.has(name)) continue;
      if (!/[A-Za-z]{2,}/.test(value)) continue;
      if (outputAttrs.get(name) !== value) continue;
      const trimmed = value.trim().replace(/[.!?…]+$/u, '');
      if (looksLikeProperNoun(trimmed)) continue;
      misses.push(name);
    }
  }
  return [...new Set(misses)];
}

export function looksLikeProperNoun(text) {
  if (text.length > 100) return false;
  if (/[.!?]\s*$/.test(text)) return false;
  const words = text.match(/[A-Za-z0-9][A-Za-z0-9'’_-]*/g) ?? [];
  if (words.length === 0 || words.length > 8) return false;
  return !words.some((word) => word.length > 1 && STOPWORDS.has(word.toLowerCase()));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(text, term) {
  const value = String(term ?? '').trim();
  if (!value) return false;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(value)}(?:s|es)?(?![\\p{L}\\p{N}])`,
    'iu'
  );
  return pattern.test(text);
}

export function validateOutput(item, output, terms) {
  const flags = [];
  const srcPlaceholders = item.sourceText.match(PLACEHOLDER_RX) ?? [];
  const outPlaceholders = output.match(PLACEHOLDER_RX) ?? [];
  const srcTagSkeleton = tagSkeleton(item.sourceText);
  const outTagSkeleton = tagSkeleton(output);
  const srcTagValues = invariantAttributes(item.sourceText);
  const outTagValues = invariantAttributes(output);
  const srcNewlines = (item.sourceText.match(NEWLINE_RX) ?? []).length;
  const outNewlines = (output.match(NEWLINE_RX) ?? []).length;

  const placeholdersOk = JSON.stringify(srcPlaceholders) === JSON.stringify(outPlaceholders);
  const tagsOk = JSON.stringify(srcTagSkeleton) === JSON.stringify(outTagSkeleton);
  const tagValuesOk = JSON.stringify(srcTagValues) === JSON.stringify(outTagValues);
  const newlinesOk = srcNewlines === outNewlines;

  if (!output.trim()) flags.push('empty');
  if (output.trim() === item.sourceText.trim() && hasTranslatableText(item.sourceText)) {
    if (looksLikeProperNoun(item.sourceText)) flags.push('verbatim_proper_noun');
    else flags.push('verbatim');
  }
  if (!placeholdersOk) flags.push('placeholder_changed');
  if (!tagsOk) flags.push('tag_structure_changed');
  if (!tagValuesOk) flags.push('tag_value_changed');
  if (!newlinesOk) flags.push('newline_mismatch');
  for (const name of translatableAttributeMisses(item.sourceText, output)) {
    flags.push(`attr_untranslated:${name}`);
  }

  const lengthRatio = output.length / Math.max(1, item.sourceText.length);
  if (lengthRatio < 0.35 || lengthRatio > 3) flags.push('length_ratio');

  for (const term of terms) {
    const targetOk = containsTerm(output, term.target);
    const forbidden = (term.forbiddenTranslations ?? []).filter((value) => containsTerm(output, value));
    if (!targetOk) flags.push(`glossary_missing:${term.termId}`);
    if (forbidden.length > 0) flags.push(`glossary_forbidden:${term.termId}:${forbidden.join('|')}`);
  }

  const words = output.toLowerCase().match(/[a-z']+/g) ?? [];
  const englishStopwords = new Set([
    'the', 'and', 'you', 'to', 'of', 'is', 'are', 'with', 'this', 'that',
    'for', 'on', 'in', 'it', 'as', 'be', 'not', 'have', 'from', 'at', 'by', 'or',
  ]);
  const englishCount = words.filter((word) => englishStopwords.has(word)).length;
  const englishRatio = englishCount / Math.max(1, words.length);
  if (words.length >= 8 && englishRatio > 0.2) flags.push('possible_english');

  const hardFailure = flags.some((flag) =>
    flag === 'empty' ||
    flag === 'verbatim' ||
    flag === 'placeholder_changed' ||
    flag === 'tag_structure_changed' ||
    flag === 'tag_value_changed' ||
    flag.startsWith('glossary_forbidden')
  );
  const status = hardFailure ? 'fail' : flags.length > 0 ? 'review' : 'pass';

  return {
    status,
    flags,
    checks: {
      placeholders: placeholdersOk,
      tags: tagsOk,
      tagValues: tagValuesOk,
      newlines: newlinesOk,
      lengthRatio: Number(lengthRatio.toFixed(2)),
    },
  };
}